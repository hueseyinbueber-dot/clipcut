// ClipCut service worker — makes the app installable and fully usable offline
// after it has been opened once with an internet connection.
//
// Bump CACHE_NAME whenever any precached file changes, so returning visitors
// pick up the update instead of being stuck on an old cached version.
//
// GitHub Pages' CDN also caches each exact file URL for several minutes
// (Cache-Control: max-age=600) and does NOT reliably purge that on a new
// deploy — the old file can keep being served at the same bare URL for a
// while after pushing a fix. To make updates actually take effect right
// away, app.js and styles.css are requested with a "?v=N" query string (see
// index.html and PRECACHE_URLS below) that always matches this version
// number: a changed query string is a brand-new URL to the CDN, so it can
// never return a stale cached copy. Bump BOTH this number and the ?v= in
// index.html + PRECACHE_URLS together whenever app.js or styles.css change.
const CACHE_NAME = "clipcut-cache-v10";

// This deployment loads the FFmpeg engine (core.js + the ~33 MB core.wasm)
// from jsDelivr instead of hosting it in this repo (see app.js for why).
// They're precached here too so the app still works fully offline after
// the first visit.
const CORE_JS_URL = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.13.0/dist/esm/ffmpeg-core.js";
const CORE_WASM_URL = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.13.0/dist/esm/ffmpeg-core.wasm";

const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./styles.css?v=10",
  "./app.js?v=10",
  "./manifest.json",
  "./assets/font.ttf",
  "./vendor/ffmpeg/esm/index.js",
  "./vendor/ffmpeg/esm/classes.js",
  "./vendor/ffmpeg/esm/types.js",
  "./vendor/ffmpeg/esm/const.js",
  "./vendor/ffmpeg/esm/utils.js",
  "./vendor/ffmpeg/esm/errors.js",
  "./vendor/ffmpeg/esm/worker.js",
  "./vendor/util/esm/index.js",
  "./vendor/util/esm/errors.js",
  "./vendor/util/esm/const.js",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
  CORE_JS_URL,
  CORE_WASM_URL,
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Cache-first for everything in our own origin: once precached, the app never
// needs the network again. Anything not yet cached falls back to the network
// and is cached for next time; if that also fails (truly offline + uncached),
// navigation requests fall back to the cached app shell.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  // Intercept our own files AND the two CDN URLs above, so the precached
  // FFmpeg engine is also served from cache (and thus works offline) instead
  // of always going to the network just because it's cross-origin.
  const isOwnOrigin = new URL(req.url).origin === self.location.origin;
  const isPrecachedCdnFile = req.url === CORE_JS_URL || req.url === CORE_WASM_URL;
  if (req.method !== "GET" || !(isOwnOrigin || isPrecachedCdnFile)) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => {
          if (req.mode === "navigate") return caches.match("./index.html");
          return undefined;
        });
    })
  );
});
