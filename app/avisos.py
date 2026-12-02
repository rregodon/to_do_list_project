"""Avisos al instante entre dispositivos (Server-Sent Events).

Cada dispositivo con la app abierta deja una conexión abierta en /api/eventos.
Cuando otro dispositivo sincroniza un cambio, el servidor avisa por ahí a todos
("hay cambios hasta la versión N") y cada uno pide lo nuevo al momento,
en vez de esperar a que pase un rato o a cerrar y abrir la app.
"""
import asyncio

from fastapi import APIRouter, Depends, Request
from fastapi.responses import StreamingResponse

from . import auth

router = APIRouter(prefix="/api")

LATIDO = 20  # segundos: un "sigo aquí" para que no se corte la conexión
_colas: set[asyncio.Queue] = set()
_bucle: asyncio.AbstractEventLoop | None = None


def notificar(version: int):
    """Se llama tras guardar cambios (desde cualquier hilo)."""
    if _bucle is None:
        return
    for cola in list(_colas):
        _bucle.call_soon_threadsafe(cola.put_nowait, version)


@router.get("/eventos", dependencies=[Depends(auth.requiere_login)])
async def eventos(request: Request):
    global _bucle
    _bucle = asyncio.get_running_loop()
    cola: asyncio.Queue = asyncio.Queue()
    _colas.add(cola)

    async def flujo():
        try:
            yield "retry: 3000\n\n"
            while True:
                try:
                    version = await asyncio.wait_for(cola.get(), LATIDO)
                    yield f"data: {version}\n\n"
                except asyncio.TimeoutError:
                    if await request.is_disconnected():
                        break
                    yield ": latido\n\n"
        finally:
            _colas.discard(cola)

    return StreamingResponse(flujo(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache", "X-Accel-Buffering": "no",
    })
