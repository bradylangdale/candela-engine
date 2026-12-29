// candela PWA service worker (#194, M5-1): app-shell-only precache per the
// #193 default A — the shell (manifest, worker, theme CSS, start_url demo
// and its JS/fixture siblings) is precached at install; every other demo
// asset is fetched on demand and runtime-cached stale-while-revalidate,
// so shell load never waits on the Pyodide bundle (lazy-loaded, M4).
const SHELL_CACHE = 'candela-shell-v1';
const RUNTIME_CACHE = 'candela-runtime-v1';

// Resolved against the worker scope (site root in the built _site tree).
const SHELL_URLS = [
  './',
  'manifest.webmanifest',
  'sw.js',
  'docs-theme.css',
  'demos/smoke/index.html',
  'demos/smoke/engine.js',
  'demos/smoke/suzanne.gltf',
  'demos/smoke/Suzanne.bin',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== SHELL_CACHE && k !== RUNTIME_CACHE)
          .map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;

  // Navigations: network-first, fall back to the precached shell so an
  // offline reload of the start_url demo succeeds.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() => caches.match(event.request, { ignoreSearch: true }))
        .then((res) => res || caches.match('demos/smoke/index.html')),
    );
    return;
  }

  // Demo assets (pages, JS, fixtures, data, vendor) + shell files:
  // stale-while-revalidate, on-demand into the runtime cache.
  if (url.pathname.includes('/demos/') || url.pathname.endsWith('docs-theme.css')
      || url.pathname.endsWith('manifest.webmanifest')
      || url.pathname.includes('/icons/')) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        const network = fetch(event.request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(RUNTIME_CACHE).then((c) => c.put(event.request, copy));
          }
          return res;
        }).catch(() => cached);
        return cached || network;
      }),
    );
  }
});
