// Lógica de la app de tareas.
//
// Todo se guarda primero en este dispositivo (localStorage), así la app
// abre al instante y funciona sin conexión. Por detrás, se sincroniza con
// el servidor (/api/sync) para tener lo mismo en el iPhone, el iPad y el ordenador.
//
// Nota: en el servidor las listas se llaman "proyectos", y "importante"
// se guarda como prioridad 1 (el resto, prioridad 4).

const COLORES = ["azul", "indigo", "morado", "rosa", "rojo", "naranja", "amarillo", "verde", "turquesa", "gris"];
const TIPOS = ["proyectos", "etiquetas", "tareas", "ajustes"];
const CLAVE = "tareas-v1";
const CLAVE_AJUSTES = "ajustes-v1";

const $ = (id) => document.getElementById(id);

// ---------- Datos guardados en el dispositivo ----------

function datosVacios() {
  return {
    proyectos: {}, etiquetas: {}, tareas: {}, ajustes: {},
    cursor: 0,                                                               // última versión recibida del servidor
    pendientes: { proyectos: [], etiquetas: [], tareas: [], ajustes: [] }, // ids aún sin enviar
    ultimaSync: null,
  };
}

function leerJSON(clave, porDefecto) {
  try {
    return { ...porDefecto, ...JSON.parse(localStorage.getItem(clave)) };
  } catch {
    return porDefecto;
  }
}

const db = leerJSON(CLAVE, datosVacios());
// Datos guardados por una versión anterior de la app
db.ajustes ??= {};
db.pendientes.ajustes ??= [];

// Se guarda en el móvil un instante después (en segundo plano), así tocar algo
// no frena la animación. Al salir de la app se guarda en el momento.
let temporizadorPersistir = null;
function persistir() {
  clearTimeout(temporizadorPersistir);
  temporizadorPersistir = setTimeout(persistirYa, 300);
}
function persistirYa() {
  clearTimeout(temporizadorPersistir);
  temporizadorPersistir = null;
  localStorage.setItem(CLAVE, JSON.stringify(db));
}
addEventListener("pagehide", persistirYa);
document.addEventListener("visibilitychange", () => { if (document.hidden) persistirYa(); });

function nuevoId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}

// Guarda (crea o modifica) un registro y lo apunta para sincronizar
function guardar(tipo, registro, { repintar = true } = {}) {
  registro.actualizado = Math.max(Date.now(), (db[tipo][registro.id]?.actualizado ?? 0) + 1);
  db[tipo][registro.id] = registro;
  if (!db.pendientes[tipo].includes(registro.id)) db.pendientes[tipo].push(registro.id);
  persistir();
  if (repintar) pintar();
  programarSync(0); // al momento (los cambios seguidos se juntan en un solo envío)
}

// Igual que guardar(), pero para muchos registros de golpe
function guardarVarios(tipo, registros) {
  for (const registro of registros) {
    registro.actualizado = Math.max(Date.now(), (db[tipo][registro.id]?.actualizado ?? 0) + 1);
    db[tipo][registro.id] = registro;
    if (!db.pendientes[tipo].includes(registro.id)) db.pendientes[tipo].push(registro.id);
  }
  persistir();
  pintar();
  programarSync(0);
}

const vivos = (tipo) => Object.values(db[tipo]).filter((r) => !r.borrado);

// ---------- Sincronización ----------

let sincronizando = false;
let temporizadorSync = null;

function programarSync(ms = 0) {
  clearTimeout(temporizadorSync);
  temporizadorSync = setTimeout(sincronizar, ms);
}

let otraVez = false; // llegó un cambio mientras se sincronizaba: repetir al terminar
// Al abrir la app (o volver tras un rato) aún no sabemos si hay cambios de otros
// dispositivos: hasta que conteste el servidor se dice "Conectando…", no la hora vieja
let alDia = false;
let ocultaDesde = 0;
async function sincronizar() {
  if (sincronizando) { otraVez = true; return; }
  sincronizando = true;
  otraVez = false;
  const envio = { cursor: db.cursor };
  for (const tipo of TIPOS) {
    envio[tipo] = db.pendientes[tipo].map((id) => db[tipo][id]).filter(Boolean);
  }

  try {
    const respuesta = await fetch("/api/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(envio),
    });
    if (respuesta.status === 401) {
      location.href = "/login.html";
      return;
    }
    if (!respuesta.ok) throw new Error(`Error ${respuesta.status}`);
    const recibido = await respuesta.json();

    for (const tipo of TIPOS) {
      // Quitar de pendientes lo enviado (salvo si se ha vuelto a cambiar mientras tanto)
      const enviados = new Map(envio[tipo].map((r) => [r.id, r.actualizado]));
      db.pendientes[tipo] = db.pendientes[tipo].filter(
        (id) => !enviados.has(id) || db[tipo][id].actualizado !== enviados.get(id)
      );
    }
    alDia = true;
    aplicarRecibido(recibido, recibido.cursor);
  } catch (error) {
    mostrarEstadoSync(
      !navigator.onLine ? "Sin conexión"
        : error.message.startsWith("Error") ? `El servidor ha fallado (${error.message})`
        : "No se pudo conectar con el servidor"
    );
    programarSync(30000); // reintentar dentro de 30 s
  } finally {
    sincronizando = false;
    if (otraVez) programarSync(0);
  }
}

// Aplica lo que llega de otros dispositivos (gana el cambio más reciente)
function aplicarRecibido(recibido, cursor) {
  for (const tipo of TIPOS) {
    for (const r of recibido[tipo] ?? []) {
      const local = db[tipo][r.id];
      if (!local || r.actualizado >= local.actualizado) db[tipo][r.id] = r;
    }
  }
  const hayCambios = TIPOS.some((tipo) => recibido[tipo]?.length);
  db.cursor = Math.max(db.cursor, cursor);
  db.ultimaSync = Date.now();
  persistir();
  if (recibido.ajustes?.length) cargarAjustesCompartidos();
  if (hayCambios) pintar();
  mostrarEstadoSync();
}

function mostrarEstadoSync(texto) {
  if (texto === undefined) {
    const pendientes = TIPOS.reduce((n, t) => n + db.pendientes[t].length, 0);
    texto = !alDia && navigator.onLine
      ? "Conectando con el servidor…"
      : pendientes
      ? `${pendientes} cambio(s) por sincronizar`
      : db.ultimaSync
        ? `Sincronizado a las ${new Date(db.ultimaSync).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })}`
        : "";
  } else {
    texto += " · tus cambios están guardados en este dispositivo";
  }
  $("estado-sync").textContent = texto;
  $("info-ajustes").textContent = (texto ? texto + " · " : "") + `Versión ${VERSION_APP}`;
}

// ---------- Ajustes ----------
//
// El tema, los recuadros y el tamaño del texto se comparten entre tus
// dispositivos (se sincronizan como un registro "ajustes"). La foto de fondo
// se queda solo en el dispositivo donde la eliges, porque ocupa mucho.

// Fondos de color liso. "fijo" dice si el texto va en modo claro u oscuro.
const FONDOS = {
  // Claros
  glaciar:    { nombre: "Glaciar",    fijo: "claro",  v: "#dbe7f2" },
  perla:      { nombre: "Perla",      fijo: "claro",  v: "#ecebe7" },
  cielo:      { nombre: "Cielo",      fijo: "claro",  v: "#d3e4f8" },
  menta:      { nombre: "Menta",      fijo: "claro",  v: "#d5ede1" },
  lavanda:    { nombre: "Lavanda",    fijo: "claro",  v: "#e3def5" },
  melocoton:  { nombre: "Melocotón",  fijo: "claro",  v: "#f7e0d1" },
  arena:      { nombre: "Arena",      fijo: "claro",  v: "#eee4d2" },
  rosa:       { nombre: "Rosa",       fijo: "claro",  v: "#f5dbe4" },
  // Oscuros
  carbon:     { nombre: "Carbón",     fijo: "oscuro", v: "#1c1c1e" },
  negro:      { nombre: "Negro",      fijo: "oscuro", v: "#000000" },
  pizarra:    { nombre: "Pizarra",    fijo: "oscuro", v: "#1f2832" },
  medianoche: { nombre: "Medianoche", fijo: "oscuro", v: "#0f1a2e" },
  oceano:     { nombre: "Océano",     fijo: "oscuro", v: "#0c2a35" },
  bosque:     { nombre: "Bosque",     fijo: "oscuro", v: "#14241b" },
  ciruela:    { nombre: "Ciruela",    fijo: "oscuro", v: "#271c38" },
  vino:       { nombre: "Vino",       fijo: "oscuro", v: "#2d151c" },
  // Para los otros estilos
  ninguno:    { nombre: "Liso", claro: "#f2f2f7", oscuro: "#000000" },
};

// Lo que se comparte entre dispositivos
const COMPARTIDOS = ["temaElegido", "estilo", "variante", "fondo", "tema", "muestra", "recuadros", "texto", "carpetas"];

const ajustes = leerJSON(CLAVE_AJUSTES, {
  estilo: "cristal", variante: "liquido", recuadros: "cristal", temaElegido: "Glaciar", tema: "claro",
  fondo: "glaciar", texto: "normal", foto: null, usarFoto: false, fotoColor: null,
  colorDefecto: "azul", completadasAbiertas: false,
});

// Ajustes guardados por versiones anteriores de la app
if (ajustes.fondo === "foto") { ajustes.usarFoto = !!ajustes.foto; ajustes.fondo = ajustes.fondoAntesDeFoto; }
if (!FONDOS[ajustes.fondo] || ajustes.fondo === "ninguno" && ajustes.estilo === "cristal") {
  Object.assign(ajustes, { fondo: "glaciar", temaElegido: "Glaciar", estilo: "cristal", variante: "liquido", tema: "claro" });
}

function guardarAjustesLocales() {
  try {
    localStorage.setItem(CLAVE_AJUSTES, JSON.stringify(ajustes));
  } catch {
    avisar("La foto es demasiado grande para guardarla");
    ajustes.foto = null;
    ajustes.usarFoto = false;
    localStorage.setItem(CLAVE_AJUSTES, JSON.stringify(ajustes));
  }
  aplicarAjustes();
}

// Guarda en este dispositivo y lo manda a los demás
function guardarAjustes() {
  guardarAjustesLocales();
  const valor = Object.fromEntries(COMPARTIDOS.map((k) => [k, ajustes[k]]));
  guardar("ajustes", { id: "general", valor, borrado: false });
}

// Aplica los ajustes que llegan de otro dispositivo
function cargarAjustesCompartidos() {
  const r = db.ajustes.general;
  if (!r || r.borrado) return;
  const valor = { ...r.valor };
  if (valor.fondo && !FONDOS[valor.fondo]) delete valor.fondo;
  Object.assign(ajustes, valor);
  guardarAjustesLocales();
  if ($("dialogo-ajustes").open) pintarAjustes();
}

const oscuroDelSistema = matchMedia("(prefers-color-scheme: dark)");
oscuroDelSistema.addEventListener?.("change", () => aplicarAjustes());

const conFoto = () => ajustes.usarFoto && !!ajustes.foto;

function temaActual() {
  if (conFoto()) return "oscuro"; // con foto, letras blancas
  return FONDOS[ajustes.fondo]?.fijo ?? (ajustes.tema === "oscuro" ? "oscuro" : "claro");
}

function aplicarAjustes() {
  const tema = temaActual();
  const raiz = document.documentElement;
  raiz.dataset.tema = tema;
  raiz.dataset.estilo = ajustes.estilo;
  raiz.dataset.variante = ajustes.variante;
  raiz.dataset.recuadros = ajustes.recuadros ?? "cristal";
  raiz.dataset.texto = ajustes.texto ?? "normal";
  const f = FONDOS[ajustes.fondo] ?? FONDOS.ninguno;
  const color = conFoto() ? (ajustes.fotoColor ?? "#000000") : (ajustes.muestra ?? f.v ?? f[tema]);
  $("fondo").style.background = conFoto() ? `url(${ajustes.foto}) center / cover no-repeat` : color;
  document.body.classList.toggle("con-foto", conFoto());
  // La franja de arriba (hora y batería) del mismo color que el fondo
  raiz.style.background = color;
  document.querySelector('meta[name="theme-color"]').content = color;
}

// ---------- Utilidades ----------

// Crea un elemento HTML: h("div", { class: "x" }, "texto", otroElemento)
function h(etiqueta, atributos = {}, ...hijos) {
  const el = document.createElement(etiqueta);
  for (const [k, v] of Object.entries(atributos)) {
    if (v === false || v == null) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style") el.style.cssText = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...hijos.flat().filter((x) => x != null && x !== false));
  return el;
}

function svg(html) {
  const plantilla = document.createElement("template");
  plantilla.innerHTML = html.trim();
  return plantilla.content.firstChild;
}

const colorCss = (color) => `var(--${COLORES.includes(color) ? color : "azul"})`;
const ICONO_CHECK = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

const SIN_LISTA = "__sin_lista__"; // tareas antiguas que no están en ninguna lista

const porOrden = (a, b) => a.orden - b.orden || a.nombre.localeCompare(b.nombre);

// Listas de verdad (sin carpetas)
function listas() {
  return vivos("proyectos").filter((p) => !p.carpeta).sort(porOrden);
}

function carpetas() {
  return vivos("proyectos").filter((p) => p.carpeta).sort(porOrden);
}

// Carpeta en la que está una lista (null si está en el inicio o su carpeta ya no existe)
function carpetaDe(l) {
  const c = l.carpeta_id && db.proyectos[l.carpeta_id];
  return c && !c.borrado && c.carpeta ? c.id : null;
}

// Lo que se ve en una pantalla: en el inicio, carpetas y listas sueltas; dentro de una carpeta, sus listas
function elementosDe(carpetaId) {
  return vivos("proyectos").filter((p) => (p.carpeta ? !carpetaId : carpetaDe(p) === carpetaId)).sort(porOrden);
}

function listasDeCarpeta(id) {
  return listas().filter((l) => carpetaDe(l) === id);
}

// Tareas de una lista (sin contar las subtareas, que van dentro de su tarea)
function tareasDeLista(id) {
  return vivos("tareas").filter((t) => !t.padre_id && (id === SIN_LISTA ? !t.proyecto_id || !db.proyectos[t.proyecto_id] || db.proyectos[t.proyecto_id].borrado : t.proyecto_id === id));
}

// Pasos (subtareas) de una tarea: primero los pendientes, los hechos al final
function pasosDe(id) {
  return vivos("tareas").filter((t) => t.padre_id === id)
    .sort((a, b) => (a.completada ? 1 : 0) - (b.completada ? 1 : 0) || ordenDe(a) - ordenDe(b));
}

// ---------- Pantallas ----------

let listaAbierta = null; // id de la lista abierta, o null en la pantalla de inicio
let carpetaAbierta = null; // id de la carpeta abierta en la pantalla de inicio

function abrirLista(id) {
  listaAbierta = id;
  $("pantalla-inicio").hidden = !!id;
  $("pantalla-lista").hidden = !id;
  irArriba();
  pintar();
  entrarPantalla(id ? 1 : -1);
}

// Al entrar (1) o volver (-1), el contenido llega deslizándose desde el lado
function entrarPantalla(sentido) {
  const piezas = listaAbierta ? [$("titulo-lista"), $("tareas")] : [$("titulo-inicio"), $("rejilla")];
  for (const el of piezas) {
    el.animate([{ transform: `translateX(${sentido * 36}px)`, opacity: 0 }, { transform: "none", opacity: 1 }],
      { duration: 260, easing: SUAVE });
  }
}

$("btn-volver").addEventListener("click", () => abrirLista(null));

function abrirCarpeta(id) {
  carpetaAbierta = id;
  irArriba();
  pintar();
  entrarPantalla(id ? 1 : -1);
}

$("btn-volver-carpeta").addEventListener("click", () => abrirCarpeta(null));
$("btn-editar-carpeta").addEventListener("click", () => abrirFormLista(carpetaAbierta));

// ---------- Animaciones: que nada salte de sitio ----------
//
// Antes de redibujar se apunta dónde estaba cada elemento; después, cada uno
// se desliza desde su sitio anterior al nuevo (técnica "FLIP"). Los nuevos aparecen suaves.

const VERSION_APP = 39; // igual que el número de la caché en sw.js

const SUAVE = "cubic-bezier(.2,.8,.2,1)";

function deslizarCambios(contenedor, cambiar, duracion = 280) {
  const antes = new Map();
  for (const el of contenedor.querySelectorAll("[data-id]")) antes.set(el.dataset.id, el.getBoundingClientRect());
  cambiar();
  for (const el of contenedor.querySelectorAll("[data-id]")) {
    if (el.classList.contains("hueco")) continue;
    const r0 = antes.get(el.dataset.id);
    if (!r0) {
      if (antes.size) el.animate([{ opacity: 0, transform: "scale(.96)" }, { opacity: 1, transform: "none" }], { duration: duracion, easing: SUAVE });
      continue;
    }
    const r = el.getBoundingClientRect();
    const dx = r0.left - r.left, dy = r0.top - r.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    el.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: "none" }], { duration: duracion, easing: SUAVE });
  }
}

