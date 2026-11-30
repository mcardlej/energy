/*
 * Offline support for the home screen app.
 *
 * Network first for everything, so a live dashboard is never served stale
 * while the network works. When it does not, the last good copy of the page
 * and of the last snapshot are served instead, and the snapshot is marked
 * with X-Energy-Offline so the page can say how old it is.
 *
 * Bump VERSION when the shell files change to drop old caches.
 */
const VERSION = "energy-v13";
const SHELL = [
  "./", "index.html", "styles.css", "app.js", "config.js",
  "manifest.webmanifest", "icons/apple-touch-icon.png", "icons/icon-192.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => Promise.all(SHELL.map((u) => c.add(new Request(u, { cache: "reload" })).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // Only same origin GETs; writes always go to the network.
  if (req.method !== "GET" || url.origin !== self.location.origin) return;

  const isData = url.pathname.startsWith("/api/") || url.pathname.endsWith("/state.json");

  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    try {
      const res = await fetch(req);
      // Do not cache an Access login page or an error in place of real data.
      const type = res.headers.get("Content-Type") || "";
      if (res.ok && !res.redirected && (!isData || type.includes("json"))) {
        cache.put(req.mode === "navigate" ? "index.html" : req, res.clone());
      }
      return res;
    } catch (err) {
      const hit = await cache.match(req.mode === "navigate" ? "index.html" : req, { ignoreSearch: true });
      if (!hit) throw err;
      if (!isData) return hit;
      const headers = new Headers(hit.headers);
      headers.set("X-Energy-Offline", "1");
      return new Response(await hit.blob(), { status: 200, headers });
    }
  })());
});
