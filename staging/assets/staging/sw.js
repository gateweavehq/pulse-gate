// Retire the /staging/ registration and its shell caches. Remove after clients move.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith("pulsegate-staging-shell-")).map(key => caches.delete(key)));
    await self.registration.unregister();
  })());
});