let pantallaPintada = null;
let aterrizando = false; // la tarjeta soltada está volando a su sitio

function pintar() {
  if (arrastre || aterrizando) return; // no redibujar a mitad de un arrastre (se redibuja al soltar)
  if (listaAbierta && listaAbierta !== SIN_LISTA && !db.proyectos[listaAbierta]?.nombre) listaAbierta = null;
  if (listaAbierta && db.proyectos[listaAbierta]?.borrado) listaAbierta = null;
  if (carpetaAbierta && (!db.proyectos[carpetaAbierta] || db.proyectos[carpetaAbierta].borrado)) carpetaAbierta = null;
  if ($("dialogo-ver").open && tareaViendo && !pausaPasos) pintarPasos();
  $("pantalla-inicio").hidden = !!listaAbierta;
  $("pantalla-lista").hidden = !listaAbierta;
  // Si sigue siendo la misma pantalla, los cambios se animan; si es otra, se pinta sin más
  const clave = listaAbierta ? "l" + listaAbierta : "c" + carpetaAbierta;
  const misma = clave === pantallaPintada && !document.hidden;
  pantallaPintada = clave;
  if (listaAbierta) misma ? deslizarCambios($("tareas"), pintarLista) : pintarLista();
  else misma ? deslizarCambios($("rejilla"), pintarInicio) : pintarInicio();
}

function pendientesDe(l) {
  return tareasDeLista(l.id).filter((t) => !t.completada);
}

function tarjetaLista(l) {
  const pendientes = pendientesDe(l);
  const importantes = pendientes.filter((t) => t.prioridad === 1).length;
  const total = tareasDeLista(l.id).length;
  const hecho = total ? Math.round(((total - pendientes.length) / total) * 100) : 0;
  return h("button", {
    class: "tarjeta-lista",
    "data-id": l.id,
    style: `--c:${colorCss(l.color)};background:var(--c)`,
    onclick: () => abrirLista(l.id),
  },
    h("span", { class: "contador" }, String(pendientes.length)),
    h("span", {},
      h("div", { class: "nombre" + (l.nombre.length > 24 ? " largo" : "") }, l.nombre),
      importantes ? h("div", { class: "sub" }, `★ ${importantes} importante${importantes > 1 ? "s" : ""}`) : null,
      h("div", { class: "progreso" }, h("i", { style: `width:${hecho}%` })),
    ),
  );
}

const ICONO_CARPETA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="2"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="2"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2"/></svg>';

// Recuadro de una carpeta, con el aspecto elegido en Ajustes:
// normal (icono en la esquina), ancha (sus listas en mini recuadros),
// apilada (recuadros que asoman por arriba) o diagonal (asoman abajo a la derecha)
function tarjetaCarpeta(c) {
  const dentro = listasDeCarpeta(c.id);
  const pendientes = dentro.reduce((n, l) => n + pendientesDe(l).length, 0);
  const aspecto = ajustes.carpetas ?? "normal";
  const texto = `${dentro.length} lista${dentro.length === 1 ? "" : "s"}`;
  const comun = { "data-id": c.id, "data-carpeta": "", style: `--c:${colorCss(c.color)};background:var(--c)`, onclick: () => abrirCarpeta(c.id) };

  if (aspecto === "ancha") {
    return h("button", { ...comun, class: "tarjeta-lista tarjeta-carpeta carpeta-ancha" },
      h("div", { class: "nombre" + (c.nombre.length > 24 ? " largo" : "") }, c.nombre),
      dentro.length
        ? h("div", { class: "mini-listas" }, dentro.slice(0, 6).map((l) => h("span", {
            class: "mini-lista", style: `--m:${colorCss(l.color)}`,
            onclick: (e) => { e.stopPropagation(); carpetaAbierta = c.id; abrirLista(l.id); },
          }, h("b", {}, String(pendientesDe(l).length)), h("span", {}, l.nombre))))
        : h("div", { class: "sub" }, "Carpeta vacía"),
    );
  }
  return h("button", { ...comun, class: `tarjeta-lista tarjeta-carpeta carpeta-${aspecto}` },
    aspecto === "normal" ? h("span", { class: "icono-carpeta" }, svg(ICONO_CARPETA)) : null,
    h("span", { class: "contador" }, String(pendientes)),
    h("span", {},
      h("div", { class: "nombre" + (c.nombre.length > 24 ? " largo" : "") }, c.nombre),
      h("div", { class: "sub" }, texto),
    ),
  );
}

const AL_INICIO = "__inicio__";

function moverListaACarpeta(id, carpetaId) {
  const l = db.proyectos[id];
  if (!l || carpetaDe(l) === carpetaId) return pintar();
  const antes = carpetaDe(l);
  // Al final de su nuevo sitio
  guardar("proyectos", { ...l, carpeta_id: carpetaId, orden: Date.now() });
  vibrar();
  const destino = carpetaId ? `“${db.proyectos[carpetaId].nombre}”` : "el inicio";
  avisar(`“${l.nombre}” movida a ${destino}`, () => guardar("proyectos", { ...db.proyectos[id], carpeta_id: antes, orden: l.orden }));
}

function pintarInicio() {
  const carpeta = carpetaAbierta && db.proyectos[carpetaAbierta];
  $("titulo-inicio").textContent = carpeta ? carpeta.nombre : "Mis listas";
  $("titulo-inicio").style.color = carpeta ? colorCss(carpeta.color) : "";
  $("btn-volver-carpeta").hidden = $("btn-editar-carpeta").hidden = !carpeta;
  $("btn-ajustes").hidden = !!carpeta;
  $("pantalla-inicio").classList.toggle("en-carpeta", !!carpeta);

  const tarjetas = elementosDe(carpetaAbierta).map((p) => {
    const tarjeta = p.carpeta ? tarjetaCarpeta(p) : tarjetaLista(p);
    activarArrastre(tarjeta, {
      selector: ".tarjeta-lista[data-id]",
      alOrdenar: (ids) => reordenar("proyectos", ids),
      // Una lista se puede soltar encima de una carpeta para meterla dentro
      enCarpeta: !p.carpeta,
      // Dentro de una carpeta, abajo aparecen "Sacar al inicio" y las otras carpetas
      bandeja: !p.carpeta && carpeta ? () => ({
        titulo: "Suelta aquí para moverla",
        opciones: [
          { id: AL_INICIO, nombre: "↑ Sacar al inicio", color: "gris" },
          ...carpetas().filter((c) => c.id !== carpetaAbierta),
        ],
      }) : null,
      alMover: (destino) => moverListaACarpeta(p.id, destino === AL_INICIO ? null : destino),
    });
    return tarjeta;
  });

  const sueltas = tareasDeLista(SIN_LISTA).filter((t) => !t.completada).length;
  if (sueltas && !carpeta) {
    tarjetas.push(h("button", { class: "tarjeta-lista", style: "--c:var(--gris);background:var(--c)", onclick: () => abrirLista(SIN_LISTA) },
      h("span", { class: "contador" }, String(sueltas)),
      h("span", {}, h("div", { class: "nombre" }, "Sin lista")),
    ));
  }

  tarjetas.push(h("button", { class: "tarjeta-lista tarjeta-nueva", onclick: () => abrirFormLista(null) },
    h("span", { class: "mas" }, "+"),
    h("span", {}, "Nueva lista"),
  ));
  $("rejilla").replaceChildren(...tarjetas);
}

let completadasAbiertas = ajustes.completadasAbiertas;

function pintarLista() {
  const esSinLista = listaAbierta === SIN_LISTA;
  const lista = esSinLista ? { nombre: "Sin lista", color: "gris" } : db.proyectos[listaAbierta];
  const color = colorCss(lista.color);
  $("pantalla-lista").style.setProperty("--color-lista", color);
  $("titulo-lista").textContent = lista.nombre;
  $("titulo-lista").style.color = color;
  $("btn-editar-lista").hidden = esSinLista;
  $("btn-nueva-tarea").hidden = esSinLista;

  const tareas = tareasDeLista(listaAbierta);
  // Pendientes: primero las importantes, luego en el orden que hayas elegido
  const pendientes = tareas.filter((t) => !t.completada)
    .sort((a, b) => (a.prioridad === 1 ? 0 : 1) - (b.prioridad === 1 ? 0 : 1) || ordenDe(a) - ordenDe(b));
  const hechas = tareas.filter((t) => t.completada)
    .sort((a, b) => (b.completada_en ?? 0) - (a.completada_en ?? 0));

  const partes = [];
  if (!pendientes.length && !hechas.length) {
    partes.push(h("p", { class: "vacio" }, h("span", { class: "grande" }, "✓"), "Lista vacía.", h("br"), "Pulsa + para añadir una tarea."));
  } else if (!pendientes.length) {
    partes.push(h("p", { class: "vacio" }, h("span", { class: "grande" }, "🎉"), "¡Todo hecho!"));
  } else {
    partes.push(h("div", { class: "bloque" }, pendientes.map(filaTarea)));
  }

  if (hechas.length) {
    partes.push(h("section", { class: "seccion-completadas" },
      h("div", { class: "fila-completadas", "data-id": "__completadas__" },
        h("button", {
          class: "cabecera-completadas" + (completadasAbiertas ? " abierta" : ""),
          onclick: () => {
            completadasAbiertas = !completadasAbiertas;
            ajustes.completadasAbiertas = completadasAbiertas;
            localStorage.setItem(CLAVE_AJUSTES, JSON.stringify(ajustes));
            pintar();
          },
        }, h("span", { class: "flecha" }, "›"), `Completadas (${hechas.length})`),
        h("button", { class: "boton-vaciar", onclick: () => vaciarCompletadas(hechas) }, "Vaciar"),
      ),
      completadasAbiertas ? h("div", { class: "bloque" }, hechas.slice(0, 300).map(filaTarea)) : null,
    ));
  }
  $("tareas").replaceChildren(...partes);
}

// "2/4": pasos hechos de una tarea (solo si tiene pasos)
function contadorPasos(t) {
  const pasos = pasosDe(t.id);
  if (!pasos.length || t.completada) return null;
  const hechos = pasos.filter((p) => p.completada).length;
  return h("span", { class: "contador-pasos" + (hechos === pasos.length ? " todos" : "") }, `${hechos}/${pasos.length}`);
}

function filaTarea(t) {
  const fila = h("div", { class: "fila-tarea" + (t.completada ? " completada" : ""), "data-id": t.id, "data-grupo": t.prioridad === 1 ? "1" : "4" },
    h("div", { class: "detras" },
      h("span", { class: "izq" }, h("b", {}, t.completada ? "↺" : "✓")),
      h("span", { class: "der" }, h("b", {}, "✕")),
    ),
    h("div", { class: "tarea" },
      h("button", {
        class: "check" + (t.completada ? " hecha" : ""),
        "aria-label": t.completada ? "Marcar como pendiente" : "Completar",
        onclick: () => alternarCompletada(t.id),
      }, svg(ICONO_CHECK)),
      h("button", { class: "tarea-cuerpo", onclick: () => verTarea(t.id) },
        h("div", { class: "tarea-titulo" }, t.titulo, t.notas ? h("span", { class: "icono-notas" }, "☰") : null),
      ),
      contadorPasos(t),
      contadorArchivos(t),
      h("button", {
        class: "estrella" + (t.prioridad === 1 ? " activa" : ""),
        "aria-label": t.prioridad === 1 ? "Quitar importante" : "Marcar como importante",
        onclick: () => guardar("tareas", { ...db.tareas[t.id], prioridad: t.prioridad === 1 ? 4 : 1 }),
      }, t.prioridad === 1 ? "★" : "☆"),
    ),
  );
  activarDeslizar(fila, t.id);
  if (!t.completada) {
    activarArrastre(fila, {
      selector: ".fila-tarea[data-id]:not(.completada)",
      mismoGrupo: (otra) => otra.dataset.grupo === fila.dataset.grupo,
      bandeja: () => ({
        titulo: "Suelta en una lista para moverla",
        opciones: listas().filter((l) => l.id !== listaAbierta),
      }),
      alOrdenar: (ids) => reordenar("tareas", ids),
      alMover: (listaId) => moverTarea(t.id, listaId),
    });
  }
  return fila;
}

// ---------- Deslizar: derecha = completar, izquierda = borrar ----------
//
// El color solo ocupa el hueco que deja la tarea al moverse, así nunca
// se queda una franja verde o roja encima de la tarea.

const UMBRAL = 60;         // px que hay que deslizar para que cuente
const UMBRAL_RAPIDO = 30;  // con un gesto rápido basta con menos
const VELOCIDAD = 0.3;     // px por ms para considerarlo gesto rápido

// Evita que el "clic" que llega justo después de un gesto abra la tarea
function ignorarSiguienteClic(el) {
  const parar = (e) => { e.stopPropagation(); e.preventDefault(); };
  el.addEventListener("click", parar, { capture: true, once: true });
  setTimeout(() => el.removeEventListener("click", parar, { capture: true }), 350);
}

// En el iPhone se usan los eventos táctiles: así el gesto funciona empezando
// en cualquier punto de la tarea (también encima del texto o de los botones).
const TACTIL = "ontouchstart" in window;

function activarDeslizar(fila, id) {
  const tarea = fila.querySelector(".tarea");
  const [izq, der] = fila.querySelector(".detras").children;
  let inicioX = 0, inicioY = 0, dx = 0, activo = false, decidido = false;
  let ultimoX = 0, ultimoT = 0, velocidad = 0, cuadro = 0;

  const pintarDesplazamiento = () => {
    cuadro = 0;
    tarea.style.transform = `translate3d(${dx}px,0,0)`;
    izq.style.width = Math.max(0, dx) + "px";
    der.style.width = Math.max(0, -dx) + "px";
    const pasa = Math.abs(dx) >= UMBRAL;
    izq.classList.toggle("listo", pasa && dx > 0);
    der.classList.toggle("listo", pasa && dx < 0);
  };

  // Deja la fila como estaba
  const limpiar = () => {
    cancelAnimationFrame(cuadro); cuadro = 0;
    activo = false; decidido = false; dx = 0;
    tarea.classList.remove("arrastrando");
    fila.classList.remove("deslizando");
    tarea.style.transform = "";
    izq.style.width = der.style.width = "0px";
    izq.classList.remove("listo"); der.classList.remove("listo");
  };

  const empezar = (x, y, t) => {
    inicioX = ultimoX = x; inicioY = y; ultimoT = t;
    dx = 0; velocidad = 0; activo = true; decidido = false;
  };

  // Devuelve true si el gesto es nuestro (horizontal) y hay que bloquear el scroll
  const mover = (x, y, t) => {
    if (!activo) return false;
    if (arrastre) { limpiar(); return false; } // se está arrastrando para reordenar
    const mx = x - inicioX, my = y - inicioY;
    if (!decidido) {
      if (Math.abs(mx) < 6 && Math.abs(my) < 6) return false;
      if (Math.abs(my) > Math.abs(mx)) { activo = false; return false; } // está haciendo scroll
      decidido = true;
      tarea.classList.add("arrastrando");
      fila.classList.add("deslizando");
    }
    const dt = t - ultimoT;
    if (dt > 0) velocidad = (x - ultimoX) / dt;
    ultimoX = x; ultimoT = t;
    dx = mx;
    if (!cuadro) cuadro = requestAnimationFrame(pintarDesplazamiento);
    return true;
  };

  const soltar = () => {
    if (!activo) return;
    if (!decidido) { activo = false; return; }
    ignorarSiguienteClic(fila);
    const rapido = Math.abs(velocidad) > VELOCIDAD && Math.abs(dx) > UMBRAL_RAPIDO && Math.sign(velocidad) === Math.sign(dx);
    const final = dx;
    const salir = (lado, accion) => {
      cancelAnimationFrame(cuadro); cuadro = 0;
      activo = false;
      tarea.classList.remove("arrastrando");
      fila.classList.remove("deslizando");
      tarea.style.transform = `translate3d(${lado * 100}%,0,0)`;
      (lado > 0 ? izq : der).style.width = "100%";
      setTimeout(() => { limpiar(); accion(); }, 160);
    };
    if (final >= UMBRAL || (rapido && final > 0)) return salir(1, () => alternarCompletada(id, false));
    if (final <= -UMBRAL || (rapido && final < 0)) return salir(-1, () => borrarTarea(id));
    limpiar(); // no ha llegado: vuelve a su sitio
  };

  if (TACTIL) {
    fila.addEventListener("touchstart", (e) => {
      if (e.touches.length > 1) return limpiar();
      const p = e.touches[0];
      empezar(p.clientX, p.clientY, performance.now());
    }, { passive: true });
    fila.addEventListener("touchmove", (e) => {
      const p = e.touches[0];
      if (mover(p.clientX, p.clientY, performance.now()) && e.cancelable) e.preventDefault();
    }, { passive: false });
    fila.addEventListener("touchend", soltar);
    fila.addEventListener("touchcancel", limpiar);
  } else {
    // Ratón (ordenador)
    tarea.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      empezar(e.clientX, e.clientY, e.timeStamp);
    });
    tarea.addEventListener("pointermove", (e) => {
      const antes = decidido;
      mover(e.clientX, e.clientY, e.timeStamp);
      if (!antes && decidido) try { tarea.setPointerCapture(e.pointerId); } catch {}
    });
    tarea.addEventListener("pointerup", soltar);
    tarea.addEventListener("pointercancel", limpiar);
    tarea.addEventListener("lostpointercapture", () => { if (activo) soltar(); });
  }
}

