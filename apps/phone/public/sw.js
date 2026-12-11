/*
 * Keeps only the hashed app shell (files under /assets/ whose names carry their content hash), so a
 * cached file can never be stale. index.html, this file and every relay or Mac answer always go to
 * the network.
 */
const shell = "enclavis-phone-shell";
const hashed = /^\/assets\/[\w.-]+-[\w-]{8,}\.(js|css)$/;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || !hashed.test(url.pathname)) return;
  // ponytail: files of earlier builds stay in the cache; prune by the current index.html when it grows.
  event.respondWith(caches.open(shell).then(async (cache) => {
    const kept = await cache.match(event.request);
    if (kept !== undefined) return kept;
    const fetched = await fetch(event.request);
    if (fetched.ok) await cache.put(event.request, fetched.clone());
    return fetched;
  }));
});
