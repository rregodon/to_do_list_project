"""Acceso con contraseña.

La contraseña se configura con la variable de entorno APP_PASSWORD.
Si no está definida (por ejemplo, en tu ordenador), no se pide contraseña.
Al iniciar sesión, el navegador guarda una cookie firmada durante un año.
"""
import hmac
import os
import threading
import time

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

CONTRASENA = os.environ.get("APP_PASSWORD")
# Clave para firmar la cookie. En internet hay que definirla (Render la genera sola)
CLAVE_SECRETA = os.environ.get("SECRET_KEY", "solo-para-desarrollo-local")
EN_INTERNET = bool(os.environ.get("RENDER"))  # Render define esta variable

if EN_INTERNET and (not CONTRASENA or "SECRET_KEY" not in os.environ):
    # Mejor no arrancar que dejar la app abierta a cualquiera
    raise RuntimeError("Faltan las variables de entorno APP_PASSWORD o SECRET_KEY")

router = APIRouter(prefix="/api")


def requiere_login(request: Request):
    """Dependencia: corta la petición si no se ha iniciado sesión."""
    if CONTRASENA and not request.session.get("autenticado"):
        raise HTTPException(status_code=401, detail="Hay que iniciar sesión")


class DatosLogin(BaseModel):
    contrasena: str


# Tras 5 contraseñas fallidas, nadie puede probar más durante 15 minutos
MAX_FALLOS = 5
BLOQUEO = 15 * 60
_fallos: list[float] = []  # momentos de los últimos fallos
_cerrojo = threading.Lock()


def bloqueado_hasta(ahora: float) -> float:
    recientes = [t for t in _fallos if ahora - t < BLOQUEO]
    _fallos[:] = recientes
    return recientes[-MAX_FALLOS] + BLOQUEO if len(recientes) >= MAX_FALLOS else 0


@router.post("/login", status_code=204)
def login(datos: DatosLogin, request: Request):
    with _cerrojo:
        hasta = bloqueado_hasta(time.time())
        if hasta:
            minutos = max(1, round((hasta - time.time()) / 60))
            raise HTTPException(status_code=429, detail=f"Demasiados intentos. Prueba dentro de {minutos} min")
        # compare_digest compara sin dar pistas por el tiempo que tarda
        correcta = bool(CONTRASENA) and hmac.compare_digest(datos.contrasena.encode(), CONTRASENA.encode())
        if not correcta:
            _fallos.append(time.time())
    if not correcta:
        time.sleep(1)  # frena a quien intente adivinarla probando muchas
        raise HTTPException(status_code=401, detail="Contraseña incorrecta")
    request.session["autenticado"] = True


@router.post("/logout", status_code=204)
def logout(request: Request):
    request.session.clear()
