const cachePrefix = "pulsegate-staging-shell-";
const cacheName = cachePrefix + "v1";
const index = "/staging/";
const assets = [
  index, "/staging/app.js", "/styles.css", "/logo-light.svg",
  "/fonts/dm-sans.woff2", "/fonts/fraunces.woff2",
  "/staging/icon-192.png", "/staging/icon-512.png", "/staging/icon-maskable.png",
];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(cacheName).then(cache =>
    cache.addAll(assets.map(path => new Request(new URL(path, self.location.origin), { cache: "reload" })))));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(cachePrefix) && key !== cacheName)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

async function navigate(request) {
  try {
    return await fetch(request, { cache: "no-store" });
  } catch (error) {
    const shell = await (await caches.open(cacheName)).match(index);
    if (!shell) throw error;
    // A failed fetch can precede the browser's offline event.
    const html = (await shell.text()).replace('<html lang="en">', '<html lang="en" data-offline>');
    return new Response(html, { headers: shell.headers });
  }
}

self.addEventListener("fetch", event => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.method !== "GET" || /[?#]/.test(request.url) ||
      url.pathname.startsWith("/staging/api/") || url.pathname.startsWith("/staging/agents/")) {
    event.respondWith(fetch(request, { cache: "no-store" }));
  } else if (request.mode === "navigate" && url.pathname.startsWith(index)) {
    event.respondWith(navigate(request));
  } else if (assets.includes(url.pathname) && url.pathname !== index) {
    // Network first, so a deploy reaches installed apps at once; the cached copy is only an offline fallback.
    event.respondWith(fetch(request, { cache: "no-cache" }).catch(async error =>
      await (await caches.open(cacheName)).match(url.pathname) || Promise.reject(error)));
  }
});

function validId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(id);
}

self.addEventListener("push", event => {
  let payload;
  try {
    payload = event.data?.json();
  } catch {
    return;
  }
  if (event.data && payload?.type !== "approval-waiting") return;
  event.waitUntil(self.registration.showNotification("A request is waiting for your approval", {
    data: { id: validId(payload?.id) ? payload.id : null },
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const id = event.notification.data?.id;
  event.waitUntil(self.clients.openWindow(validId(id) ? index + "#approve=" + id : index));
});