// ---------- Acciones sobre tareas ----------

let temporizadorAviso = null;

function avisar(texto, deshacer, etiqueta = "Deshacer", duracion = 4000) {
  $("aviso-boton").textContent = etiqueta;
  $("aviso-texto").textContent = texto;
  $("aviso-boton").hidden = !deshacer;
  $("aviso-boton").onclick = () => { deshacer(); ocultarAviso(); };
  // Con una hoja abierta, el aviso va dentro de ella (abajo del todo) para que se vea y se pueda tocar
  const hoja = [...document.querySelectorAll("dialog.hoja[open]")].pop();
  $("aviso").classList.toggle("en-hoja", !!hoja);
  if ((hoja ?? document.body) !== $("aviso").parentElement) (hoja ?? document.body).append($("aviso"));
  $("aviso").hidden = false;
  clearTimeout(temporizadorAviso);
  temporizadorAviso = setTimeout(ocultarAviso, duracion);
}

function ocultarAviso() {
  $("aviso").hidden = true;
}

function vibrar() {
  navigator.vibrate?.(10);
}

function alternarCompletada(id, celebrar = true) {
  const t = { ...db.tareas[id] };
  // Pequeña animación antes de que la tarea baje a "Completadas"
  const fila = !t.completada && celebrar && document.querySelector(`.fila-tarea[data-id="${CSS.escape(id)}"]`);
  if (fila && !fila.classList.contains("celebrando")) {
    fila.classList.add("celebrando");
    vibrar();
    // Se guarda y se envía ya (los otros dispositivos lo ven al instante);
    // aquí la tarea baja a "Completadas" cuando termina la animación
    t.completada = true;
    t.completada_en = Date.now();
    guardar("tareas", t, { repintar: false });
    setTimeout(() => {
      pintar();
      avisar("Tarea completada", () => alternarCompletada(id));
    }, 260);
    return;
  }
  t.completada = !t.completada;
  t.completada_en = t.completada ? Date.now() : null;
  guardar("tareas", t);
  vibrar();
  if (t.completada) avisar("Tarea completada", () => alternarCompletada(id));
}

function borrarTarea(id) {
  const anterior = { ...db.tareas[id] };
  guardar("tareas", { ...anterior, borrado: true });
  vibrar();
  avisar("Tarea borrada", () => guardar("tareas", { ...anterior, borrado: false }));
}

function vaciarCompletadas(hechas) {
  const antes = hechas.map((t) => ({ ...t }));
  guardarVarios("tareas", hechas.map((t) => ({ ...t, borrado: true })));
  vibrar();
  avisar(`${antes.length} tarea${antes.length > 1 ? "s" : ""} borrada${antes.length > 1 ? "s" : ""}`,
    () => guardarVarios("tareas", antes.map((t) => ({ ...t, borrado: false }))));
}

function moverTarea(id, listaId) {
  const t = db.tareas[id];
  const destino = db.proyectos[listaId];
  if (!t || !destino || t.proyecto_id === listaId) return;
  const antes = t.proyecto_id;
  guardar("tareas", { ...t, proyecto_id: listaId, orden: Date.now() });
  avisar(`Movida a “${destino.nombre}”`, () => guardar("tareas", { ...db.tareas[id], proyecto_id: antes }));
}

// Orden de las tareas (las antiguas no tenían, usan la fecha de creación)
const ordenDe = (t) => t.orden || t.creada;

// Guarda el nuevo orden tras arrastrar
function reordenar(tipo, ids) {
  const cambiados = [];
  ids.forEach((id, i) => {
    const r = db[tipo][id];
    if (r && r.orden !== i + 1) cambiados.push({ ...r, orden: i + 1 });
  });
  if (cambiados.length) guardarVarios(tipo, cambiados);
  else pintar();
}

// ---------- Arrastrar: mantener pulsado y mover ----------
//
// Sirve para ordenar listas y tareas. Al arrastrar una tarea aparecen abajo
// las demás listas: si la sueltas encima de una, se mueve a esa lista.

const ESPERA_ARRASTRE = 400; // ms manteniendo pulsado
let arrastre = null;

// Mientras se arrastra, que la pantalla no haga scroll
document.addEventListener("touchmove", (e) => { if (arrastre) e.preventDefault(); }, { passive: false });

function activarArrastre(el, op) {
  let temporizador = null, x0 = 0, y0 = 0;
  const cancelarEspera = () => clearTimeout(temporizador);

  el.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target.closest(".check, .estrella")) return;
    x0 = e.clientX; y0 = e.clientY;
    const pointerId = e.pointerId;
    cancelarEspera();
    temporizador = setTimeout(() => empezarArrastre(el, op, pointerId, x0, y0), ESPERA_ARRASTRE);
  });
  el.addEventListener("pointermove", (e) => {
    if (Math.abs(e.clientX - x0) > 8 || Math.abs(e.clientY - y0) > 8) cancelarEspera();
  });
  el.addEventListener("pointerup", cancelarEspera);
  el.addEventListener("pointercancel", cancelarEspera);
  el.addEventListener("contextmenu", (e) => e.preventDefault());
}

