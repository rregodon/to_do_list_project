// Service worker: guarda la app en el dispositivo para que abra al instante
// (aunque el servidor esté "dormido") y funcione sin conexión.
const CACHE = "tareas-v37";
const ARCHIVOS = ["/", "/index.html", "/styles.css", "/app.js", "/manifest.json", "/icono-180.png", "/icono-512.png", "/vendor/pdf-lib.min.js"];

self.addEventListener("install", (e) => {
  // cache: "reload" evita usar copias viejas del navegador al instalar la versión nueva
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARCHIVOS.map((u) => new Request(u, { cache: "reload" })))));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((claves) => Promise.all(claves.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  // La API y el login siempre van al servidor
  if (e.request.method !== "GET" || url.origin !== location.origin ||
      url.pathname.startsWith("/api/") || url.pathname === "/login.html") return;

  // Responde con la copia guardada y la actualiza por detrás para la próxima vez
  e.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const guardada = await cache.match(e.request, { ignoreSearch: true });
      const deRed = fetch(e.request)
        .then((r) => { if (r.ok) cache.put(e.request, r.clone()); return r; })
        .catch(() => guardada);
      return guardada || deRed;
    })
  );
});

// ---------- Notificaciones (aviso diario) ----------

self.addEventListener("push", (e) => {
  let aviso = {};
  try { aviso = e.data ? e.data.json() : {}; } catch {}
  e.waitUntil(self.registration.showNotification(aviso.titulo || "Tareas", {
    body: aviso.texto || "",
    icon: "/icono-512.png",
    badge: "/icono-180.png",
    tag: "aviso-diario",
    data: { url: aviso.url || "/" },
  }));
});

// Al tocar la notificación se abre la app (en el inicio)
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "/", self.location.origin).href;
  e.waitUntil((async () => {
    const ventanas = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const v of ventanas) {
      if ("focus" in v) { v.postMessage({ tipo: "ir-al-inicio" }); return v.focus(); }
    }
    return self.clients.openWindow(url);
  })());
});
