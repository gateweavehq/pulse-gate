// Bump swVersion with any change here. The worker reports it with its push subscription when it
// activates and on the first app navigation it serves, and the staging connectivity ping refuses
// a destination whose worker reported another version (or none).
const swVersion = "v9";
const cachePrefix = "pulsegate-root-shell-";
const cacheName = cachePrefix + swVersion;
const connectivityText = "PulseGate connection test. No action needed.";
const connectivityTag = "pulsegate-connectivity";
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
  else if (event.data?.type === "SW_VERSION") event.ports?.[0]?.postMessage({ swVersion });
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
      .then(() => self.clients.claim())
      .then(reportVersion),
  );
});

let reported = false;
let reporting = null;

// Records this worker's version with the push subscription. The server keeps it only for a
// signed-in session and only with the subscription's keys. Only a 2xx answer counts: when offline,
// signed out (401), on a server error or without a subscription yet, the next app navigation tries again.
function reportVersion() {
  if (reported) return Promise.resolve();
  if (reporting) return reporting;
  reporting = Promise.resolve()
    .then(() => self.registration.pushManager?.getSubscription())
    .then((sub) => {
      const keys = sub?.toJSON?.().keys;
      if (!sub || !keys) return;
      return fetch(new URL("/api/push/subscribe", self.location.origin).href, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: sub.endpoint, keys, swVersion }),
      }).then((response) => {
        if (response.ok) reported = true; // version-report-latch
      });
    })
    .catch(() => {
      // Left unreported, so the next app navigation retries.
    })
    .finally(() => {
      reporting = null;
    });
  return reporting;
}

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
    // Opening the app once lets an already active worker report its version too.
    event.waitUntil?.(reportVersion());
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

function isConnectivity(payload) {
  return payload?.v === 2 && payload?.kind === "connectivity";
}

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
  if (isConnectivity(payload)) {
    // Neutral test: fixed text, no badge, no request ID and no inbox action.
    event.waitUntil(self.registration.showNotification(connectivityText, { tag: connectivityTag, data: { kind: "connectivity" } }));
    return; // connectivity-early-return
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
  if (event.notification.data?.kind === "connectivity") {
    // Focus or open the app root only: never #pending or an approval.
    event.waitUntil(
      (async () => {
        const windows = await self.clients.matchAll?.({ type: "window" });
        const client = windows?.find((item) => new URL(item.url).pathname === index);
        if (client) {
          try {
            await client.focus();
            return;
          } catch {
            // Fall back to a new window if the existing one is unavailable.
          }
        }
        await self.clients.openWindow(index);
      })(),
    );
    return; // connectivity-click-return
  }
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