function empezarArrastre(el, op, pointerId, x, y) {
  // Si la pantalla se ha redibujado mientras se mantenía pulsado, usar el elemento nuevo
  if (!el.isConnected) el = document.querySelector(`${op.selector}[data-id="${CSS.escape(el.dataset.id)}"]`);
  if (!el || document.querySelector("dialog[open]")) return;
  const r = el.getBoundingClientRect();
  const fantasma = el.cloneNode(true);
  fantasma.classList.add("fantasma");
  fantasma.removeAttribute("data-id");
  Object.assign(fantasma.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
  document.body.append(fantasma);
  el.classList.add("hueco");
  document.documentElement.classList.add("moviendo");
  arrastre = { el, op, fantasma, x0: r.left, y0: r.top, dx: x - r.left, dy: y - r.top, destino: null, evento: null, cuadro: 0 };
  // Se escucha en toda la ventana: al cambiar de sitio el elemento, el navegador lo "suelta"
  addEventListener("pointermove", moverArrastre);
  addEventListener("pointerup", soltarArrastre);
  addEventListener("pointercancel", cancelarArrastre);
  ocultarAviso();
  if (op.bandeja) mostrarBandeja(op.bandeja());
  vibrar();
}

// El dedo puede mandar muchos movimientos por fotograma: solo se procesa el último
function moverArrastre(e) {
  const a = arrastre;
  if (!a) return;
  a.evento = { clientX: e.clientX, clientY: e.clientY };
  if (!a.cuadro) a.cuadro = requestAnimationFrame(() => { a.cuadro = 0; if (arrastre === a) procesarArrastre(a, a.evento); });
}

function procesarArrastre(a, e) {
  a.fantasma.style.translate = `${e.clientX - a.dx - a.x0}px ${e.clientY - a.dy - a.y0}px`;

  // Si llega al borde, la pantalla avanza sola
  if (e.clientY < 90) window.scrollBy(0, -10);
  else if (e.clientY > innerHeight - 90 && $("bandeja").hidden) window.scrollBy(0, 10);

  const debajo = document.elementFromPoint(e.clientX, e.clientY);
  // ¿Encima de una opción de la bandeja, o (si es una lista) en el centro de una carpeta?
  let objetivo = debajo?.closest(".chip-lista");
  if (!objetivo && a.op.enCarpeta) {
    const carpeta = debajo?.closest(".tarjeta-carpeta");
    if (carpeta && carpeta !== a.el) {
      // Solo la parte central: por los bordes sigue sirviendo para ordenar
      const r = carpeta.getBoundingClientRect();
      const mx = r.width * 0.18, my = r.height * 0.18;
      if (e.clientX > r.left + mx && e.clientX < r.right - mx && e.clientY > r.top + my && e.clientY < r.bottom - my) objetivo = carpeta;
    }
  }
  document.querySelectorAll(".chip-lista.encima, .tarjeta-carpeta.encima").forEach((c) => c !== objetivo && c.classList.remove("encima"));
  a.fantasma.classList.toggle("entrando", !!objetivo?.classList.contains("tarjeta-carpeta"));
  // Sobre la bandeja de abajo, el recuadro se hace pequeño y sube para no tapar las opciones
  const bandeja = $("bandeja");
  a.fantasma.classList.toggle("sobre-bandeja", !bandeja.hidden && e.clientY > bandeja.getBoundingClientRect().top - 40);
  a.destino = objetivo?.dataset.id ?? null;
  if (objetivo) { objetivo.classList.add("encima"); return; }

  // ¿Encima de otro elemento? Se cambia de sitio (si no se está apartando ya)
  const otro = debajo?.closest(a.op.selector);
  if (!otro || otro === a.el || otro.parentElement !== a.el.parentElement) return;
  if (otro.getAnimations().some((x) => x.playState === "running")) return;
  if (a.op.mismoGrupo && !a.op.mismoGrupo(otro)) return;
  // Al llevar una lista hacia una carpeta se pasa por su borde: solo se cambian
  // de sitio si te quedas un momento ahí (si no, la carpeta se movería y no podrías soltarla dentro)
  if (a.op.enCarpeta && otro.classList.contains("tarjeta-carpeta")) {
    if (a.bordeDe !== otro) { a.bordeDe = otro; a.bordeDesde = performance.now(); return; }
    if (performance.now() - a.bordeDesde < 450) return;
  }
  a.bordeDe = null;
  // Los demás se apartan deslizándose
  deslizarCambios(a.el.parentElement, () => {
    const hermanos = [...a.el.parentElement.children];
    if (hermanos.indexOf(a.el) < hermanos.indexOf(otro)) otro.after(a.el);
    else otro.before(a.el);
  }, 200);
}

function cancelarArrastre() { soltarArrastre(null); }

function soltarArrastre(e) {
  const a = arrastre;
  if (!a) return;
  arrastre = null;
  removeEventListener("pointermove", moverArrastre);
  removeEventListener("pointerup", soltarArrastre);
  removeEventListener("pointercancel", cancelarArrastre);
  cancelAnimationFrame(a.cuadro);
  // Que el "clic" al soltar no abra la lista o la tarea
  const parar = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
  window.addEventListener("click", parar, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", parar, { capture: true }), 400);

  const destino = e && a.destino && a.op.alMover
    ? document.querySelector(`.chip-lista.encima, .tarjeta-carpeta.encima`)
    : null;
  aterrizando = true;
  aterrizar(a, destino, () => {
    aterrizando = false;
    a.fantasma.remove();
    a.el.classList.remove("hueco");
    document.documentElement.classList.remove("moviendo");
    document.querySelectorAll(".encima").forEach((c) => c.classList.remove("encima"));
    $("bandeja").hidden = true;
    if (!e) return pintar(); // cancelado
    if (destino) return a.op.alMover(a.destino);
    const ids = [...a.el.parentElement.querySelectorAll(a.op.selector)].map((x) => x.dataset.id);
    a.op.alOrdenar(ids);
  });
}

// Vuelo final del recuadro: a su hueco, o encogiéndose dentro de la carpeta / lista de destino
function aterrizar(a, destino, alTerminar) {
  const g = a.fantasma;
  const ancho = g.offsetWidth, alto = g.offsetHeight;
  g.classList.remove("entrando", "sobre-bandeja");
  g.style.transition = "translate .22s cubic-bezier(.2,.8,.2,1), transform .22s cubic-bezier(.2,.8,.2,1), opacity .22s, box-shadow .22s";
  if (destino) {
    const r = destino.getBoundingClientRect();
    g.style.translate = `${r.left + r.width / 2 - (a.x0 + ancho / 2)}px ${r.top + r.height / 2 - (a.y0 + alto / 2)}px`;
    g.style.transform = "scale(.15)";
    g.style.opacity = "0";
    destino.animate([{ transform: "scale(1)" }, { transform: "scale(1.08)" }, { transform: "scale(1)" }], { duration: 320, delay: 120, easing: SUAVE });
  } else {
    const r = a.el.isConnected ? a.el.getBoundingClientRect() : { left: a.x0, top: a.y0 };
    g.style.translate = `${r.left - a.x0}px ${r.top - a.y0}px`;
    g.style.transform = "scale(1)";
    g.style.boxShadow = "none";
  }
  setTimeout(alTerminar, 230);
}

function mostrarBandeja({ titulo, opciones }) {
  if (!opciones.length) return;
  $("bandeja-titulo").textContent = titulo;
  $("bandeja-listas").replaceChildren(...opciones.map((l) =>
    h("div", { class: "chip-lista", "data-id": l.id, style: `--c:${colorCss(l.color)}` }, l.nombre)));
  $("bandeja").hidden = false;
}

// ---------- Hojas ----------

function prepararHoja(dialogo) {
  dialogo.addEventListener("click", (e) => { if (e.target === dialogo) dialogo.close(); });
  dialogo.querySelectorAll("[data-cerrar]").forEach((b) => b.addEventListener("click", () => dialogo.close()));
}
document.querySelectorAll("dialog").forEach(prepararHoja);

// Ver tarea
let tareaViendo = null;

function verTarea(id) {
  const t = db.tareas[id];
  tareaViendo = id;
  $("ver-titulo").textContent = (t.prioridad === 1 ? "★ " : "") + t.titulo;
  $("ver-notas").textContent = t.notas ?? "";
  const creada = new Date(t.creada).toLocaleDateString("es-ES", { day: "numeric", month: "long", year: "numeric" });
  $("ver-info").textContent = `Creada el ${creada}` +
    (t.completada && t.completada_en ? ` · hecha el ${new Date(t.completada_en).toLocaleDateString("es-ES", { day: "numeric", month: "long" })}` : "");
  $("input-paso").value = "";
  const lista = db.proyectos[t.proyecto_id];
  $("dialogo-ver").style.setProperty("--color-lista", colorCss(lista?.color ?? "azul"));
  pintarPasos();
  pintarArchivos();
  $("dialogo-ver").showModal();
  $("dialogo-ver").querySelector(".hoja-contenido").scrollTop = 0;
}

// ---------- Pasos (subtareas) dentro de una tarea ----------
//
// Los pasos son tareas con padre_id = la tarea. Los hechos bajan al final
// con una animación suave y, al hacer el último, la tarea se completa sola.

let pausaPasos = false; // mientras se anima un paso, que nada más lo redibuje

function pintarPasos(animar = false) {
  const contenedor = $("ver-pasos");
  const pasos = pasosDe(tareaViendo);
  const hechos = pasos.filter((p) => p.completada).length;
  $("ver-pasos-info").textContent = pasos.length
    ? `Pasos · ${hechos} de ${pasos.length} hechos`
    : "Pasos";

  // Animación FLIP: se anota dónde estaba cada paso, se redibuja y se anima desde ahí
  const antes = new Map([...contenedor.children].map((el) => [el.dataset.id, el.getBoundingClientRect().top]));
  contenedor.replaceChildren(...pasos.map(filaPaso));
  if (!animar) return;
  for (const el of contenedor.children) {
    const desde = antes.get(el.dataset.id);
    if (desde === undefined) continue;
    const dy = desde - el.getBoundingClientRect().top;
    if (!dy) continue;
    el.animate([{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
      { duration: 260, easing: "cubic-bezier(.2,.8,.2,1)" });
  }
}

function filaPaso(p) {
  return h("div", { class: "paso" + (p.completada ? " hecho" : ""), "data-id": p.id },
    h("button", {
      type: "button", class: "check-paso" + (p.completada ? " hecha" : ""),
      "aria-label": p.completada ? "Marcar como pendiente" : "Hacer paso",
      onclick: () => alternarPaso(p.id),
    }, svg(ICONO_CHECK)),
    h("span", { class: "paso-texto", onclick: () => alternarPaso(p.id) }, p.titulo),
    h("button", { type: "button", class: "borrar-paso", "aria-label": "Borrar paso", onclick: () => borrarPaso(p.id) }, "✕"),
  );
}

function alternarPaso(id) {
  const p = { ...db.tareas[id], completada: !db.tareas[id].completada };
  p.completada_en = p.completada ? Date.now() : null;
  vibrar();
  // Primero se marca la casilla al instante; luego el paso baja con animación
  const fila = $("ver-pasos").querySelector(`[data-id="${CSS.escape(id)}"]`);
  fila?.classList.toggle("hecho", p.completada);
  fila?.querySelector(".check-paso").classList.toggle("hecha", p.completada);
  pausaPasos = true;
  guardar("tareas", p);
  setTimeout(() => { pausaPasos = false; pintarPasos(true); }, 140);

  // ¿Era el último? La tarea se completa sola. ¿Se desmarca uno? Vuelve a pendiente.
  const padre = db.tareas[p.padre_id];
  const pasos = pasosDe(p.padre_id);
  const todos = pasos.length && pasos.every((x) => x.completada);
  if (padre && todos && !padre.completada) {
    setTimeout(() => {
      guardar("tareas", { ...db.tareas[padre.id], completada: true, completada_en: Date.now() });
      avisar("¡Todos los pasos hechos! Tarea completada", () => alternarCompletada(padre.id, false));
    }, 300);
  } else if (padre && !todos && padre.completada) {
    guardar("tareas", { ...padre, completada: false, completada_en: null });
  }
}

function borrarPaso(id) {
  const anterior = { ...db.tareas[id] };
  guardar("tareas", { ...anterior, borrado: true });
  pintarPasos(true);
  avisar("Paso borrado", () => { guardar("tareas", { ...anterior, borrado: false }); pintarPasos(true); });
}

$("form-paso").addEventListener("submit", (e) => {
  e.preventDefault();
  const titulo = $("input-paso").value.trim();
  if (!titulo || !tareaViendo) return;
  const padre = db.tareas[tareaViendo];
  guardar("tareas", {
    id: nuevoId(), titulo, notas: null, proyecto_id: padre.proyecto_id, etiquetas: [], fecha: null,
    completada: false, completada_en: null, creada: Date.now(), orden: Date.now(), borrado: false,
    prioridad: 4, recordatorio: null, recurrencia: null, padre_id: padre.id,
  });
  // Si la tarea estaba hecha y se añade un paso nuevo, vuelve a pendiente
  if (padre.completada) guardar("tareas", { ...db.tareas[padre.id], completada: false, completada_en: null });
  $("input-paso").value = "";
  pintarPasos(true);
  $("input-paso").focus(); // para escribir el siguiente paso seguido
});

$("btn-editar-tarea").addEventListener("click", () => {
  $("dialogo-ver").close();
  abrirFormTarea(tareaViendo);
});

$("btn-borrar-tarea").addEventListener("click", () => {
  $("dialogo-ver").close();
  borrarTarea(tareaViendo);
});

// Nueva / editar tarea
let tareaEditando = null;

function abrirFormTarea(id) {
  tareaEditando = id;
  const t = id ? db.tareas[id] : null;
  const form = $("form-tarea");
  $("titulo-form-tarea").textContent = t ? "Editar tarea" : "Nueva tarea";
  form.titulo.value = t?.titulo ?? "";
  form.notas.value = t?.notas ?? "";
  form.importante.checked = t?.prioridad === 1;
  $("dialogo-tarea").showModal();
  form.titulo.focus();
}

$("btn-nueva-tarea").addEventListener("click", () => abrirFormTarea(null));

$("form-tarea").addEventListener("submit", (e) => {
  const form = e.target;
  const titulo = form.titulo.value.trim();
  if (!titulo) return e.preventDefault();
  const cambios = {
    titulo,
    notas: form.notas.value.trim() || null,
    prioridad: form.importante.checked ? 1 : 4,
  };
  if (tareaEditando) {
    guardar("tareas", { ...db.tareas[tareaEditando], ...cambios });
  } else {
    guardar("tareas", {
      id: nuevoId(), ...cambios, proyecto_id: listaAbierta, etiquetas: [], fecha: null,
      completada: false, completada_en: null, creada: Date.now(), orden: Date.now(), borrado: false,
      recordatorio: null, recurrencia: null, padre_id: null,
    });
  }
});

// Nueva / editar lista
let listaEditando = null;
let colorElegido = "azul";

function pintarColores(contenedor, elegido, alElegir) {
  contenedor.replaceChildren(
    ...COLORES.map((c) => h("button", {
      type: "button", "aria-label": c,
      class: "color" + (c === elegido ? " elegido" : ""),
      style: `background:${colorCss(c)}`,
      onclick: () => alElegir(c),
    }))
  );
}

function pintarColoresLista() {
  pintarColores($("colores"), colorElegido, (c) => { colorElegido = c; pintarColoresLista(); });
}

let tipoElegido = "lista";

function pintarTipo() {
  segmentos($("segmentos-tipo"), [["lista", "Lista"], ["carpeta", "Carpeta"]], tipoElegido, (v) => {
    tipoElegido = v;
    pintarFormLista();
  }, false);
}

// Ajusta textos y opciones del formulario según sea lista o carpeta
function pintarFormLista() {
  const l = listaEditando ? db.proyectos[listaEditando] : null;
  const esCarpeta = tipoElegido === "carpeta";
  const nombre = esCarpeta ? "carpeta" : "lista";
  $("titulo-form-lista").textContent = (l ? "Editar " : "Nueva ") + nombre;
  $("form-lista").nombre.placeholder = esCarpeta ? "Nombre de la carpeta" : "Nombre de la lista";
  $("btn-borrar-lista").textContent = "Borrar " + nombre;
  // El tipo solo se elige al crear, y en el inicio (no hay carpetas dentro de carpetas)
  $("grupo-tipo").hidden = !!l || !!carpetaAbierta;
  // Una lista puede ir dentro de una carpeta
  const opciones = carpetas();
  $("grupo-carpeta").hidden = esCarpeta || !opciones.length;
  $("grupo-palabras").hidden = esCarpeta;
  $("select-carpeta").replaceChildren(
    h("option", { value: "" }, "Ninguna (en el inicio)"),
    ...opciones.map((c) => h("option", { value: c.id }, c.nombre)),
  );
  $("select-carpeta").value = l ? (carpetaDe(l) ?? "") : (carpetaAbierta ?? "");
  pintarTipo();
}

function abrirFormLista(id) {
  listaEditando = id;
  const l = id ? db.proyectos[id] : null;
  tipoElegido = l?.carpeta ? "carpeta" : "lista";
  $("form-lista").nombre.value = l?.nombre ?? "";
  $("form-lista").palabras.value = l?.palabras ?? "";
  colorElegido = l?.color ?? ajustes.colorDefecto;
  pintarColoresLista();
  pintarFormLista();
  $("btn-borrar-lista").hidden = !l;
  $("dialogo-lista").showModal();
}

$("btn-editar-lista").addEventListener("click", () => abrirFormLista(listaAbierta));

$("form-lista").addEventListener("submit", (e) => {
  const nombre = e.target.nombre.value.trim();
  if (!nombre) return e.preventDefault();
  const esCarpeta = tipoElegido === "carpeta";
  const carpeta_id = esCarpeta ? null : ($("select-carpeta").value || null);
  const palabras = esCarpeta ? null : (e.target.palabras.value.replace(/\s+/g, " ").trim() || null);
  if (listaEditando) {
    guardar("proyectos", { ...db.proyectos[listaEditando], nombre, color: colorElegido, carpeta_id, palabras });
  } else {
    const nueva = { id: nuevoId(), nombre, color: colorElegido, orden: Date.now(), borrado: false, carpeta: esCarpeta, carpeta_id, palabras };
    guardar("proyectos", nueva);
    if (esCarpeta) abrirCarpeta(nueva.id);
    else { carpetaAbierta = carpeta_id; abrirLista(nueva.id); }
  }
});

$("btn-borrar-lista").addEventListener("click", () => {
  const l = db.proyectos[listaEditando];
  if (l.carpeta) {
    // Al borrar una carpeta, sus listas no se pierden: vuelven al inicio
    const dentro = listasDeCarpeta(l.id);
    const texto = dentro.length
      ? `¿Borrar la carpeta “${l.nombre}”? Sus ${dentro.length} lista(s) pasarán al inicio, no se borran.`
      : `¿Borrar la carpeta “${l.nombre}”?`;
    if (!confirm(texto)) return;
    if (dentro.length) guardarVarios("proyectos", dentro.map((x) => ({ ...x, carpeta_id: null })));
    guardar("proyectos", { ...l, borrado: true });
    $("dialogo-lista").close();
    abrirCarpeta(null);
    return;
  }
  const tareas = vivos("tareas").filter((t) => t.proyecto_id === listaEditando);
  const principales = tareas.filter((t) => !t.padre_id).length;
  const texto = principales
    ? `¿Borrar la lista “${l.nombre}” y sus ${principales} tarea(s)?`
    : `¿Borrar la lista “${l.nombre}”?`;
  if (!confirm(texto)) return;
  if (tareas.length) guardarVarios("tareas", tareas.map((t) => ({ ...t, borrado: true })));
  guardar("proyectos", { ...l, borrado: true });
  $("dialogo-lista").close();
  abrirLista(null);
});

// Ajustes: cada tema es un aspecto completo (fondo + estilo). Un toque y listo.
const L = (fondo) => [FONDOS[fondo].nombre, { estilo: "cristal", variante: "liquido", fondo }];
const GRUPOS_TEMAS = [
  ["Colores claros", ["glaciar", "perla", "cielo", "menta", "lavanda", "melocoton", "arena", "rosa"].map(L)],
  ["Colores oscuros", ["carbon", "negro", "pizarra", "medianoche", "oceano", "bosque", "ciruela", "vino"].map(L)],
  ["Otros estilos", [
    ["Clásico", { estilo: "clasico", fondo: "ninguno", tema: "claro", muestra: "#f2f2f7" }],
    ["Clásico oscuro", { estilo: "clasico", fondo: "ninguno", tema: "oscuro", muestra: "#000000" }],
    ["Bento", { estilo: "bento", fondo: "ninguno", tema: "claro", muestra: "#f2f2f7" }],
    ["Papel", { estilo: "papel", fondo: "ninguno", tema: "claro", muestra: "#f5efe3" }],
    ["Monocromo", { estilo: "monocromo", fondo: "ninguno", tema: "claro", muestra: "#ffffff" }],
  ]],
];

function elegirTema(nombre, t) {
  Object.assign(ajustes, {
    temaElegido: nombre,
    estilo: t.estilo,
    variante: t.variante ?? "liquido",
    fondo: t.fondo,
    tema: t.tema ?? FONDOS[t.fondo]?.fijo ?? "claro",
    muestra: t.muestra ?? null,
    usarFoto: false, // al elegir un color, se deja de usar la foto
  });
  guardarAjustes(); pintarAjustes();
}

function segmentos(contenedor, opciones, actual, alElegir, esAjuste = true) {
  contenedor.replaceChildren(
    ...opciones.map(([valor, texto]) => h("button", {
      type: "button", class: actual === valor ? "elegido" : "",
      onclick: () => { alElegir(valor); if (esAjuste) { guardarAjustes(); pintarAjustes(); } },
    }, texto))
  );
}

function pintarAjustes() {
  $("nota-copia").textContent = textoUltimaCopia();
  $("temas").replaceChildren(
    ...GRUPOS_TEMAS.map(([titulo, temas]) => h("div", {},
      h("p", { class: "etiqueta-grupo" }, titulo),
      h("div", { class: "grupo" }, h("div", { class: "fondos" },
        temas.map(([nombre, t]) => {
          const f = FONDOS[t.fondo];
          const oscuro = (t.tema ?? f?.fijo) === "oscuro";
          return h("button", {
            type: "button",
            class: "muestra-fondo muestra-tema" + (ajustes.temaElegido === nombre && !conFoto() ? " elegido" : ""),
            style: `background:${t.muestra ?? f.v}`,
            "data-oscuro": oscuro,
            onclick: () => elegirTema(nombre, t),
          }, h("span", { class: "mini-tarjeta" }), h("span", { class: "mini-tarjeta" }), nombre);
        })
      )),
    ))
  );

  segmentos($("segmentos-recuadros"), [["cristal", "Del tema"], ["color", "De color"]],
    ajustes.recuadros ?? "cristal", (v) => (ajustes.recuadros = v));
  segmentos($("segmentos-carpetas"), [["normal", "Normal"], ["ancha", "Ancha"], ["apilada", "Apilada"], ["diagonal", "Diagonal"]],
    ajustes.carpetas ?? "normal", (v) => (ajustes.carpetas = v));
  segmentos($("segmentos-texto"), [["normal", "Normal"], ["grande", "Grande"], ["enorme", "Muy grande"]],
    ajustes.texto ?? "normal", (v) => (ajustes.texto = v));

  $("texto-foto").textContent = conFoto() ? "Cambiar mi foto…" : ajustes.foto ? "Usar otra foto…" : "Usar mi foto…";
  $("btn-usar-foto").hidden = !ajustes.foto || conFoto();
  $("btn-quitar-foto").hidden = !conFoto();
}

$("btn-usar-foto").addEventListener("click", () => {
  ajustes.usarFoto = true;
  guardarAjustesLocales(); pintarAjustes();
});

$("btn-quitar-foto").addEventListener("click", () => {
  ajustes.usarFoto = false;
  guardarAjustesLocales(); pintarAjustes();
});

$("btn-ajustes").addEventListener("click", () => {
  pintarAjustes();
  pintarAviso();
  mostrarEstadoSync();
  $("dialogo-ajustes").showModal();
});

// Foto de fondo: se reduce para que ocupe poco y se guarda solo en este dispositivo
$("input-foto").addEventListener("change", async (e) => {
  const archivo = e.target.files[0];
  e.target.value = "";
  if (!archivo) return;
  try {
    const imagen = await createImageBitmap(archivo);
    const escala = Math.min(1, 1400 / Math.max(imagen.width, imagen.height));
    const lienzo = document.createElement("canvas");
    lienzo.width = Math.round(imagen.width * escala);
    lienzo.height = Math.round(imagen.height * escala);
    const ctx = lienzo.getContext("2d");
    ctx.drawImage(imagen, 0, 0, lienzo.width, lienzo.height);
    // Color medio de la parte de arriba, para la franja de la hora y la batería
    const franja = ctx.getImageData(0, 0, lienzo.width, Math.max(1, Math.round(lienzo.height * 0.05))).data;
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < franja.length; i += 4) { r += franja[i]; g += franja[i + 1]; b += franja[i + 2]; }
    const n = franja.length / 4;
    ajustes.fotoColor = `rgb(${Math.round(r / n)},${Math.round(g / n)},${Math.round(b / n)})`;
    ajustes.foto = lienzo.toDataURL("image/jpeg", 0.8);
    ajustes.usarFoto = true;
    guardarAjustesLocales();
    pintarAjustes();
  } catch {
    avisar("No se pudo abrir esa imagen");
  }
});

// ---------- Aviso diario (notificación) ----------
//
// Cada dispositivo decide si quiere el aviso y a qué hora. El servidor manda
// la notificación (ver app/push.py). En el iPhone solo funciona con la app
// añadida a la pantalla de inicio (iOS 16.4 o posterior).

const HORAS_AVISO = [];
for (let hh = 6; hh <= 23; hh++) for (const mm of ["00", "30"]) HORAS_AVISO.push(`${String(hh).padStart(2, "0")}:${mm}`);
ajustes.aviso ??= { activo: false, hora: "08:00" };

const avisosPosibles = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

async function suscripcionActual() {
  const registro = await navigator.serviceWorker.ready;
  return registro.pushManager.getSubscription();
}

async function api(ruta, datos) {
  const r = await fetch(ruta, {
    method: datos ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: datos ? JSON.stringify(datos) : undefined,
  });
  if (r.status === 401) { location.href = "/login.html"; throw new Error("login"); }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `Error ${r.status}`);
  return r.json();
}

async function activarAviso() {
  const permiso = await Notification.requestPermission();
  if (permiso !== "granted") throw new Error("Sin permiso para notificaciones. Actívalo en Ajustes del iPhone › Notificaciones › Tareas.");
  const registro = await navigator.serviceWorker.ready;
  let sus = await registro.pushManager.getSubscription();
  if (!sus) {
    const { clave } = await api("/api/push/clave");
    const bytes = Uint8Array.from(atob(clave.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    sus = await registro.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
  }
  await enviarSuscripcion(sus);
}

async function enviarSuscripcion(sus) {
  const json = sus.toJSON();
  await api("/api/push/suscribir", { endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth, hora: ajustes.aviso.hora });
}

async function desactivarAviso() {
  const sus = await suscripcionActual();
  if (sus) {
    await api("/api/push/baja", { endpoint: sus.endpoint }).catch(() => {});
    await sus.unsubscribe().catch(() => {});
  }
}

function notaAviso(texto) { $("nota-aviso").textContent = texto ?? ""; }

function pintarAviso() {
  const posible = avisosPosibles();
  $("aviso-activo").checked = posible && ajustes.aviso.activo;
  $("aviso-activo").disabled = !posible;
  $("fila-hora-aviso").hidden = $("btn-probar-aviso").hidden = !$("aviso-activo").checked;
  $("aviso-hora").replaceChildren(...HORAS_AVISO.map((hh) => h("option", { value: hh, selected: hh === ajustes.aviso.hora }, hh)));
  if (!posible) notaAviso("Para recibir avisos en el iPhone, abre la app desde el icono de la pantalla de inicio.");
  else if (ajustes.aviso.activo) notaAviso(`Cada día a las ${ajustes.aviso.hora} (puede llegar unos minutos tarde).`);
  else notaAviso("");
}

$("aviso-activo").addEventListener("change", async (e) => {
  const activar = e.target.checked;
  notaAviso(activar ? "Activando…" : "");
  try {
    if (activar) await activarAviso();
    else await desactivarAviso();
    ajustes.aviso.activo = activar;
  } catch (error) {
    ajustes.aviso.activo = false;
    pintarAviso();
    return notaAviso(error.message === "login" ? "" : `No se pudo activar: ${error.message}`);
  }
  localStorage.setItem(CLAVE_AJUSTES, JSON.stringify(ajustes));
  pintarAviso();
});

$("aviso-hora").addEventListener("change", async (e) => {
  ajustes.aviso.hora = e.target.value;
  localStorage.setItem(CLAVE_AJUSTES, JSON.stringify(ajustes));
  pintarAviso();
  try {
    const sus = await suscripcionActual();
    if (sus) await enviarSuscripcion(sus);
  } catch (error) { notaAviso(`No se pudo guardar la hora: ${error.message}`); }
});

$("btn-probar-aviso").addEventListener("click", async () => {
  notaAviso("Enviando…");
  try {
    const sus = await suscripcionActual();
    if (!sus) throw new Error("vuelve a activar el aviso");
    await api("/api/push/probar", { endpoint: sus.endpoint });
    notaAviso("Enviado. Te llegará en unos segundos.");
  } catch (error) { notaAviso(`No se pudo enviar: ${error.message}`); }
});

// Al tocar la notificación con la app ya abierta: ir al inicio
navigator.serviceWorker?.addEventListener("message", (e) => {
  if (e.data?.tipo === "ir-al-inicio") { document.querySelectorAll("dialog[open]").forEach((d) => d.close()); carpetaAbierta = null; abrirLista(null); }
});

// Si el sistema renueva la suscripción, avisar al servidor de la nueva
if (avisosPosibles() && ajustes.aviso.activo) {
  suscripcionActual().then((sus) => sus && enviarSuscripcion(sus)).catch(() => {});
}

// ---------- Teclado del iPhone ----------
//
// En el iPhone el teclado tapa la parte de abajo de la pantalla sin avisar
// a la página. Se mide el hueco que queda visible y la hoja se coloca encima.

function ajustarAlTeclado() {
  const vv = window.visualViewport;
  if (!vv) return;
  const teclado = Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop));
  const raiz = document.documentElement;
  raiz.style.setProperty("--teclado", teclado + "px");
  raiz.style.setProperty("--alto-visible", Math.round(vv.height) + "px");
  raiz.classList.toggle("con-teclado", teclado > 80);
  // Que lo que estás escribiendo quede a la vista
  const activo = document.activeElement;
  if (teclado > 80 && activo?.closest?.("dialog[open]")) {
    activo.scrollIntoView({ block: "nearest" });
  }
}
window.visualViewport?.addEventListener("resize", ajustarAlTeclado);
window.visualViewport?.addEventListener("scroll", ajustarAlTeclado);
document.addEventListener("focusin", () => setTimeout(ajustarAlTeclado, 300));
document.addEventListener("focusout", () => setTimeout(ajustarAlTeclado, 300));

// ---------- Atajos de teclado (ordenador) ----------

document.addEventListener("keydown", (e) => {
  const escribiendo = ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName);
  if (escribiendo || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]")) return;
  if ((e.key === "n" || e.key === "q") && listaAbierta && listaAbierta !== SIN_LISTA) {
    e.preventDefault();
    abrirFormTarea(null);
  } else if (e.key === "Escape" && listaAbierta) {
    abrirLista(null);
  }
});

// ---------- Archivos en las tareas (fotos, PDFs, notas de voz) ----------
//
// De momento se guardan solo en este dispositivo (IndexedDB), no se sincronizan.
// "info" guarda los datos pequeños (nombre, tipo, tamaño...) y "datos" el archivo en sí,
// así al arrancar solo se lee lo pequeño.

const archivosDeTarea = new Map(); // tarea_id -> [info, ...] (más nuevo primero)
const urlsArchivos = new Map();    // id -> URL para mostrar la miniatura o reproducir
let bdArchivos = null;

function abrirBdArchivos() {
  bdArchivos ??= new Promise((ok, mal) => {
    const r = indexedDB.open("tareas-archivos", 2);
    r.onupgradeneeded = (e) => {
      if (e.oldVersion < 1) {
        r.result.createObjectStore("info", { keyPath: "id" });
        r.result.createObjectStore("datos");
      }
      // Trozos de la grabación en curso: si se corta, no se pierde lo grabado
      if (e.oldVersion < 2) r.result.createObjectStore("grabando");
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => mal(r.error);
  });
  return bdArchivos;
}

// Ejecuta una operación en el almacén y espera a que termine
async function enBd(almacenes, modo, fn) {
  const bd = await abrirBdArchivos();
  return new Promise((ok, mal) => {
    const tx = bd.transaction(almacenes, modo);
    let resultado;
    const req = fn(...[].concat(almacenes).map((a) => tx.objectStore(a)));
    if (req) req.onsuccess = () => (resultado = req.result);
    tx.oncomplete = () => ok(resultado);
    tx.onerror = tx.onabort = () => mal(tx.error);
  });
}

function indexarArchivo(info) {
  const lista = archivosDeTarea.get(info.tarea_id) ?? [];
  lista.push(info);
  lista.sort((a, b) => b.creado - a.creado);
  archivosDeTarea.set(info.tarea_id, lista);
}

async function cargarArchivos() {
  try {
    const todos = await enBd("info", "readonly", (s) => s.getAll());
    archivosDeTarea.clear();
    (todos ?? []).forEach(indexarArchivo);
  } catch {
    // Sin IndexedDB (modo privado, etc.): la app sigue funcionando sin archivos
  }
}

async function leerDatosArchivo(id) {
  return enBd("datos", "readonly", (s) => s.get(id));
}

async function urlDeArchivo(info) {
  if (urlsArchivos.has(info.id)) return urlsArchivos.get(info.id);
  const datos = await leerDatosArchivo(info.id);
  const url = URL.createObjectURL(new Blob([datos], { type: info.tipo === "texto" ? "text/plain;charset=utf-8" : info.mime }));
  urlsArchivos.set(info.id, url);
  return url;
}

async function guardarArchivo(tareaId, { tipo, nombre, blob, mime, duracion = null }) {
  const info = {
    id: nuevoId(), tarea_id: tareaId, tipo, nombre, mime: mime || blob.type || "application/octet-stream",
    tamano: blob.size, creado: Date.now(), duracion,
  };
  const datos = await blob.arrayBuffer();
  await enBd(["info", "datos"], "readwrite", (si, sd) => { si.put(info); sd.put(datos, info.id); });
  indexarArchivo(info);
  navigator.storage?.persist?.().catch(() => {}); // que el iPhone no los borre para hacer sitio
  if (tipo === "voz") setTimeout(() => transcribirNota(info), 0); // se transcribe sola
  return info;
}

async function borrarArchivo(id) {
  const info = [...archivosDeTarea.values()].flat().find((a) => a.id === id);
  if (!info) return;
  const datos = await leerDatosArchivo(id);
  await enBd(["info", "datos"], "readwrite", (si, sd) => { si.delete(id); sd.delete(id); });
  const lista = archivosDeTarea.get(info.tarea_id).filter((a) => a.id !== id);
  archivosDeTarea.set(info.tarea_id, lista);
  vibrar();
  pintarArchivos();
  pintar();
  avisar("Archivo borrado", async () => {
    await enBd(["info", "datos"], "readwrite", (si, sd) => { si.put(info); sd.put(datos, id); });
    indexarArchivo(info);
    pintarArchivos(id);
    pintar();
  });
}

// ---------- Transcribir notas de voz ----------
// El audio va al servidor, que se lo pasa a Whisper (Groq) y devuelve el texto.
// El texto se guarda con la nota, así sale en la app y en el PDF para la IA.

const transcribiendo = new Set(); // ids que se están transcribiendo ahora
let transcripcionActiva = null;   // ¿el servidor tiene la clave? (null = sin preguntar)

async function actualizarInfoArchivo(info) {
  await enBd("info", "readwrite", (si) => { si.put(info); });
}

async function transcribirNota(info, { aviso = false } = {}) {
  if (info.tipo !== "voz" || transcribiendo.has(info.id) || info.transcripcion) return;
  if (!navigator.onLine) return aviso && avisar("Sin conexión. Se transcribirá cuando vuelva");
  // Se pregunta cada vez que haga falta: así, en cuanto se pone la clave en Render, funciona
  if (!transcripcionActiva) {
    transcripcionActiva = await api("/api/transcribir/estado").then((r) => r.activo).catch(() => null);
  }
  if (!transcripcionActiva) {
    pintarArchivos();
    return aviso && avisar(transcripcionActiva === false
      ? "El servidor no tiene la clave de Groq (GROQ_API_KEY en Render)"
      : "No se pudo hablar con el servidor. Prueba en un momento");
  }
  transcribiendo.add(info.id);
  delete info.transcripcion_error;
  pintarArchivos();
  try {
    // 1. Subir el audio (salvo que ya se subiera y el servidor siga con él)
    if (!info.trabajo) {
      const datos = await leerDatosArchivo(info.id);
      const t = db.tareas[info.tarea_id], lista = t && db.proyectos[t.proyecto_id];
      // Whisper usa esto como pista: asignatura, tema y palabras clave de la lista
      const contexto = t ? `Clase universitaria de ${lista?.nombre ?? "la asignatura"}: ${t.titulo}.` +
        (lista?.palabras ? ` Términos: ${lista.palabras}.` : "") : "";
      const r = await fetch(`/api/transcribir?idioma=es&contexto=${encodeURIComponent(contexto)}`, {
        method: "POST", headers: { "Content-Type": info.mime || "application/octet-stream" }, body: datos,
      });
      const res = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(res.detail || `Error ${r.status}`), { definitivo: [413, 422].includes(r.status) });
      info.trabajo = res.trabajo;
      await actualizarInfoArchivo(info).catch(() => {}); // si se cierra la app, al volver se recoge el texto
    }
    // 2. Preguntar hasta que el texto esté listo (una clase larga puede tardar minutos)
    const fin = Date.now() + 30 * 60e3;
    for (let espera = 2000; ; espera = Math.min(espera * 1.5, 10000)) {
      await new Promise((ok) => setTimeout(ok, espera));
      const r = await fetch(`/api/transcribir/${info.trabajo}`);
      if (r.status === 404) { // el servidor se reinició: hay que volver a subirlo
        delete info.trabajo;
        throw new Error("El servidor se reinició. Se volverá a intentar");
      }
      const res = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(res.detail || `Error ${r.status}`);
      if (res.estado === "listo") { info.transcripcion = res.texto || "(no se oye nada que transcribir)"; break; }
      if (res.estado === "error") {
        delete info.trabajo;
        throw Object.assign(new Error(res.error || "Error"), { definitivo: [413, 422].includes(res.codigo) });
      }
      if (Date.now() > fin) throw new Error("Está tardando demasiado. Se volverá a intentar");
    }
    delete info.trabajo;
  } catch (e) {
    // Si el audio no vale, se queda marcado; si fue la red o Groq, se reintenta más tarde
    if (e.definitivo) info.transcripcion_error = e.message;
    if (aviso || e.definitivo) avisar(`No se pudo transcribir: ${e.message}`);
  } finally {
    transcribiendo.delete(info.id);
  }
  await actualizarInfoArchivo(info).catch(() => {});
  pintarArchivos();
}

// Archivos de tareas borradas hace más de 7 días: se borran para liberar espacio.
// (Solo si la tarea consta como borrada; si no se encuentra la tarea, no se toca nada)
const DIAS_PAPELERA = 7;
async function limpiarArchivosBorrados() {
  const limite = Date.now() - DIAS_PAPELERA * 864e5;
  for (const [tareaId, lista] of [...archivosDeTarea]) {
    const t = db.tareas[tareaId];
    if (!t?.borrado || t.actualizado > limite) continue;
    try {
      await enBd(["info", "datos"], "readwrite", (si, sd) => { for (const a of lista) { si.delete(a.id); sd.delete(a.id); } });
      archivosDeTarea.delete(tareaId);
    } catch {}
  }
}

// Notas que se quedaron sin texto (sin conexión, servidor dormido...): se reintentan
async function transcribirPendientes() {
  const notas = [...archivosDeTarea.values()].flat()
    .filter((a) => a.tipo === "voz" && !a.transcripcion && !a.transcripcion_error && !db.tareas[a.tarea_id]?.borrado);
  for (const a of notas) await transcribirNota(a);
}

// ---------- Cómo se ven ----------

// Iconos dibujados (estilo cristal: círculo blanco translúcido con el dibujo en color)
const ICONOS = {
  camara: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.3l1.4-2h5.6l1.4 2h1.3A2.5 2.5 0 0 1 20 8.5v8a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z"/><circle cx="12" cy="12.5" r="3.4"/></svg>',
  fotos: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="M20.5 15.5l-4.8-4.8L7 19"/></svg>',
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3.5H7.5A2 2 0 0 0 5.5 5.5v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z"/><path d="M14 3.5V8h4.5"/><path d="M8.8 13h6.4M8.8 16.3h4.2"/></svg>',
  micro: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M6 11.5a6 6 0 0 0 12 0M12 17.5v3"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.8v12.4a1 1 0 0 0 1.5.86l10.2-6.2a1 1 0 0 0 0-1.72L9.5 4.94A1 1 0 0 0 8 5.8z"/></svg>',
  pausa: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>',
  chispa: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.8l1.7 5.1a3 3 0 0 0 1.9 1.9l5.1 1.7-5.1 1.7a3 3 0 0 0-1.9 1.9L12 20.2l-1.7-5.1a3 3 0 0 0-1.9-1.9L3.3 11.5l5.1-1.7a3 3 0 0 0 1.9-1.9z"/></svg>',
  compartir: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5v11M8 7.3l4-3.8 4 3.8"/><path d="M8.5 10.5H7a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-1.5"/></svg>',
  ver: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2.8 12s3.4-6.3 9.2-6.3S21.2 12 21.2 12s-3.4 6.3-9.2 6.3S2.8 12 2.8 12z"/><circle cx="12" cy="12" r="2.8"/></svg>',
};

function textoBotonIA() {
  $("btn-enviar-ia").replaceChildren(svg(ICONOS.chispa), "Enviar a la IA");
}
textoBotonIA();

const ICONO_CLIP = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9"/></svg>';

// "📎 3" en la fila de la tarea
function contadorArchivos(t) {
  const n = archivosDeTarea.get(t.id)?.length;
  if (!n) return null;
  return h("span", { class: "contador-archivos", "aria-label": `${n} archivo${n > 1 ? "s" : ""}` }, svg(ICONO_CLIP), String(n));
}

const tamanoLegible = (b) => b < 1e6 ? `${Math.max(1, Math.round(b / 1e3))} KB` : `${(b / 1e6).toFixed(1).replace(".", ",")} MB`;
const duracionLegible = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, "0")}`;

function fechaCorta(ms) {
  const d = new Date(ms), hoy = new Date();
  const hora = d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === hoy.toDateString()) return `hoy ${hora}`;
  return d.toLocaleDateString("es-ES", { day: "numeric", month: "short" }) + ` ${hora}`;
}

// Barras de la "onda" de una nota de voz (dibujo fijo, distinto para cada nota)
function onda(id) {
  let semilla = [...id].reduce((n, c) => n + c.charCodeAt(0), 0);
  return h("span", { class: "onda" }, Array.from({ length: 28 }, (_, i) => {
    semilla = (semilla * 9301 + 49297) % 233280;
    return h("i", { style: `height:${4 + Math.round((semilla / 233280) * 12 + Math.abs(Math.sin(i / 2.2)) * 4)}px` });
  }));
}

let audioSonando = null; // { id, audio }

function filaArchivo(a) {
  let icono;
  if (a.tipo === "foto") {
    const img = h("img", { class: "archivo-mini", alt: "" });
    urlDeArchivo(a).then((u) => (img.src = u)).catch(() => {});
    icono = img;
  } else if (a.tipo === "voz") {
    const sonando = audioSonando?.id === a.id && !audioSonando.audio.paused;
    icono = h("button", {
      type: "button", class: "archivo-icono naranja" + (sonando ? " sonando" : ""), "aria-label": sonando ? "Pausar" : "Escuchar",
      onclick: (e) => { e.stopPropagation(); alternarAudio(a); },
    }, svg(sonando ? ICONOS.pausa : ICONOS.play));
  } else {
    icono = h("span", { class: "archivo-icono " + (a.tipo === "pdf" ? "rojo" : a.tipo === "texto" ? "morado" : "azul") }, svg(ICONOS.doc));
  }
  const detalle = a.tipo === "voz"
    ? h("span", { class: "archivo-detalle" }, onda(a.id), a.duracion ? duracionLegible(a.duracion) : tamanoLegible(a.tamano))
    : h("small", {}, `${tamanoLegible(a.tamano)} · ${fechaCorta(a.creado)}`);
  return h("div", { class: "archivo" + (a.tipo === "voz" && (a.transcripcion || transcribiendo.has(a.id)) ? " con-texto" : ""), "data-id": a.id, onclick: () => abrirArchivo(a) },
    icono,
    h("div", { class: "archivo-texto" }, h("span", { class: "archivo-nombre" }, a.nombre), detalle, a.tipo === "voz" ? bloqueTranscripcion(a) : null),
    h("button", { type: "button", class: "borrar-paso", "aria-label": "Borrar archivo", onclick: (e) => { e.stopPropagation(); borrarArchivo(a.id); } }, "✕"),
  );
}

// Texto de la nota de voz: "Transcribiendo…", el texto (toca para verlo entero) o reintentar
function bloqueTranscripcion(a) {
  if (transcribiendo.has(a.id)) {
    return h("span", { class: "transcripcion cargando" }, h("i", { class: "punto-carga" }), "Transcribiendo…");
  }
  if (a.transcripcion) {
    return h("span", {
      class: "transcripcion" + (transcripcionesAbiertas.has(a.id) ? " abierta" : ""),
      onclick: (e) => {
        e.stopPropagation();
        transcripcionesAbiertas.has(a.id) ? transcripcionesAbiertas.delete(a.id) : transcripcionesAbiertas.add(a.id);
        e.currentTarget.classList.toggle("abierta");
      },
    }, h("span", {}, a.transcripcion));
  }
  return h("button", {
    type: "button", class: "transcripcion reintentar",
    onclick: (e) => { e.stopPropagation(); delete a.transcripcion_error; transcribirNota(a, { aviso: true }); },
  }, a.transcripcion_error ? "No se pudo transcribir · Reintentar" : "Sin transcribir · Transcribir ahora");
}
const transcripcionesAbiertas = new Set();

// Pinta la sección de archivos de la tarea abierta. Si se indica un id, ese entra con animación.
function pintarArchivos(nuevo = null) {
  if (!tareaViendo) return;
  const lista = archivosDeTarea.get(tareaViendo) ?? [];
  const info = $("ver-archivos-info");
  info.replaceChildren(...(lista.length ? ["Archivos · ", h("span", { class: "contador-salto" }, String(lista.length))] : ["Archivos"]));
  if (nuevo) info.querySelector(".contador-salto")?.animate(
    [{ transform: "none" }, { transform: "translateY(-3px) scale(1.2)" }, { transform: "none" }], { duration: 400, easing: "cubic-bezier(.34,1.4,.64,1)" });
  $("ver-archivos").replaceChildren(...lista.map((a) => {
    const fila = filaArchivo(a);
    if (a.id !== nuevo) return fila;
    // El archivo nuevo se abre hueco poco a poco y brilla un momento
    const caja = h("div", { class: "archivo-entra" }, fila);
    fila.classList.add("brillo");
    requestAnimationFrame(() => requestAnimationFrame(() => caja.classList.add("visible")));
    return caja;
  }));
  $("ver-archivos").hidden = !lista.length;
  $("btn-enviar-ia").hidden = false;
}

// ---------- Abrir, escuchar ----------

function alternarAudio(a) {
  if (audioSonando?.id === a.id) {
    const au = audioSonando.audio;
    au.paused ? au.play() : au.pause();
    return pintarArchivos();
  }
  audioSonando?.audio.pause();
  const audio = new Audio();
  audioSonando = { id: a.id, audio };
  audio.onended = audio.onpause = audio.onplay = () => pintarArchivos();
  urlDeArchivo(a).then((u) => { audio.src = u; return audio.play(); })
    .catch(() => avisar("No se pudo reproducir la nota de voz"));
}

async function archivoComoFile(a) {
  const datos = await leerDatosArchivo(a.id);
  return new File([datos], a.nombre, { type: a.mime });
}

async function abrirArchivo(a) {
  if (a.tipo === "foto") {
    $("visor-img").src = await urlDeArchivo(a);
    $("visor").showModal();
    requestAnimationFrame(() => $("visor").classList.add("on"));
    return;
  }
  if (a.tipo === "voz") return alternarAudio(a);
  abrirAcciones(a.nombre, [
    { icono: ICONOS.ver, clase: "azul", texto: "Ver", accion: async () => window.open(await urlDeArchivo(a), "_blank") },
    { icono: ICONOS.compartir, clase: "verde", texto: "Compartir o guardar", accion: async () => compartirArchivo(await archivoComoFile(a)) },
  ]);
}

function cerrarVisor() {
  $("visor").classList.remove("on");
  setTimeout(() => $("visor").open && $("visor").close(), 250);
}
$("visor").addEventListener("click", cerrarVisor);

async function compartirArchivo(file) {
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: file.name }); } catch {}
    return;
  }
  // Ordenador sin "compartir": se descarga
  const a = h("a", { href: URL.createObjectURL(file), download: file.name });
  document.body.append(a); a.click(); a.remove();
}

// ---------- Hoja de opciones que sube desde abajo (como en el iPhone) ----------

function abrirAcciones(titulo, opciones) {
  $("acciones-titulo").textContent = titulo;
  $("acciones-opciones").replaceChildren(...opciones.map((o) => h("button", {
    type: "button", class: "accion",
    onclick: () => { cerrarAcciones(); o.accion(); }, // la acción va en el mismo toque (el iPhone lo exige para la cámara)
  }, h("span", { class: "accion-icono " + o.clase }, svg(o.icono)), o.texto)));
  if (!$("dialogo-acciones").open) $("dialogo-acciones").showModal();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    $("hoja-acciones").classList.add("on");
    $("velo-acciones").classList.add("on");
  }));
}

function cerrarAcciones() {
  $("hoja-acciones").classList.remove("on");
  $("velo-acciones").classList.remove("on");
  $("btn-anadir-archivo").classList.remove("abierto");
  setTimeout(() => { if (!$("hoja-acciones").classList.contains("on") && $("dialogo-acciones").open) $("dialogo-acciones").close(); }, 420);
}
$("velo-acciones").addEventListener("click", cerrarAcciones);
$("dialogo-acciones").addEventListener("cancel", (e) => { e.preventDefault(); cerrarAcciones(); });
$("acciones-cancelar").addEventListener("click", cerrarAcciones);

$("btn-anadir-archivo").addEventListener("click", () => {
  $("btn-anadir-archivo").classList.add("abierto");
  abrirAcciones("Añadir a la tarea", [
    { icono: ICONOS.camara, clase: "azul", texto: "Hacer foto", accion: () => $("input-camara").click() },
    { icono: ICONOS.fotos, clase: "morado", texto: "Elegir de Fotos", accion: () => $("input-fotos").click() },
    { icono: ICONOS.doc, clase: "rojo", texto: "PDF o archivo", accion: () => $("input-archivo").click() },
    { icono: ICONOS.micro, clase: "naranja", texto: "Grabar nota de voz", accion: empezarGrabacion },
  ]);
});

// ---------- Subir fotos y archivos ----------

function cargarImagen(blob) {
  return new Promise((ok, mal) => {
    const img = new Image();
    img.onload = () => ok(img);
    img.onerror = () => mal(new Error("imagen"));
    img.src = URL.createObjectURL(blob);
  });
}

// Las fotos del móvil se reducen (lado mayor 2000 px) para que ocupen poco y el PDF no pese
async function comprimirFoto(file, siempreJpeg = false) {
  try {
    const img = await cargarImagen(file);
    URL.revokeObjectURL(img.src);
    const k = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight));
    const lienzo = h("canvas");
    lienzo.width = Math.round(img.naturalWidth * k);
    lienzo.height = Math.round(img.naturalHeight * k);
    lienzo.getContext("2d").drawImage(img, 0, 0, lienzo.width, lienzo.height);
    const blob = await new Promise((ok) => lienzo.toBlob(ok, "image/jpeg", 0.82));
    if (siempreJpeg) return blob;
    return blob && blob.size < file.size ? blob : file;
  } catch {
    if (siempreJpeg) throw new Error("foto");
    return file;
  }
}

const esCodigo = (nombre) => /\.(py|ipynb|js|ts|java|c|h|cpp|hpp|cs|go|rs|rb|php|sql|sh|r|m|jl|kt|swift|sage|tex|html|css|json)$/i.test(nombre);

function tipoDe(file) {
  if (file.type.startsWith("image/")) return "foto";
  if (file.type.startsWith("audio/") || /\.(m4a|mp3|opus|ogg|wav|aac)$/i.test(file.name)) return "voz";
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return "pdf";
  if (file.type.startsWith("text/") || /\.(txt|md|csv|json)$/i.test(file.name) || esCodigo(file.name)) return "texto";
  return "otro";
}

function nombreFoto() {
  const d = new Date();
  return `Foto ${d.toLocaleDateString("es-ES", { day: "numeric", month: "short" })} ${d.toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })}`;
}

async function subirArchivos(files, deCamara = false) {
  const tarea = tareaViendo;
  if (!tarea || !files.length) return;
  let ultimo = null;
  for (const file of files) {
    try {
      const tipo = tipoDe(file);
      if (file.size > 200e6) { avisar(`“${file.name}” es demasiado grande (máx. 200 MB)`); continue; }
      const blob = tipo === "foto" ? await comprimirFoto(file, !/^image\/(jpeg|png)$/.test(file.type)).catch(() => file) : file;
      const nombre = tipo === "foto" && (deCamara || /^image\.\w+$/i.test(file.name)) ? nombreFoto()
        : file.name.replace(/\.(jpe?g|png|heic|webp)$/i, "");
      ultimo = await guardarArchivo(tarea, { tipo, nombre, blob, mime: blob.type || file.type });
      if (tareaViendo === tarea) pintarArchivos(ultimo.id);
    } catch {
      avisar("No se pudo guardar el archivo. ¿Queda espacio en el dispositivo?");
    }
  }
  if (ultimo) { vibrar(); pintar(); }
}

$("input-camara").addEventListener("change", (e) => { subirArchivos([...e.target.files], true); e.target.value = ""; });
$("input-fotos").addEventListener("change", (e) => { subirArchivos([...e.target.files]); e.target.value = ""; });
$("input-archivo").addEventListener("change", (e) => { subirArchivos([...e.target.files]); e.target.value = ""; });

// ---------- Grabar notas de voz ----------

let grabacion = null;
let bloqueoPantalla = null; // para que el iPad no se apague mientras graba

async function mantenerPantalla() {
  try { bloqueoPantalla = await navigator.wakeLock?.request("screen"); } catch {}
}
function soltarPantalla() {
  bloqueoPantalla?.release?.().catch(() => {});
  bloqueoPantalla = null;
}

// Cada 10 s se guarda en el dispositivo lo grabado hasta ahora
async function guardarTrozos(g) {
  const nuevos = g.trozos.slice(g.guardados);
  if (!nuevos.length) return;
  g.guardados = g.trozos.length;
  const n = g.lote++;
  const datos = await new Blob(nuevos).arrayBuffer();
  const registro = { gid: g.id, n, tarea: g.tarea, inicio: g.inicio, hasta: Date.now(), mime: g.mime, datos };
  await enBd("grabando", "readwrite", (st) => { st.put(registro, `${g.id}:${String(n).padStart(6, "0")}`); }).catch(() => {});
}

async function borrarTrozos(gid) {
  await enBd("grabando", "readwrite", (st) => { st.delete(IDBKeyRange.bound(`${gid}:`, `${gid}:~`)); }).catch(() => {});
}

const nombreNota = (inicio, extra = "") =>
  `Nota de voz ${new Date(inicio).toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" })}${extra}`;

// Al abrir la app: si una grabación se cortó (iOS cerró la app...), se recupera como nota
async function recuperarGrabaciones() {
  let registros;
  try { registros = await enBd("grabando", "readonly", (st) => st.getAll()); } catch { return; }
  const grupos = new Map();
  for (const r of registros ?? []) {
    if (grabacion?.id === r.gid) continue;
    if (!grupos.has(r.gid)) grupos.set(r.gid, []);
    grupos.get(r.gid).push(r);
  }
  for (const [gid, trozos] of grupos) {
    trozos.sort((a, b) => a.n - b.n);
    const p = trozos[0], ultimo = trozos[trozos.length - 1];
    const tarea = db.tareas[p.tarea] && !db.tareas[p.tarea].borrado ? p.tarea : null;
    if (tarea) {
      const blob = new Blob(trozos.map((t) => t.datos), { type: p.mime });
      try {
        await guardarArchivo(tarea, { tipo: "voz", blob, mime: p.mime, duracion: (ultimo.hasta - p.inicio) / 1000, nombre: nombreNota(p.inicio, " (recuperada)") });
        avisar("Se ha recuperado una grabación que se cortó");
      } catch { continue; }
    }
    await borrarTrozos(gid);
  }
  pintar();
}

async function empezarGrabacion() {
  if (grabacion) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    return avisar("Este dispositivo no permite grabar desde la app");
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    return avisar("Sin permiso para el micrófono. Actívalo en Ajustes del iPhone");
  }
  const tipo = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find((t) => MediaRecorder.isTypeSupported?.(t)) || "";
  const rec = new MediaRecorder(stream, tipo ? { mimeType: tipo } : undefined);
  const g = {
    id: nuevoId(), rec, stream, trozos: [], guardados: 0, lote: 0, inicio: Date.now(), tarea: tareaViendo, guardar: true,
    mime: (rec.mimeType || tipo || "audio/mp4").split(";")[0],
  };
  rec.ondataavailable = (e) => e.data.size && g.trozos.push(e.data);
  // Si iOS corta el micrófono (llamada, otra app...), se para y se guarda lo grabado
  stream.getAudioTracks().forEach((t) => t.addEventListener("ended", () => grabacion === g && pararGrabacion(true, true)));
  rec.onerror = () => grabacion === g && pararGrabacion(true, true);
  rec.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    clearInterval(g.reloj);
    clearInterval(g.guardado);
    if (grabacion === g) pararGrabacion(true, true); // se paró sola
    const segundos = (Date.now() - g.inicio) / 1000;
    if (!g.guardar || segundos < 1 || !g.trozos.length) return borrarTrozos(g.id);
    const blob = new Blob(g.trozos, { type: g.mime });
    try {
      const info = await guardarArchivo(g.tarea, { tipo: "voz", blob, mime: g.mime, duracion: segundos, nombre: nombreNota(g.inicio) });
      await borrarTrozos(g.id);
      if (tareaViendo === g.tarea) pintarArchivos(info.id);
      vibrar(); pintar();
    } catch {
      avisar("No se pudo guardar la nota de voz. Se intentará recuperar al volver a abrir la app");
    }
  };
  rec.start(1000);
  grabacion = g;
  g.guardado = setInterval(() => guardarTrozos(g), 10000);
  mantenerPantalla();
  $("grabando-tiempo").textContent = "0:00";
  g.reloj = setInterval(() => ($("grabando-tiempo").textContent = duracionLegible((Date.now() - g.inicio) / 1000)), 500);
  $("grabando").hidden = false;
  requestAnimationFrame(() => $("grabando").classList.add("on"));
  vibrar();
}

