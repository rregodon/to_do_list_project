"""Tests del aviso diario (notificaciones)."""
from datetime import datetime

import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app import push
from tests.test_sync import cliente  # noqa: F401  (misma base de datos de prueba)


def dispositivo():
    """Simula las claves que genera el iPhone al activar los avisos."""
    privada = ec.generate_private_key(ec.SECP256R1())
    return privada, push.b64(push.bytes_publicos(privada.public_key())), push.b64(b"0123456789abcdef")


def descifrar(cuerpo, privada, auth):
    """Lo que hace el iPhone al recibir el aviso (RFC 8291), para comprobar el cifrado."""
    sal, largo = cuerpo[:16], cuerpo[20]
    publica_servidor = cuerpo[21:21 + largo]
    publica_disp = push.bytes_publicos(privada.public_key())
    compartido = privada.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), publica_servidor))
    ikm = push.hkdf(push.desde_b64(auth), compartido, b"WebPush: info\x00" + publica_disp + publica_servidor, 32)
    cek = push.hkdf(sal, ikm, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = push.hkdf(sal, ikm, b"Content-Encoding: nonce\x00", 12)
    return AESGCM(cek).decrypt(nonce, cuerpo[21 + largo:], None)[:-1]


def test_el_cifrado_se_puede_descifrar():
    privada, p256dh, auth = dispositivo()
    assert descifrar(push.cifrar(b'{"hola": 1}', p256dh, auth), privada, auth) == b'{"hola": 1}'


def test_firma_vapid_valida():
    clave = ec.generate_private_key(ec.SECP256R1())
    token = push.firma_vapid(clave, "https://web.push.apple.com/abc", "https://mi-app.example")
    cabecera, datos, firma = token.split(".")
    assert len(push.desde_b64(firma)) == 64
    assert b'"aud": "https://web.push.apple.com"' in push.desde_b64(datos)


@pytest.mark.parametrize("hora,ultimo,ahora,esperado", [
    ("08:00", None, "07:59", False),
    ("08:00", None, "08:00", True),
    ("08:00", None, "10:30", True),        # el servidor tardó en despertar: aún se avisa
    ("08:00", None, "11:30", False),       # demasiado tarde: mejor no avisar
    ("08:00", "2026-11-30", "08:15", False),  # ya avisado hoy
    ("08:00", "2026-11-29", "08:15", True),
])
def test_cuando_toca_avisar(hora, ultimo, ahora, esperado):
    sus = push.SuscripcionPush(id="x", endpoint="https://e", p256dh="", auth="", hora=hora, ultimo_aviso=ultimo)
    hh, mm = map(int, ahora.split(":"))
    assert push.toca_avisar(sus, datetime(2026, 11, 30, hh, mm, tzinfo=push.ZONA)) is esperado


def test_suscribir_y_avisar_una_vez_al_dia(cliente, monkeypatch):  # noqa: F811
    enviados = []
    monkeypatch.setattr(push, "enviar", lambda sesion, sus, aviso, contacto: enviados.append(sus.endpoint) or True)
    _, p256dh, auth = dispositivo()
    assert cliente.get("/api/push/clave").json()["clave"]
    datos = {"endpoint": "https://web.push.apple.com/xyz", "p256dh": p256dh, "auth": auth, "hora": "00:00"}
    assert cliente.post("/api/push/suscribir", json=datos).status_code == 200
    # A las 00:00 ya ha pasado: el primer aviso será mañana
    assert cliente.get("/api/push/avisar").json()["enviados"] == 0
    assert cliente.post("/api/push/probar", json={"endpoint": datos["endpoint"]}).status_code == 200
    assert enviados == [datos["endpoint"]]
    assert cliente.post("/api/push/suscribir", json={**datos, "hora": "8:00"}).status_code == 422
    assert cliente.post("/api/push/baja", json={"endpoint": datos["endpoint"]}).status_code == 200
    assert cliente.post("/api/push/probar", json={"endpoint": datos["endpoint"]}).status_code == 404
