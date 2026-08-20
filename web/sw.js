/**
 * Service worker.
 *
 * The split matters more than the caching does. The vendored WASM and language
 * data are ~15 MB and never change, so they are cache-first — after the first
 * load the OCR engine starts instantly and never touches the network again.
 * The app's own HTML, CSS and JS are network-first, because during a build you
 * edit files in Termux and refresh Chrome, and a service worker serving
 * yesterday's bundle from cache is the kind of bug that eats an hour at 3am.
 *
 * Nothing here can reach outside this origin: every request is checked, and a
 * cross-origin one is refused rather than forwarded.
 */

const VERSION = "netra-v1";
const SHELL = [
  "/", "/index.html",
  "/css/netra.css", "/css/motion.css",
  "/js/app.js", "/js/api.js", "/js/camera.js", "/js/consensus.js", "/js/signal.js",
  "/js/ocr.js", "/js/roi.js", "/js/ui.js", "/js/motion.js",
  "/js/screen-mode.js", "/js/signal-mode.js", "/js/history.js", "/js/proof.js",
  "/manifest.webmanifest", "/icons/netra.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return; // never proxy off-origin
  if (event.request.method !== "GET") return;
  if (url.pathname.startsWith("/api/")) return;    // always live, never cached

  if (url.pathname.startsWith("/vendor/")) {
    event.respondWith(cacheFirst(event.request));
    return;
  }
  event.respondWith(networkFirst(event.request));
});

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(VERSION);
    cache.put(request, response.clone());
  }
  return response;
}

async function networkFirst(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(VERSION);
      cache.put(request, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await caches.match(request);
    if (cached) return cached;
    throw error;
  }
}