function pararGrabacion(guardar = true, solo = false) {
  if (!grabacion) return;
  const g = grabacion;
  grabacion = null;
  g.guardar = guardar;
  if (g.rec.state !== "inactive") g.rec.stop();
  soltarPantalla();
  if (solo) avisar("La grabación se ha parado. Se ha guardado lo grabado");
  $("grabando").classList.remove("on");
  setTimeout(() => ($("grabando").hidden = true), 300);
}

// Al salir de la app mientras se graba: guardar ya lo que haya. Al volver: pantalla encendida otra vez
document.addEventListener("visibilitychange", () => {
  if (!grabacion) return;
  if (document.hidden) guardarTrozos(grabacion);
  else mantenerPantalla();
});

$("btn-parar-grabacion").addEventListener("click", () => pararGrabacion(true));
$("btn-cancelar-grabacion").addEventListener("click", () => pararGrabacion(false));
// Si se cierra la tarea mientras se graba, se guarda lo grabado
$("dialogo-ver").addEventListener("close", () => {
  pararGrabacion(true);
  cerrarAcciones();
  audioSonando?.audio.pause();
  if ($("visor").open) $("visor").close();
});

// ---------- Enviar a la IA: un solo PDF con todo ----------

let promesaPdfLib = null;
function cargarPdfLib() {
  promesaPdfLib ??= new Promise((ok, mal) => {
    const s = h("script", { src: "/vendor/pdf-lib.min.js" });
    s.onload = () => ok(window.PDFLib);
    s.onerror = () => { promesaPdfLib = null; mal(new Error("pdf-lib")); };
    document.head.append(s);
  });
  return promesaPdfLib;
}

