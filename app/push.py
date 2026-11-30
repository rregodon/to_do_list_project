"""Notificaciones (Web Push): el aviso diario para escribir tus tareas.

Cómo funciona:
1. Cada dispositivo que activa el aviso se "suscribe": el navegador nos da una
   dirección (endpoint) de Apple o Google a la que mandar los avisos.
2. Cada 15 minutos, GitHub Actions llama a /api/push/avisar (ver
   .github/workflows/aviso-diario.yml). Si ya es la hora elegida y hoy aún no
   se ha avisado a ese dispositivo, se le manda la notificación.

Los avisos van cifrados como manda el estándar (RFC 8291) y firmados con una
clave propia del servidor (VAPID, RFC 8292), que se crea sola la primera vez
y se guarda en la base de datos.
"""
import base64
import hashlib
import json
import os
import re
import struct
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field as Campo, field_validator
from sqlmodel import Field, Session, SQLModel, select

from . import auth
from .database import obtener_sesion

ZONA = ZoneInfo("Europe/Madrid")
VENTANA = timedelta(hours=3)  # si el servidor tarda, se avisa igualmente hasta 3 h después
PATRON_HORA = r"^([01]\d|2[0-3]):[0-5]\d$"

router = APIRouter(prefix="/api/push")


# ---------- Tablas ----------

class ClavePush(SQLModel, table=True):
    """La clave del servidor para firmar los avisos (una sola fila)."""

    id: int = Field(default=1, primary_key=True)
    privada: str  # en formato PEM


class SuscripcionPush(SQLModel, table=True):
    id: str = Field(primary_key=True, max_length=64)  # huella del endpoint
    endpoint: str = Field(max_length=2000)
    p256dh: str = Field(max_length=200)
    auth: str = Field(max_length=100)
    hora: str = Field(default="08:00", max_length=5)
    ultimo_aviso: str | None = Field(default=None, max_length=10)  # AAAA-MM-DD


# ---------- Utilidades ----------

def b64(datos: bytes) -> str:
    return base64.urlsafe_b64encode(datos).rstrip(b"=").decode()


def desde_b64(texto: str) -> bytes:
    return base64.urlsafe_b64decode(texto + "=" * (-len(texto) % 4))


def bytes_publicos(clave: ec.EllipticCurvePublicKey) -> bytes:
    return clave.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def clave_servidor(sesion: Session) -> ec.EllipticCurvePrivateKey:
    fila = sesion.get(ClavePush, 1)
    if not fila:
        nueva = ec.generate_private_key(ec.SECP256R1())
        pem = nueva.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        ).decode()
        fila = ClavePush(id=1, privada=pem)
        sesion.add(fila)
        sesion.commit()
    return serialization.load_pem_private_key(fila.privada.encode(), password=None)


def hkdf(salt: bytes, ikm: bytes, info: bytes, largo: int) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=largo, salt=salt, info=info).derive(ikm)


