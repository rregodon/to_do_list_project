"""Tests de la sincronización. Ejecutar con:  python -m pytest"""
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.pool import StaticPool
from sqlmodel import Session, SQLModel, create_engine

from app.database import obtener_sesion
from app.main import app


@pytest.fixture
def cliente():
    # Base de datos en memoria: cada test empieza vacío
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    SQLModel.metadata.create_all(engine)

    def sesion_de_prueba():
        with Session(engine) as sesion:
            yield sesion

    app.dependency_overrides[obtener_sesion] = sesion_de_prueba
    yield TestClient(app)
    app.dependency_overrides.clear()


def tarea(id="t1", actualizado=1000, **extra):
    return {"id": id, "titulo": "Comprar pan", "creada": 1000, "actualizado": actualizado, **extra}


def sync(cliente, cursor=0, **cambios):
    r = cliente.post("/api/sync", json={"cursor": cursor, **cambios})
    assert r.status_code == 200, r.text
    return r.json()


def test_sincronizacion_vacia(cliente):
    assert sync(cliente) == {"cursor": 0, "proyectos": [], "etiquetas": [], "tareas": [], "ajustes": []}


def test_un_dispositivo_crea_y_otro_lo_recibe(cliente):
    proyecto = {"id": "p1", "nombre": "Casa", "color": "verde", "actualizado": 1000}
    etiqueta = {"id": "e1", "nombre": "recados", "actualizado": 1000}
    t = tarea(proyecto_id="p1", etiquetas=["e1"], prioridad=1, fecha="2026-11-20")
    r = sync(cliente, proyectos=[proyecto], etiquetas=[etiqueta], tareas=[t])
    assert r["cursor"] == 1

    otro = sync(cliente, cursor=0)
    assert otro["proyectos"][0]["nombre"] == "Casa"
    assert otro["etiquetas"][0]["color"] == "gris"
    recibida = otro["tareas"][0]
    assert recibida["etiquetas"] == ["e1"]
    assert recibida["prioridad"] == 1
    assert "version" not in recibida

    # Quien ya está al día no recibe nada
    assert sync(cliente, cursor=1)["tareas"] == []


def test_gana_el_cambio_mas_reciente(cliente):
    sync(cliente, tareas=[tarea(actualizado=1000)])
    sync(cliente, tareas=[tarea(actualizado=3000, titulo="Nuevo")])
    # Llega tarde un cambio más antiguo: se ignora
    sync(cliente, tareas=[tarea(actualizado=2000, titulo="Viejo")])
    assert sync(cliente)["tareas"][0]["titulo"] == "Nuevo"


def test_borrado_llega_a_los_demas(cliente):
    sync(cliente, tareas=[tarea()])
    r = sync(cliente, cursor=1, tareas=[tarea(actualizado=2000, borrado=True)])
    assert r["cursor"] == 2
    assert r["tareas"][0]["borrado"] is True


def test_datos_no_validos(cliente):
    for mala in [tarea(prioridad=7), tarea(titulo=""), tarea(fecha="mañana"), tarea(id="a b")]:
        assert cliente.post("/api/sync", json={"tareas": [mala]}).status_code == 422
    proyecto = {"id": "p1", "nombre": "X", "color": "fucsia", "actualizado": 1}
    assert cliente.post("/api/sync", json={"proyectos": [proyecto]}).status_code == 422


def test_ajustes_se_comparten(cliente):
    ajuste = {"id": "general", "actualizado": 1000, "valor": {"fondo": "glaciar", "texto": "grande"}}
    sync(cliente, ajustes=[ajuste])
    assert sync(cliente)["ajustes"][0]["valor"]["texto"] == "grande"
    enorme = {**ajuste, "valor": {"x": "a" * 5000}}
    assert cliente.post("/api/sync", json={"ajustes": [enorme]}).status_code == 422


def test_carpetas_y_subtareas(cliente):
    carpeta = {"id": "c1", "nombre": "Trabajo", "carpeta": True, "actualizado": 1000}
    lista = {"id": "p1", "nombre": "Reuniones", "carpeta_id": "c1", "actualizado": 1000}
    paso = tarea(id="t2", padre_id="t1", proyecto_id="p1")
    sync(cliente, proyectos=[carpeta, lista], tareas=[tarea(proyecto_id="p1"), paso])
    r = sync(cliente)
    proyectos = {p["id"]: p for p in r["proyectos"]}
    assert proyectos["c1"]["carpeta"] is True and proyectos["p1"]["carpeta_id"] == "c1"
    assert {t["id"]: t["padre_id"] for t in r["tareas"]} == {"t1": None, "t2": "t1"}


def test_migracion_anade_columnas_nuevas(tmp_path, monkeypatch):
    """Una base de datos creada por la versión anterior recibe las columnas nuevas."""
    import sqlite3
    from sqlmodel import create_engine as crear
    from app import database
    ruta = tmp_path / "vieja.db"
    con = sqlite3.connect(ruta)
    con.execute("CREATE TABLE proyecto (id VARCHAR PRIMARY KEY, actualizado BIGINT, borrado BOOLEAN, nombre VARCHAR, color VARCHAR, orden FLOAT, version INTEGER)")
    con.execute("CREATE TABLE etiqueta (id VARCHAR PRIMARY KEY, actualizado BIGINT, borrado BOOLEAN, nombre VARCHAR, color VARCHAR, orden FLOAT, version INTEGER)")
    con.execute("INSERT INTO proyecto VALUES ('p1', 1, 0, 'Casa', 'azul', 0, 1)")
    con.commit(); con.close()
    monkeypatch.setattr(database, "engine", crear(f"sqlite:///{ruta}"))
    database.crear_tablas()
    con = sqlite3.connect(ruta)
    assert con.execute("SELECT carpeta, carpeta_id FROM proyecto").fetchone() == (0, None)


def test_avisa_a_los_demas_con_los_cambios(cliente, monkeypatch):
    from app import avisos
    avisados = []
    monkeypatch.setattr(avisos, "notificar", lambda v, cambios=None: avisados.append((v, cambios)))
    sync(cliente, tareas=[tarea()])
    assert avisados[0][0] == 1 and avisados[0][1]["tareas"][0]["id"] == "t1"
    sync(cliente)  # sin cambios: no se avisa a nadie
    sync(cliente, tareas=[tarea(actualizado=500)])  # más viejo: no se guarda ni se avisa con él
    assert len(avisados) == 2 and avisados[1][1]["tareas"] == []


def test_aviso_sin_datos_si_son_muchos():
    import asyncio
    from app import avisos
    cola = asyncio.Queue()
    bucle = asyncio.new_event_loop()
    avisos._bucle, avisos._colas = bucle, {cola}
    try:
        avisos.notificar(3, {"tareas": [{"id": str(i)} for i in range(500)]})
        avisos.notificar(4, {"tareas": [{"id": "x"}]})
        bucle.run_until_complete(asyncio.sleep(0))
        assert cola.get_nowait() == '{"v":3}'
        assert '"cambios"' in cola.get_nowait()
    finally:
        avisos._bucle, avisos._colas = None, set()
        bucle.close()