const limpiarNombre = (s) => s.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

async function crearPdfTarea(tareaId) {
  const { PDFDocument, StandardFonts, rgb } = await cargarPdfLib();
  const t = db.tareas[tareaId];
  const lista = db.proyectos[t.proyecto_id];
  const archivos = [...(archivosDeTarea.get(tareaId) ?? [])].sort((a, b) => a.creado - b.creado);
  const doc = await PDFDocument.create();
  doc.setTitle(`${lista?.nombre ?? "Tareas"} - ${t.titulo}`);
  const normal = await doc.embedFont(StandardFonts.Helvetica);
  const negrita = await doc.embedFont(StandardFonts.HelveticaBold);
  const [AN, AL, M] = [595, 842, 50]; // A4 en puntos y margen
  const gris = rgb(0.45, 0.48, 0.53);

  // Las fuentes del PDF no tienen emojis ni símbolos raros: se quitan
  const mono = await doc.embedFont(StandardFonts.Courier);
  const cabe = new Map();
  const texto = (s, fuente = normal) => [...String(s ?? "")].filter((c) => {
    const k = c + (fuente === mono ? "m" : "");
    if (!cabe.has(k)) { try { fuente.encodeText(c); cabe.set(k, true); } catch { cabe.set(k, false); } }
    return cabe.get(k);
  }).join("");

  let pagina = doc.addPage([AN, AL]), y = AL - M;
  const nuevaPagina = () => { pagina = doc.addPage([AN, AL]); y = AL - M; };
  const escribir = (s, { tam = 11, fuente = normal, color = rgb(0.1, 0.1, 0.12), sangria = 0, espacio = 4, dcha = 0 } = {}) => {
    for (const parrafo of String(s ?? "").split("\n").map((l) => texto(l, fuente))) {
      let linea = "";
      const salida = [];
      for (const palabra of parrafo.split(" ")) {
        const prueba = linea ? linea + " " + palabra : palabra;
        if (fuente.widthOfTextAtSize(prueba, tam) > AN - 2 * M - sangria - dcha && linea) { salida.push(linea); linea = palabra; }
        else linea = prueba;
      }
      salida.push(linea);
      for (const l of salida) {
        if (y < M + tam) nuevaPagina();
        y -= tam;
        pagina.drawText(l, { x: M + sangria, y, size: tam, font: fuente, color });
        y -= tam * 0.45;
      }
    }
    y -= espacio;
  };

  const escribirCodigo = (s, tam = 8.5) => {
    const caben = Math.floor((AN - 2 * M) / mono.widthOfTextAtSize("M", tam));
    for (const original of String(s ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n")) {
      const l = texto(original, mono);
      const trozos = l.length ? l.match(new RegExp(`.{1,${caben}}`, "g")) : [""];
      for (const trozo of trozos) {
        if (y < M + tam) nuevaPagina();
        y -= tam;
        pagina.drawText(trozo, { x: M, y, size: tam, font: mono, color: rgb(0.12, 0.14, 0.18) });
        y -= tam * 0.35;
      }
    }
    y -= 6;
  };

  // Portada: la tarea, sus notas, sus pasos y la lista de archivos
  escribir(t.titulo, { tam: 20, fuente: negrita, espacio: 2 });
  escribir(`${lista?.nombre ?? "Sin lista"} · ${new Date().toLocaleDateString("es-ES", { day: "numeric", month: "long", year: "numeric" })}`, { tam: 10, color: gris, espacio: 14 });

  // Instrucciones para la IA: lo primero que lee
  const asignatura = lista?.nombre ?? "esta asignatura";
  const yInicio = y;
  y -= 10;
  escribir("Instrucciones para la IA", { tam: 13, fuente: negrita, sangria: 12 });
  escribir(`Eres mi profesor de ${asignatura}. Este PDF tiene el material de la clase "${texto(t.titulo).trim()}": mis notas, los pasos, fotos, documentos, código y transcripciones.`, { sangria: 12, dcha: 12, espacio: 3 });
  // Si hay notas de voz transcritas: primero que corrija la transcripción (es automática y tiene errores)
  if (archivos.some((a) => a.tipo === "voz" && a.transcripcion)) {
    escribir("Primero, corrige la transcripción de las notas de voz (es automática y tiene errores de reconocimiento de voz):", { sangria: 12, dcha: 12, espacio: 2, fuente: negrita, tam: 10 });
    [
      `a) Corrige los términos técnicos mal reconocidos usando el contexto y las fotos de la pizarra${lista?.palabras ? ` (términos que deberían aparecer: ${lista.palabras})` : ""}.`,
      "b) Elimina las frases que no tengan relación con la clase (ruido, conversaciones ajenas, texto inventado por el transcriptor).",
      "c) Escribe las fórmulas en LaTeX, tomándolas de las fotos cuando estén ahí.",
      "d) NO inventes contenido. Si un fragmento no se puede reconstruir con seguridad, escribe [ILEGIBLE: resumen de lo que parece decir].",
      "e) Marca con [DUDOSO] cada corrección que no sea evidente.",
      "f) Mantén el orden de la clase y la notación del profesor.",
      "Devuélveme la transcripción corregida en párrafos, con una lista de los fragmentos ILEGIBLES y DUDOSOS al final.",
    ].forEach((l) => escribir(l, { sangria: 20, dcha: 12, espacio: 1, tam: 10 }));
    y -= 4;
    escribir("Después, con todo el material:", { sangria: 12, dcha: 12, espacio: 2, fuente: negrita, tam: 10 });
  } else {
    escribir("Con todo ello:", { sangria: 12, dcha: 12, espacio: 2 });
  }
  [
    "1. Explícame la clase paso a paso, desde lo básico y con ejemplos.",
    "2. Céntrate en lo que entra en el examen (fíjate en mis notas).",
    "3. Si hay código, explícalo línea a línea y avísame de los errores que veas.",
    "4. Al final, hazme un resumen corto y ponme de 3 a 5 ejercicios, con las soluciones aparte.",
    "Si algo del material no se entiende o falta, pregúntame antes de inventarlo.",
  ].forEach((l) => escribir(l, { sangria: 20, dcha: 12, espacio: 1 }));
  y -= 8;
  pagina.drawRectangle({ x: M, y, width: AN - 2 * M, height: yInicio - y, borderColor: rgb(0.35, 0.34, 0.84), borderWidth: 1, opacity: 0, borderOpacity: 0.6 });
  y -= 16;
  if (t.notas) { escribir("Notas", { tam: 13, fuente: negrita }); escribir(t.notas, { espacio: 12 }); }
  const pasos = pasosDe(tareaId);
  if (pasos.length) {
    escribir("Pasos", { tam: 13, fuente: negrita });
    pasos.forEach((p) => escribir(`${p.completada ? "[x]" : "[  ]"} ${p.titulo}`, { sangria: 8, espacio: 1 }));
    y -= 10;
  }
  const fallidos = [];
  if (archivos.length) {
    escribir("Material", { tam: 13, fuente: negrita });
    for (const a of archivos) {
      const que = a.tipo === "texto" && esCodigo(a.nombre) ? "Código" : { foto: "Foto", pdf: "PDF", voz: "Nota de voz", texto: "Texto", otro: "Archivo" }[a.tipo];
      escribir(`- ${que}: ${a.nombre}${a.duracion ? ` (${duracionLegible(a.duracion)})` : ""}`, { sangria: 8, espacio: 1 });
      if (a.tipo === "voz" && !a.transcripcion) escribir("Transcripción: no disponible (no se pudo transcribir).", { sangria: 18, tam: 9.5, color: gris, espacio: 1 });
      if (a.tipo === "voz" && a.transcripcion) escribir("Transcripción: en el apartado “Transcripciones”.", { sangria: 18, tam: 9.5, color: gris, espacio: 1 });
    }
  }
  const conTexto = archivos.filter((a) => a.tipo === "voz" && a.transcripcion);
  if (conTexto.length) {
    y -= 10;
    escribir("Transcripciones", { tam: 13, fuente: negrita });
    for (const a of conTexto) {
      escribir(`${a.nombre}${a.duracion ? ` (${duracionLegible(a.duracion)})` : ""}`, { fuente: negrita, tam: 10.5, espacio: 2 });
      escribir(a.transcripcion, { espacio: 10 });
    }
  }

  // Después, cada foto en su página y cada PDF entero, en el orden en que se añadieron
  for (const a of archivos) {
    try {
      const datos = await leerDatosArchivo(a.id);
      if (a.tipo === "foto") {
        let imagen;
        if (a.mime === "image/png") imagen = await doc.embedPng(datos);
        else if (a.mime === "image/jpeg") imagen = await doc.embedJpg(datos);
        else imagen = await doc.embedJpg(await (await comprimirFoto(new Blob([datos], { type: a.mime }), true)).arrayBuffer());
        nuevaPagina();
        escribir(`${a.nombre} · ${fechaCorta(a.creado)}`, { tam: 10, color: gris, espacio: 6 });
        const k = Math.min((AN - 2 * M) / imagen.width, (y - M) / imagen.height, 1.5);
        const w = imagen.width * k, alto = imagen.height * k;
        pagina.drawImage(imagen, { x: (AN - w) / 2, y: y - alto, width: w, height: alto });
      } else if (a.tipo === "texto") {
        // El texto se copia tal cual en páginas nuevas
        nuevaPagina();
        escribir(a.nombre, { tam: 13, fuente: negrita, espacio: 8 });
        const contenido = new TextDecoder().decode(datos);
        if (esCodigo(a.nombre)) escribirCodigo(contenido);
        else escribir(contenido.replace(/\r\n?/g, "\n").replace(/\t/g, "    "), { tam: 10.5 });
      } else if (a.tipo === "pdf") {
        const origen = await PDFDocument.load(datos, { ignoreEncryption: true });
        (await doc.copyPages(origen, origen.getPageIndices())).forEach((p) => doc.addPage(p));
      }
    } catch {
      fallidos.push(a.nombre);
    }
  }
  if (fallidos.length) {
    nuevaPagina();
    escribir("No se pudieron incluir:", { fuente: negrita });
    fallidos.forEach((n) => escribir(`- ${n}`, { sangria: 8 }));
  }
  return doc.save();
}

$("btn-enviar-ia").addEventListener("click", async () => {
  const boton = $("btn-enviar-ia");
  if (boton.disabled || !tareaViendo) return;
  boton.disabled = true;
  boton.textContent = "Preparando el PDF…";
  try {
    const t = db.tareas[tareaViendo];
    const lista = db.proyectos[t.proyecto_id];
    const bytes = await crearPdfTarea(tareaViendo);
    const nombre = `${limpiarNombre(lista ? `${lista.nombre} - ${t.titulo}` : t.titulo) || "Tarea"}.pdf`;
    const file = new File([bytes], nombre, { type: "application/pdf" });
    // El iPhone solo deja compartir justo después de un toque: por eso se pide uno más
    abrirAcciones(`${nombre} · ${tamanoLegible(file.size)}`, [
      { icono: ICONOS.chispa, clase: "negro", texto: "Compartir con la IA", accion: () => compartirArchivo(file) },
      { icono: ICONOS.ver, clase: "azul", texto: "Ver el PDF", accion: () => window.open(URL.createObjectURL(file), "_blank") },
    ]);
  } catch {
    avisar("No se pudo crear el PDF");
  } finally {
    boton.disabled = false;
    textoBotonIA();
  }
});

// ---------- Copia de seguridad ----------
//
// Un solo archivo .zip con todo: tareas y listas (copia.json) y los archivos de
// cada tarea, ordenados en carpetas por lista y tarea. Se guarda en Archivos/iCloud
// y se puede abrir con la app Archivos. "Restaurar" lo vuelve a meter sin duplicar.

const TABLA_CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = TABLA_CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Zip sin comprimir (fotos, audios y PDFs ya van comprimidos)
function crearZip(entradas) {
  const partes = [], central = [];
  let desplazamiento = 0;
  const cod = new TextEncoder();
  const fecha = new Date();
  const hora = (fecha.getHours() << 11) | (fecha.getMinutes() << 5) | (fecha.getSeconds() >> 1);
  const dia = ((fecha.getFullYear() - 1980) << 9) | ((fecha.getMonth() + 1) << 5) | fecha.getDate();
  for (const { nombre, datos } of entradas) {
    const n = cod.encode(nombre), d = new Uint8Array(datos), crc = crc32(d);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
    local.setUint16(10, hora, true); local.setUint16(12, dia, true);
    local.setUint32(14, crc, true); local.setUint32(18, d.length, true); local.setUint32(22, d.length, true);
    local.setUint16(26, n.length, true);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint16(12, hora, true); c.setUint16(14, dia, true);
    c.setUint32(16, crc, true); c.setUint32(20, d.length, true); c.setUint32(24, d.length, true);
    c.setUint16(28, n.length, true); c.setUint32(42, desplazamiento, true);
    partes.push(local.buffer, n, d);
    central.push(c.buffer, n);
    desplazamiento += 30 + n.length + d.length;
  }
  const tamCentral = central.reduce((s, x) => s + x.byteLength, 0);
  const fin = new DataView(new ArrayBuffer(22));
  fin.setUint32(0, 0x06054b50, true); fin.setUint16(8, entradas.length, true); fin.setUint16(10, entradas.length, true);
  fin.setUint32(12, tamCentral, true); fin.setUint32(16, desplazamiento, true);
  return new Blob([...partes, ...central, fin.buffer], { type: "application/zip" });
}

// Lee un zip hecho por la app sin cargarlo entero en memoria
async function leerZip(file) {
  const cola = new DataView(await file.slice(Math.max(0, file.size - 22)).arrayBuffer());
  if (cola.getUint32(0, true) !== 0x06054b50) throw new Error("no es una copia de la app");
  const total = cola.getUint16(10, true), tamCentral = cola.getUint32(12, true), inicio = cola.getUint32(16, true);
  const c = new DataView(await file.slice(inicio, inicio + tamCentral).arrayBuffer());
  const dec = new TextDecoder(), entradas = new Map();
  for (let i = 0, p = 0; i < total; i++) {
    const tam = c.getUint32(p + 20, true), largoNombre = c.getUint16(p + 28, true);
    const extra = c.getUint16(p + 30, true), comentario = c.getUint16(p + 32, true), local = c.getUint32(p + 42, true);
    const nombre = dec.decode(new Uint8Array(c.buffer, p + 46, largoNombre));
    entradas.set(nombre, { local, tam });
    p += 46 + largoNombre + extra + comentario;
  }
  return {
    nombres: [...entradas.keys()],
    async leer(nombre) {
      const e = entradas.get(nombre);
      if (!e) return null;
      const cab = new DataView(await file.slice(e.local, e.local + 30).arrayBuffer());
      const desde = e.local + 30 + cab.getUint16(26, true) + cab.getUint16(28, true);
      return file.slice(desde, desde + e.tam).arrayBuffer();
    },
  };
}

const EXT_MIME = { "image/jpeg": "jpg", "image/png": "png", "application/pdf": "pdf", "audio/mp4": "m4a", "audio/x-m4a": "m4a",
  "audio/webm": "webm", "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/wav": "wav", "text/plain": "txt" };

function rutaEnCopia(a, usadas) {
  const t = db.tareas[a.tarea_id], l = t && db.proyectos[t.proyecto_id];
  const carpeta = `${limpiarNombre(l?.nombre ?? "Sin lista") || "Lista"}/${limpiarNombre(t?.titulo ?? "Tarea") || "Tarea"}`;
  const ext = a.nombre.match(/\.([a-z0-9]{1,5})$/i)?.[1] ?? EXT_MIME[a.mime];
  const base = limpiarNombre(ext ? a.nombre.replace(new RegExp(`\\.${ext}$`, "i"), "") : a.nombre) || "archivo";
  const nombre = ext ? `${base}.${ext}` : base;
  let ruta = `archivos/${carpeta}/${nombre}`;
  for (let i = 2; usadas.has(ruta); i++) ruta = `archivos/${carpeta}/${nombre.replace(/(\.[^.]*)?$/, ` (${i})$1`)}`;
  usadas.add(ruta);
  return ruta;
}

function textoUltimaCopia() {
  const n = [...archivosDeTarea.values()].flat().length;
  if (!ajustes.ultimaCopia) return n ? `Aún no has hecho ninguna copia de tus ${n} archivos. Guárdala en iCloud Drive desde Archivos.` : "";
  const dias = Math.floor((Date.now() - ajustes.ultimaCopia) / 864e5);
  return `Última copia: ${dias === 0 ? "hoy" : dias === 1 ? "ayer" : `hace ${dias} días`}. Guárdala en iCloud Drive desde Archivos.`;
}

async function hacerCopia() {
  const boton = $("btn-hacer-copia");
  if (boton.disabled) return;
  boton.disabled = true;
  boton.textContent = "Preparando la copia…";
  try {
    const archivos = [...archivosDeTarea.values()].flat();
    const usadas = new Set(), entradas = [], info = [];
    for (const a of archivos) {
      const datos = await leerDatosArchivo(a.id);
      if (!datos) continue;
      const ruta = rutaEnCopia(a, usadas);
      const { trabajo, ...limpio } = a;
      info.push({ ...limpio, ruta });
      entradas.push({ nombre: ruta, datos });
    }
    const copia = {
      app: "mis-tareas", formato: 1, creada: Date.now(),
      datos: { proyectos: db.proyectos, etiquetas: db.etiquetas, tareas: db.tareas },
      archivos: info,
    };
    entradas.unshift({ nombre: "copia.json", datos: new TextEncoder().encode(JSON.stringify(copia)) });
    const hoy = new Date().toLocaleDateString("es-ES", { day: "2-digit", month: "2-digit", year: "numeric" }).replaceAll("/", "-");
    const file = new File([crearZip(entradas)], `Copia Mis tareas ${hoy}.zip`, { type: "application/zip" });
    // Como con el PDF: el iPhone solo deja compartir justo después de un toque
    abrirAcciones(`${file.name} · ${tamanoLegible(file.size)}`, [
      { icono: ICONOS.compartir, clase: "verde", texto: "Guardar la copia", accion: async () => {
        await compartirArchivo(file);
        ajustes.ultimaCopia = Date.now();
        guardarAjustesLocales();
        $("nota-copia").textContent = textoUltimaCopia();
      } },
    ]);
  } catch {
    avisar("No se pudo hacer la copia. ¿Queda espacio en el dispositivo?");
  } finally {
    boton.disabled = false;
    boton.textContent = "Hacer copia de seguridad";
  }
}

async function restaurarCopia(file) {
  try {
    const zip = await leerZip(file);
    const copia = JSON.parse(new TextDecoder().decode(await zip.leer("copia.json")));
    if (copia.app !== "mis-tareas") throw new Error("no es una copia de la app");
    // Tareas y listas: se añade lo que falte y se actualiza lo que sea más nuevo
    let registros = 0;
    for (const tipo of ["proyectos", "etiquetas", "tareas"]) {
      for (const r of Object.values(copia.datos?.[tipo] ?? {})) {
        const local = db[tipo][r.id];
        if (local && local.actualizado >= r.actualizado) continue;
        db[tipo][r.id] = r;
        if (!db.pendientes[tipo].includes(r.id)) db.pendientes[tipo].push(r.id);
        if (tipo === "tareas") registros++;
      }
    }
    persistirYa();
    // Archivos: solo los que no estén ya
    const yaEstan = new Set([...archivosDeTarea.values()].flat().map((a) => a.id));
    let nuevos = 0;
    for (const a of copia.archivos ?? []) {
      if (yaEstan.has(a.id)) continue;
      const datos = await zip.leer(a.ruta);
      if (!datos) continue;
      const { ruta, ...info } = a;
      await enBd(["info", "datos"], "readwrite", (si, sd) => { si.put(info); sd.put(datos, info.id); });
      indexarArchivo(info);
      nuevos++;
    }
    // Esa copia ya existe guardada: cuenta como la última
    if (copia.creada > (ajustes.ultimaCopia ?? 0)) { ajustes.ultimaCopia = copia.creada; guardarAjustesLocales(); }
    $("nota-copia").textContent = textoUltimaCopia();
    pintar();
    programarSync(500);
    avisar(nuevos || registros ? `Copia restaurada: ${nuevos} archivo(s) y ${registros} tarea(s) recuperados` : "Ya tenías todo lo de esa copia", null, undefined, 6000);
  } catch (e) {
    avisar(`No se pudo restaurar: ${e.message}`);
  }
}

$("btn-hacer-copia").addEventListener("click", hacerCopia);
$("input-copia").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) restaurarCopia(f); });

