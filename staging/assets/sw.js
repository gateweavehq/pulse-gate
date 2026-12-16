const cachePrefix = "pulsegate-root-shell-";
const cacheName = cachePrefix + "v8";
const index = "/";
const assets = [
  index,
  "/app.js",
  "/styles.css",
  "/logo-light.svg",
  "/fonts/dm-sans.woff2",
  "/fonts/fraunces.woff2",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) =>
        cache.addAll(assets.map((path) => new Request(new URL(path, self.location.origin), { cache: "reload" }))),
      ),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key.startsWith(cachePrefix) && key !== cacheName).map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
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

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Chromium can include the installed app's start fragment in a navigation request.
  const pendingHome = request.mode === "navigate" && request.url === self.location.origin + "/#pending";
  if (
    request.method !== "GET" ||
    (!pendingHome && /[?#]/.test(request.url)) ||
    /^\/(?:staging\/)?(?:api|agents|mcp)(?:\/|$)/.test(url.pathname)
  ) {
    event.respondWith(fetch(request, { cache: "no-store" }));
  } else if (request.mode === "navigate" && (url.pathname === index || url.pathname === "/index.html")) {
    event.respondWith(navigate(request));
  } else if (assets.includes(url.pathname) && url.pathname !== index) {
    // Network first, so a deploy reaches installed apps at once; the cached copy is only an offline fallback.
    event.respondWith(
      fetch(request, { cache: "no-cache" }).catch(
        async (error) => (await (await caches.open(cacheName)).match(url.pathname)) || Promise.reject(error),
      ),
    );
  }
});

function validId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(id);
}

self.addEventListener("push", (event) => {
  let payload;
  try {
    payload = event.data?.json();
  } catch {
    // Unknown data still opens the authenticated inbox without a request ID.
  }
  const badge = Promise.resolve()
    .then(() => self.registration.setAppBadge?.())
    .catch(() => {});
  const tag = payload?.type === "approval-waiting" && validId(payload.id) ? payload.id : null;
  const notification = self.registration.showNotification("A request is waiting for your approval", {
    data: { id: tag },
    ...(tag ? { tag } : {}),
  });
  event.waitUntil(Promise.all([notification, badge]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const id = event.notification.data?.id;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll?.({ type: "window" });
      const client = windows?.find((item) => new URL(item.url).pathname === index);
      if (client) {
        try {
          await client.focus();
          client.postMessage({ approve: validId(id) ? id : null });
          return;
        } catch {
          // Fall back to a new window if the existing one is unavailable.
        }
      }
      await self.clients.openWindow(index + (validId(id) ? "#approve=" + id : "#pending"));
    })(),
  );
});
