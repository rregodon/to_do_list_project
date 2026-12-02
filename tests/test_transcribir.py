"""Tests de la transcripción de notas de voz (Groq simulado)."""
import io
import json
import subprocess
import time

import pytest

from app import transcribir
from tests.test_sync import cliente  # noqa: F401


def esperar(cliente, r):
    """Sube el audio y espera a que el trabajo termine (como hace la app)."""
    assert r.status_code == 202, r.text
    for _ in range(200):
        estado = cliente.get(f"/api/transcribir/{r.json()['trabajo']}").json()
        if estado["estado"] != "procesando":
            return estado
        time.sleep(0.05)
    raise AssertionError("no terminó")


@pytest.fixture
def audio(tmp_path):
    """Dos segundos de tono en m4a, como una nota grabada en el iPhone."""
    ruta = tmp_path / "nota.m4a"
    subprocess.run([transcribir.ffmpeg(), "-loglevel", "error", "-f", "lavfi", "-i",
                    "sine=frequency=440:duration=2", "-c:a", "aac", str(ruta)], check=True)
    return ruta.read_bytes()


@pytest.fixture
def groq(monkeypatch):
    """Sustituye la llamada a Groq y guarda lo que se le mandó."""
    llamadas = []

    class Respuesta(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            pass

    def falso(peticion, timeout):
        llamadas.append(peticion)
        return Respuesta(json.dumps({"text": " Hola, esto es una prueba. "}).encode())

    monkeypatch.setenv("GROQ_API_KEY", "clave-de-prueba")
    monkeypatch.setattr(transcribir.urllib.request, "urlopen", falso)
    return llamadas


def test_estado_sin_clave(cliente, monkeypatch):
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    assert cliente.get("/api/transcribir/estado").json() == {"activo": False}
    assert cliente.post("/api/transcribir", content=b"x").status_code == 503


def test_transcribe_y_reduce_el_audio(cliente, groq, audio):
    r = cliente.post("/api/transcribir?idioma=es&contexto=Clase%20de%20Criptograf%C3%ADa%3A%20RSA", content=audio,
                     headers={"Content-Type": "audio/x-raro"})
    estado = esperar(cliente, r)
    assert estado["estado"] == "listo" and estado["texto"] == "Hola, esto es una prueba."
    assert cliente.get("/api/transcribir/estado").json() == {"activo": True}
    peticion = groq[0]
    assert peticion.full_url == transcribir.URL_GROQ
    assert peticion.get_header("Authorization") == "Bearer clave-de-prueba"
    assert b'name="model"\r\n\r\nwhisper-large-v3' in peticion.data
    assert b'name="language"\r\n\r\nes' in peticion.data
    assert 'name="prompt"\r\n\r\nClase de Criptografía: RSA'.encode() in peticion.data
    assert b'filename="voz.ogg"' in peticion.data and b"OggS" in peticion.data


def test_audio_vacio_o_roto(cliente, groq):
    assert cliente.post("/api/transcribir", content=b"").status_code == 400
    estado = esperar(cliente, cliente.post("/api/transcribir", content=b"esto no es audio"))
    assert estado["estado"] == "error" and estado["codigo"] == 422
    assert groq == []


def test_si_ya_cabe_se_manda_tal_cual(cliente, groq, audio):
    estado = esperar(cliente, cliente.post("/api/transcribir", content=audio, headers={"Content-Type": "audio/mp4"}))
    assert estado["estado"] == "listo"
    assert b'filename="voz.m4a"' in groq[0].data and b"OggS" not in groq[0].data


def test_trabajo_desconocido(cliente):
    assert cliente.get("/api/transcribir/noexiste").status_code == 404


def test_groq_falla(cliente, monkeypatch, audio):
    import urllib.error
    monkeypatch.setenv("GROQ_API_KEY", "x")
    def falso(peticion, timeout):
        raise urllib.error.HTTPError(peticion.full_url, 429, "", {}, None)
    monkeypatch.setattr(transcribir.urllib.request, "urlopen", falso)
    estado = esperar(cliente, cliente.post("/api/transcribir", content=audio, headers={"Content-Type": "audio/mp4"}))
    assert estado["estado"] == "error" and estado["codigo"] == 429


def test_idioma_raro(cliente, groq):
    assert cliente.post("/api/transcribir?idioma=../x", content=b"a").status_code == 400


def test_sin_contexto_no_manda_prompt(cliente, groq, audio):
    assert esperar(cliente, cliente.post("/api/transcribir", content=audio))["estado"] == "listo"
    assert b'name="prompt"' not in groq[0].data


def test_quita_texto_inventado():
    seg = lambda t, **k: {"text": t, "no_speech_prob": 0.1, "avg_logprob": -0.3, "compression_ratio": 1.5, **k}
    respuesta = {"text": "todo", "segments": [
        seg(" Hoy vemos los qubits."),
        seg(" Gracias por ver el video."),                      # frase típica inventada
        seg(" Mmm", no_speech_prob=0.9, avg_logprob=-1.5),      # silencio
        seg(" la la la la la la", compression_ratio=3.1),       # bucle repetido
        seg(" El algoritmo de Shor."), seg(" El algoritmo de Shor."),
    ]}
    assert transcribir.limpiar_texto(respuesta) == "Hoy vemos los qubits. El algoritmo de Shor."
    assert transcribir.limpiar_texto({"text": " solo texto "}) == "solo texto"