// Si tienes archivos y hace más de 2 semanas de la última copia, se recuerda (como mucho una vez al día)
function recordarCopia() {
  const archivos = [...archivosDeTarea.values()].flat();
  if (!archivos.length) return;
  const hoy = new Date().toDateString();
  const desde = ajustes.ultimaCopia ?? Math.min(...archivos.map((a) => a.creado));
  if (Date.now() - desde < 14 * 864e5 || ajustes.recordadoCopia === hoy) return;
  ajustes.recordadoCopia = hoy;
  guardarAjustesLocales();
  avisar("Hace más de 2 semanas que no haces copia de tus archivos", hacerCopia, "Hacer copia", 8000);
}

// ---------- Con una ventana abierta, el fondo queda quieto ----------
// En el iPhone/iPad, al deslizar dentro de una hoja (o fuera de ella) se movía
// la pantalla de detrás. Mientras haya alguna abierta, se "congela" en su sitio.
let scrollCongelado = null;
// Al cambiar de pantalla, arriba del todo (si hay una ventana abierta, al cerrarla)
function irArriba() {
  if (scrollCongelado !== null) scrollCongelado = 0;
  else window.scrollTo(0, 0);
}
function congelarFondo() {
  const abierta = !!document.querySelector("dialog[open]");
  if (abierta && scrollCongelado === null) {
    scrollCongelado = window.scrollY;
    document.documentElement.classList.add("ventana-abierta");
    Object.assign(document.body.style, { position: "fixed", top: `-${scrollCongelado}px`, left: "0", right: "0" });
  } else if (!abierta && scrollCongelado !== null) {
    const y = scrollCongelado;
    scrollCongelado = null;
    document.documentElement.classList.remove("ventana-abierta");
    Object.assign(document.body.style, { position: "", top: "", left: "", right: "" });
    window.scrollTo(0, y);
  }
}
new MutationObserver(congelarFondo).observe(document.body, { attributes: true, attributeFilter: ["open"], subtree: true });

