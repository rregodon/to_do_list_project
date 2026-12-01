"""Transcripción de notas de voz.

La app manda el audio tal cual; aquí se reduce (mono, 16 kHz, poco peso) para
que quepa en el límite de Groq, y se pide el texto a Whisper. El audio no se
guarda en el servidor: se borra en cuanto hay texto.

Necesita la variable de entorno GROQ_API_KEY (gratis en console.groq.com).
"""
import json
import os
import shutil
import subprocess
import tempfile
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from . import auth

router = APIRouter(prefix="/api/transcribir", dependencies=[Depends(auth.requiere_login)])

URL_GROQ = "https://api.groq.com/openai/v1/audio/transcriptions"
MODELO = "whisper-large-v3"
MAX_SUBIDA = 300 * 1024 * 1024   # lo que aceptamos desde el móvil
MAX_GROQ = 24 * 1024 * 1024      # Groq admite 25 MB por petición
TROZO_SEGUNDOS = 3600            # si aún pesa mucho, se parte en trozos de 1 hora


def clave() -> str:
    return os.environ.get("GROQ_API_KEY", "").strip()


def ffmpeg() -> str | None:
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return shutil.which("ffmpeg")


def reducir(origen: Path, carpeta: Path) -> list[Path]:
    """Convierte el audio a voz ligera (opus 16 kbps, ~7 MB por hora).
    Devuelve uno o varios trozos que caben en Groq."""
    exe = ffmpeg()
    if not exe:
        return [origen]
    base = ["-hide_banner", "-loglevel", "error", "-y", "-i", str(origen),
            "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "16k"]
    salida = carpeta / "voz.ogg"
    subprocess.run([exe, *base, str(salida)], check=True, timeout=900)
    if salida.stat().st_size <= MAX_GROQ:
        return [salida]
    patron = carpeta / "trozo-%03d.ogg"
    subprocess.run([exe, *base, "-f", "segment", "-segment_time", str(TROZO_SEGUNDOS), str(patron)],
                   check=True, timeout=900)
    return sorted(carpeta.glob("trozo-*.ogg"))


def pedir_texto(archivo: Path, idioma: str, contexto: str = "") -> str:
    """Llama a Groq (formato multipart, como un formulario web)."""
    frontera = uuid.uuid4().hex
    partes = []
    for nombre, valor in (("model", MODELO), ("language", idioma), ("response_format", "json"),
                          ("temperature", "0"), *((("prompt", contexto),) if contexto else ())):
        partes.append(f'--{frontera}\r\nContent-Disposition: form-data; name="{nombre}"\r\n\r\n{valor}\r\n'.encode())
    partes.append(
        f'--{frontera}\r\nContent-Disposition: form-data; name="file"; filename="{archivo.name}"\r\n'
        f"Content-Type: application/octet-stream\r\n\r\n".encode()
        + archivo.read_bytes() + b"\r\n")
    partes.append(f"--{frontera}--\r\n".encode())
    peticion = urllib.request.Request(URL_GROQ, data=b"".join(partes), method="POST", headers={
        "Authorization": f"Bearer {clave()}",
        "Content-Type": f"multipart/form-data; boundary={frontera}",
        "User-Agent": "mis-tareas",
    })
    try:
        with urllib.request.urlopen(peticion, timeout=600) as respuesta:
            return json.loads(respuesta.read()).get("text", "").strip()
    except urllib.error.HTTPError as error:
        if error.code == 401:
            raise HTTPException(502, "La clave de Groq no es válida")
        if error.code == 429:
            raise HTTPException(429, "Groq está saturado o se ha llegado al límite del día. Prueba más tarde")
        raise HTTPException(502, f"Groq respondió con error {error.code}")
    except (urllib.error.URLError, TimeoutError):
        raise HTTPException(502, "No se pudo conectar con Groq")


@router.get("/estado")
def estado():
    """Para que la app sepa si puede transcribir."""
    return {"activo": bool(clave())}


@router.post("")
async def transcribir(request: Request, idioma: str = "es", contexto: str = ""):
    # De qué va la clase (asignatura y tarea): ayuda a Whisper con las palabras técnicas
    contexto = " ".join(contexto.split())[:400]
    if not clave():
        raise HTTPException(503, "Falta configurar GROQ_API_KEY")
    if not idioma.isalpha() or len(idioma) > 3:
        raise HTTPException(400, "Idioma no válido")
    with tempfile.TemporaryDirectory() as tmp:
        carpeta = Path(tmp)
        origen = carpeta / "original"
        tamano = 0
        with origen.open("wb") as f:
            async for bloque in request.stream():
                tamano += len(bloque)
                if tamano > MAX_SUBIDA:
                    raise HTTPException(413, "El audio es demasiado grande")
                f.write(bloque)
        if tamano == 0:
            raise HTTPException(400, "No llegó ningún audio")
        try:
            trozos = await run_in_threadpool(reducir, origen, carpeta)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            raise HTTPException(422, "No se pudo leer el audio")
        if any(t.stat().st_size > MAX_GROQ for t in trozos):
            raise HTTPException(413, "El audio es demasiado grande")
        textos = [await run_in_threadpool(pedir_texto, t, idioma, contexto) for t in trozos]
    return {"texto": " ".join(t for t in textos if t)}
