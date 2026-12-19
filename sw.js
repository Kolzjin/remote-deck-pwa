// Service worker v0.2: precache with cache:'reload', stale-while-revalidate for assets,
// navigation falls back to cache after 3s (flaky Wi-Fi), old caches pruned. Bump VERSION each release.
const VERSION = "0.5.0";
const CACHE_NAME = `remote-deck-cache-v${VERSION}`;
const CORE_ASSETS = [
  "./", "./index.html", "./styles.css", "./manifest.webmanifest",
  "./js/app.js", "./js/ui.js", "./js/daemon-client.js", "./js/gemini-loop.js", "./js/crypto-store.js", "./js/pairing.js", "./js/connections.js", "./js/appcache.js", "./js/script-library.js",
  "./icons/icon-192.png", "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(CORE_ASSETS.map((u) => cache.add(new Request(u, { cache: "reload" }))));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith("remote-deck-cache-") && n !== CACHE_NAME).map((n) => caches.delete(n)));
    await self.clients.claim();
    for (const c of await self.clients.matchAll()) c.postMessage({ type: "sw-activated", version: VERSION });
  })());
});

const withTimeout = (p, ms) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("timeout")), ms);
  p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return; // daemon/Gemini/GitHub calls are never intercepted

  if (req.mode === "navigate") {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const res = await withTimeout(fetch(req), 3000);
        if (res.ok) cache.put("./index.html", res.clone());
        return res;
      } catch (_) {
        return (await cache.match("./index.html", { ignoreSearch: true })) || Response.error();
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req);
    const network = fetch(req).then((res) => { if (res.ok) cache.put(req, res.clone()); return res; });
    if (cached) { event.waitUntil(network.catch(() => {})); return cached; }
    return network;
  })());
});