def cifrar(mensaje: bytes, p256dh: str, auth_secreto: str) -> bytes:
    """Cifra el aviso para un dispositivo (RFC 8291, aes128gcm)."""
    publica_disp = desde_b64(p256dh)
    secreto = desde_b64(auth_secreto)
    efimera = ec.generate_private_key(ec.SECP256R1())
    publica_efimera = bytes_publicos(efimera.public_key())
    compartido = efimera.exchange(
        ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), publica_disp)
    )
    ikm = hkdf(secreto, compartido, b"WebPush: info\x00" + publica_disp + publica_efimera, 32)
    sal = os.urandom(16)
    cek = hkdf(sal, ikm, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = hkdf(sal, ikm, b"Content-Encoding: nonce\x00", 12)
    cifrado = AESGCM(cek).encrypt(nonce, mensaje + b"\x02", None)
    cabecera = sal + struct.pack("!IB", 4096, len(publica_efimera)) + publica_efimera
    return cabecera + cifrado


def firma_vapid(clave: ec.EllipticCurvePrivateKey, endpoint: str, contacto: str) -> str:
    """Token que demuestra a Apple/Google que el aviso viene de este servidor (RFC 8292)."""
    origen = re.match(r"^(https?://[^/]+)", endpoint).group(1)
    cabecera = b64(json.dumps({"typ": "JWT", "alg": "ES256"}).encode())
    datos = b64(json.dumps({"aud": origen, "exp": int(time.time()) + 12 * 3600, "sub": contacto}).encode())
    firma_der = clave.sign(f"{cabecera}.{datos}".encode(), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(firma_der)
    return f"{cabecera}.{datos}.{b64(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"


def enviar(sesion: Session, sus: SuscripcionPush, aviso: dict, contacto: str) -> bool:
    """Manda un aviso. Devuelve False si el dispositivo ya no existe (y lo borra)."""
    clave = clave_servidor(sesion)
    cuerpo = cifrar(json.dumps(aviso).encode(), sus.p256dh, sus.auth)
    peticion = urllib.request.Request(sus.endpoint, data=cuerpo, method="POST", headers={
        "Authorization": f"vapid t={firma_vapid(clave, sus.endpoint, contacto)}, k={b64(bytes_publicos(clave.public_key()))}",
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": str(4 * 3600),
        "Urgency": "high",
    })
    try:
        with urllib.request.urlopen(peticion, timeout=15):
            return True
    except urllib.error.HTTPError as error:
        if error.code in (404, 410):  # el dispositivo quitó el permiso o borró la app
            sesion.delete(sus)
            sesion.commit()
            return False
        raise


def toca_avisar(sus: SuscripcionPush, ahora: datetime) -> bool:
    hh, mm = map(int, sus.hora.split(":"))
    hora_aviso = ahora.replace(hour=hh, minute=mm, second=0, microsecond=0)
    hoy = ahora.date().isoformat()
    return sus.ultimo_aviso != hoy and hora_aviso <= ahora < hora_aviso + VENTANA


AVISO_DIARIO = {
    "titulo": "📝 ¿Qué tienes que hacer hoy?",
    "texto": "Es buen momento para apuntar tus tareas del día.",
    "url": "/",
}


# ---------- Rutas ----------

class Suscripcion(BaseModel):
    endpoint: str = Campo(max_length=2000)
    p256dh: str = Campo(max_length=200)
    auth: str = Campo(max_length=100)
    hora: str = "08:00"

    @field_validator("endpoint")
    @classmethod
    def endpoint_valido(cls, v):
        if not v.startswith("https://"):
            raise ValueError("Dirección no válida")
        return v

    @field_validator("hora")
    @classmethod
    def hora_valida(cls, v):
        if not re.match(PATRON_HORA, v):
            raise ValueError("La hora debe tener el formato HH:MM")
        return v


class SoloEndpoint(BaseModel):
    endpoint: str = Campo(max_length=2000)


def huella(endpoint: str) -> str:
    return hashlib.sha256(endpoint.encode()).hexdigest()


def contacto(request: Request) -> str:
    return str(request.base_url).rstrip("/").replace("http://", "https://")


@router.get("/clave", dependencies=[Depends(auth.requiere_login)])
def clave_publica(sesion: Session = Depends(obtener_sesion)):
    return {"clave": b64(bytes_publicos(clave_servidor(sesion).public_key()))}


@router.post("/suscribir", dependencies=[Depends(auth.requiere_login)])
def suscribir(datos: Suscripcion, sesion: Session = Depends(obtener_sesion)):
    ahora = datetime.now(ZONA)
    # Si la hora elegida ya ha pasado hoy, el primer aviso llega mañana
    ya_paso = ahora.strftime("%H:%M") >= datos.hora
    fila = sesion.get(SuscripcionPush, huella(datos.endpoint))
    if fila:
        fila.p256dh, fila.auth = datos.p256dh, datos.auth
        if fila.hora != datos.hora:
            fila.hora = datos.hora
            if fila.ultimo_aviso != ahora.date().isoformat():
                fila.ultimo_aviso = ahora.date().isoformat() if ya_paso else None
    else:
        fila = SuscripcionPush(id=huella(datos.endpoint), **datos.model_dump())
        fila.ultimo_aviso = ahora.date().isoformat() if ya_paso else None
        sesion.add(fila)
    sesion.commit()
    return {"ok": True}


@router.post("/baja", dependencies=[Depends(auth.requiere_login)])
def baja(datos: SoloEndpoint, sesion: Session = Depends(obtener_sesion)):
    fila = sesion.get(SuscripcionPush, huella(datos.endpoint))
    if fila:
        sesion.delete(fila)
        sesion.commit()
    return {"ok": True}


@router.post("/probar", dependencies=[Depends(auth.requiere_login)])
def probar(datos: SoloEndpoint, request: Request, sesion: Session = Depends(obtener_sesion)):
    fila = sesion.get(SuscripcionPush, huella(datos.endpoint))
    if not fila:
        raise HTTPException(404, "Este dispositivo no tiene el aviso activado")
    aviso = {**AVISO_DIARIO, "titulo": "✅ Aviso de prueba", "texto": "Así te llegará el aviso diario."}
    if not enviar(sesion, fila, aviso, contacto(request)):
        raise HTTPException(410, "El dispositivo ya no acepta avisos. Vuelve a activarlo.")
    return {"ok": True}


@router.get("/avisar")
def avisar(request: Request, sesion: Session = Depends(obtener_sesion)):
    """Lo llama GitHub Actions cada 15 minutos. No necesita contraseña: solo
    avisa a quien le toca y como mucho una vez al día."""
    ahora = datetime.now(ZONA)
    enviados = 0
    for sus in sesion.exec(select(SuscripcionPush)).all():
        if not toca_avisar(sus, ahora):
            continue
        try:
            if enviar(sesion, sus, AVISO_DIARIO, contacto(request)):
                sus.ultimo_aviso = ahora.date().isoformat()
                sesion.add(sus)
                sesion.commit()
                enviados += 1
        except Exception as error:  # un dispositivo con problemas no debe parar a los demás
            print(f"No se pudo avisar a un dispositivo: {error}")
    return {"enviados": enviados, "hora": ahora.strftime("%H:%M")}
