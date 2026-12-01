"""Tests de la transcripción de notas de voz (Groq simulado)."""
import io
import json
import subprocess

import pytest

from app import transcribir
from tests.test_sync import cliente  # noqa: F401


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
                     headers={"Content-Type": "audio/mp4"})
    assert r.status_code == 200, r.text
    assert r.json() == {"texto": "Hola, esto es una prueba."}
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
    assert cliente.post("/api/transcribir", content=b"esto no es audio").status_code == 422
    assert groq == []


def test_idioma_raro(cliente, groq):
    assert cliente.post("/api/transcribir?idioma=../x", content=b"a").status_code == 400


def test_sin_contexto_no_manda_prompt(cliente, groq, audio):
    assert cliente.post("/api/transcribir", content=audio).status_code == 200
    assert b'name="prompt"' not in groq[0].data