// ---------- Arranque ----------

aplicarAjustes();
cargarAjustesCompartidos();
pintar(); // siempre empieza en el inicio
cargarArchivos().then(limpiarArchivosBorrados).then(() => { pintar(); recuperarGrabaciones(); setTimeout(transcribirPendientes, 3000); setTimeout(recordarCopia, 2500); }); // los archivos están en el dispositivo; al cargarlos aparecen sus 📎
mostrarEstadoSync();
sincronizar();

// ---------- Sincronización al instante ----------
// Con la app abierta se escucha al servidor (/api/eventos): en cuanto otro
// dispositivo guarda un cambio, llega un aviso y se piden los cambios al momento.
let escucha = null;
function escucharCambios() {
  if (escucha || !window.EventSource || document.hidden) return;
  escucha = new EventSource("/api/eventos");
  escucha.onmessage = (e) => {
    let aviso;
    try { aviso = JSON.parse(e.data); } catch { return; }
    if (typeof aviso === "number") aviso = { v: aviso };
    if (aviso.v <= db.cursor) return; // ya lo tenemos
    // Si el aviso trae los cambios y es justo el siguiente, se aplican sin pedir nada
    if (aviso.cambios && aviso.v === db.cursor + 1 && !sincronizando) return aplicarRecibido(aviso.cambios, aviso.v);
    programarSync(0);
  };
  escucha.onopen = () => programarSync(0); // por si algo cambió mientras no se escuchaba
}
function dejarDeEscuchar() {
  escucha?.close();
  escucha = null;
}

// Al salir de la app, lo que quede por enviar se manda ya (aunque iOS la congele después)
function enviarAntesDeSalir() {
  const envio = { cursor: db.cursor };
  let hay = false;
  for (const tipo of TIPOS) {
    envio[tipo] = db.pendientes[tipo].map((id) => db[tipo][id]).filter(Boolean);
    hay ||= envio[tipo].length > 0;
  }
  if (!hay) return;
  const cuerpo = JSON.stringify(envio);
  // sendBeacon sigue aunque la app se cierre; si no cabe, se manda normal
  if (cuerpo.length < 60000 && navigator.sendBeacon?.("/api/sync", new Blob([cuerpo], { type: "application/json" }))) return;
  sincronizar();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    if (ocultaDesde && Date.now() - ocultaDesde > 10 * 60000) { alDia = false; mostrarEstadoSync(); }
    pintar(); sincronizar(); escucharCambios();
  } else { ocultaDesde = Date.now(); enviarAntesDeSalir(); dejarDeEscuchar(); }
});
addEventListener("pagehide", enviarAntesDeSalir);
window.addEventListener("online", () => { sincronizar(); transcribirPendientes(); dejarDeEscuchar(); escucharCambios(); });
escucharCambios();
// Por si la escucha falla: cada 20 s mientras la app está abierta
setInterval(() => document.visibilityState === "visible" && sincronizar(), 20000);

// Diagnóstico del arranque (ver index.html): se enseña en Ajustes
function pintarDiagnostico() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem("diag-arranque")); } catch {}
  const el = $("diag-arranque");
  if (!d || !el) return;
  el.hidden = false;
  el.textContent = `Arranque ${new Date(d.cuando).toLocaleString("es-ES")} · ${d.app ? "app" : "Safari"}\n` +
    "ms evento ventana visible ancho pantalla giro z título\n" + d.marcas.map((m) => m.join(" ")).join("\n");
}
$("btn-ajustes")?.addEventListener("click", () => setTimeout(pintarDiagnostico, 50));

// Sin zoom al pellizcar: iOS no hace caso a maximum-scale, pero sí a esto
for (const tipo of ["gesturestart", "gesturechange"]) document.addEventListener(tipo, (e) => e.preventDefault(), { passive: false });

// ---------- Tirar hacia abajo para actualizar ----------
// Arriba del todo, arrastrar hacia abajo y soltar: trae los cambios de los otros
// dispositivos y mira si hay versión nueva de la app.
const UMBRAL_TIRAR = 70;
let tirar = null;
const indicadorTirar = h("div", { class: "tirar", "aria-hidden": "true" }, h("span", { class: "tirar-icono" }, "↓"));
document.body.append(indicadorTirar);
function ponerTirar(dist, estado) {
  indicadorTirar.style.setProperty("--d", `${dist}px`);
  indicadorTirar.dataset.estado = estado;
}
document.addEventListener("touchstart", (e) => {
  if (e.touches.length !== 1 || window.scrollY > 0 || arrastre || document.querySelector("dialog[open]") ||
      indicadorTirar.dataset.estado === "cargando") return;
  tirar = { x: e.touches[0].clientX, y: e.touches[0].clientY, activo: false };
}, { passive: true });
document.addEventListener("touchmove", (e) => {
  if (!tirar) return;
  const dx = e.touches[0].clientX - tirar.x, dy = e.touches[0].clientY - tirar.y;
  if (!tirar.activo) {
    if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) { tirar = null; return; } // gesto lateral
    if (dy < 8 || window.scrollY > 0 || arrastre) { if (dy < -4) tirar = null; return; }
    tirar.activo = true;
  }
  const dist = Math.min(110, Math.max(0, dy) * 0.55);
  tirar.dist = dist;
  ponerTirar(dist, dist >= UMBRAL_TIRAR ? "listo" : "tirando");
}, { passive: true });
document.addEventListener("touchend", () => {
  if (!tirar) return;
  const listo = tirar.activo && tirar.dist >= UMBRAL_TIRAR && !arrastre;
  tirar = null;
  if (listo) actualizarTodo(); else ponerTirar(0, "");
});
document.addEventListener("touchcancel", () => { tirar = null; ponerTirar(0, ""); });
async function actualizarTodo() {
  ponerTirar(UMBRAL_TIRAR, "cargando");
  const inicio = Date.now();
  try {
    await sincronizar();
    // Si ya había una sincronización en marcha, esperar a que acabe
    for (let i = 0; i < 50 && sincronizando; i++) await new Promise((r) => setTimeout(r, 100));
    const registro = await navigator.serviceWorker?.getRegistration();
    await registro?.update().catch(() => {});
    pintar();
  } finally {
    await new Promise((r) => setTimeout(r, Math.max(0, 600 - (Date.now() - inicio))));
    ponerTirar(0, "");
  }
}

if ("serviceWorker" in navigator) {
  // Al volver a la app se mira si hay versión nueva; cuando llega, la app se recarga sola
  // (si estás a mitad de algo, espera a que termines y avisa)
  const habiaVersion = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register("/sw.js").then((registro) => {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") registro.update().catch(() => {});
    });
  }).catch(() => {});
  let recargando = false;
  const recargar = () => { if (recargando) return; recargando = true; persistirYa(); location.reload(); };
  const ocupado = () => arrastre || grabacion || document.querySelector("dialog[open]") ||
    ["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName);
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!habiaVersion) return; // primera instalación: ya está todo al día
    if (!ocupado()) return recargar();
    avisar("Hay una versión nueva de la app", recargar, "Actualizar");
    const espera = setInterval(() => { if (!ocupado()) { clearInterval(espera); recargar(); } }, 1500);
  });
}
