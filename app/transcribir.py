"""Transcripción de notas de voz.

La app manda el audio tal cual; aquí se reduce (mono, 16 kHz, poco peso) para
que quepa en el límite de Groq, y se pide el texto a Whisper. El audio no se
guarda en el servidor: se borra en cuanto hay texto.

Necesita la variable de entorno GROQ_API_KEY (gratis en console.groq.com).
"""
import json
import re
import os
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request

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
    """Convierte el audio a voz ligera (opus 32 kbps, ~14 MB por hora).
    Devuelve uno o varios trozos que caben en Groq."""
    exe = ffmpeg()
    if not exe:
        return [origen]
    base = ["-hide_banner", "-loglevel", "error", "-y", "-i", str(origen),
            "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "32k"]
    salida = carpeta / "voz.ogg"
    subprocess.run([exe, *base, str(salida)], check=True, timeout=900)
    if salida.stat().st_size <= MAX_GROQ:
        return [salida]
    patron = carpeta / "trozo-%03d.ogg"
    subprocess.run([exe, *base, "-f", "segment", "-segment_time", str(TROZO_SEGUNDOS), str(patron)],
                   check=True, timeout=900)
    return sorted(carpeta.glob("trozo-*.ogg"))


# Frases que Whisper se inventa en silencios o ruido (vienen de subtítulos de vídeos)
INVENTADAS = re.compile(
    r"amara\.org|subtítulos (realizados|por)|gracias por ver|suscríbete|dale (a )?like|"
    r"nos vemos en el (próximo|siguiente) (vídeo|video)", re.I)


def limpiar_texto(respuesta: dict) -> str:
    """Quita los trozos en los que Whisper no oía voz o se repetía (suele inventarse texto ahí)."""
    segmentos = respuesta.get("segments")
    if not segmentos:
        return respuesta.get("text", "").strip()
    buenos = []
    for seg in segmentos:
        texto = seg.get("text", "").strip()
        sin_voz = seg.get("no_speech_prob", 0) > 0.6 and seg.get("avg_logprob", 0) < -1.0
        repetido = seg.get("compression_ratio", 0) > 2.4
        if not texto or sin_voz or repetido or INVENTADAS.search(texto):
            continue
        if buenos and texto == buenos[-1]:  # la misma frase dos veces seguidas
            continue
        buenos.append(texto)
    return " ".join(buenos)


def pedir_texto(archivo: Path, idioma: str, contexto: str = "") -> str:
    """Llama a Groq (formato multipart, como un formulario web)."""
    frontera = uuid.uuid4().hex
    partes = []
    for nombre, valor in (("model", MODELO), ("language", idioma), ("response_format", "verbose_json"),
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
            return limpiar_texto(json.loads(respuesta.read()))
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


# ---------- Transcripción por detrás ----------
# Reducir y transcribir una clase larga puede tardar minutos en el servidor gratis,
# más de lo que el iPad espera una respuesta. Por eso: la app sube el audio, recibe
# un número de "trabajo" al momento y va preguntando hasta que el texto está listo.

TRABAJOS: dict[str, dict] = {}   # id -> {"estado", "texto", "error", "codigo", "hora"}
UNO_A_LA_VEZ = threading.Semaphore(1)  # el servidor gratis tiene poca memoria
CADUCA = 3600                     # los resultados se guardan 1 hora

# Formatos que Groq acepta directamente (si además caben, no hace falta reducirlos)
EXTENSIONES = {"audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/m4a": "m4a", "audio/aac": "m4a",
               "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/webm": "webm", "audio/ogg": "ogg",
               "audio/opus": "ogg", "audio/wav": "wav", "audio/x-wav": "wav", "audio/flac": "flac"}


def limpiar_viejos():
    limite = time.time() - CADUCA
    for clave_t in [k for k, t in TRABAJOS.items() if t["hora"] < limite and t["estado"] != "procesando"]:
        TRABAJOS.pop(clave_t, None)


def procesar(trabajo_id: str, carpeta: Path, origen: Path, tipo: str, idioma: str, contexto: str):
    trabajo = TRABAJOS[trabajo_id]
    try:
        with UNO_A_LA_VEZ:
            ext = EXTENSIONES.get(tipo.split(";")[0].strip().lower())
            if ext and origen.stat().st_size <= MAX_GROQ:
                directo = origen.rename(carpeta / f"voz.{ext}")
                trozos = [directo]
            else:
                trozos = reducir(origen, carpeta)
            if any(t.stat().st_size > MAX_GROQ for t in trozos):
                raise HTTPException(413, "El audio es demasiado grande")
            textos = [pedir_texto(t, idioma, contexto) for t in trozos]
        trabajo.update(estado="listo", texto=" ".join(t for t in textos if t))
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        trabajo.update(estado="error", codigo=422, error="No se pudo leer el audio")
    except HTTPException as error:
        trabajo.update(estado="error", codigo=error.status_code, error=error.detail)
    except Exception as error:  # que un fallo raro no deje el trabajo colgado
        trabajo.update(estado="error", codigo=500, error=f"Fallo inesperado: {error}")
    finally:
        trabajo["hora"] = time.time()
        shutil.rmtree(carpeta, ignore_errors=True)  # el audio no se queda en el servidor


@router.post("", status_code=202)
async def transcribir(request: Request, idioma: str = "es", contexto: str = ""):
    # De qué va la clase (asignatura y tarea): ayuda a Whisper con las palabras técnicas
    contexto = " ".join(contexto.split())[:800]
    if not clave():
        raise HTTPException(503, "Falta configurar GROQ_API_KEY")
    if not idioma.isalpha() or len(idioma) > 3:
        raise HTTPException(400, "Idioma no válido")
    limpiar_viejos()
    carpeta = Path(tempfile.mkdtemp(prefix="voz-"))
    origen = carpeta / "original"
    tamano = 0
    try:
        with origen.open("wb") as f:
            async for bloque in request.stream():
                tamano += len(bloque)
                if tamano > MAX_SUBIDA:
                    raise HTTPException(413, "El audio es demasiado grande")
                f.write(bloque)
        if tamano == 0:
            raise HTTPException(400, "No llegó ningún audio")
    except BaseException:
        shutil.rmtree(carpeta, ignore_errors=True)
        raise
    trabajo_id = uuid.uuid4().hex
    TRABAJOS[trabajo_id] = {"estado": "procesando", "texto": None, "error": None, "codigo": None, "hora": time.time()}
    threading.Thread(target=procesar, daemon=True,
                     args=(trabajo_id, carpeta, origen, request.headers.get("content-type", ""), idioma, contexto)).start()
    return {"trabajo": trabajo_id}


@router.get("/{trabajo_id}")
def estado_trabajo(trabajo_id: str):
    trabajo = TRABAJOS.get(trabajo_id)
    if not trabajo:
        # El servidor se reinició (o pasó más de 1 hora): la app vuelve a subir el audio
        raise HTTPException(404, "Ese trabajo ya no existe")
    return {k: trabajo[k] for k in ("estado", "texto", "error", "codigo")}
