// Live Translate offline shell. After one online load, the app opens even with
// no signal. Network first (so a redeploy shows up on the next
// online launch), cache as the fallback, with a short timeout so a weak
// signal doesn't stall the launch. Only this app's files and caches.

const PREFIX = 'live-translate-shell-';
// Bump on every deploy that changes a precached file; activation deletes
// older live-translate-shell- caches (never the models cache).
const CACHE = `${PREFIX}v3`;
const SHELL = [
  './',
  './style.css',
  './app.js',
  './translator-worker.js',
  './status-line.js',
  './status-line.css',
  './vendor/transformers.min.js',
  './favicon.png',
];
const TIMEOUT_MS = 3500;
const scoped = (p) => new URL(p, self.registration.scope).href;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL.map(scoped)))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Navigation preload lets the browser fetch the page itself while the
    // worker starts, with the page's own request headers.
    try { if (self.registration.navigationPreload) await self.registration.navigationPreload.enable(); } catch { /* optional */ }
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith(PREFIX) && n !== CACHE).map((n) => caches.delete(n)));
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || !req.url.startsWith(self.registration.scope)) return;
  event.respondWith(networkFirst(event));
});

async function networkFirst(event) {
  const req = event.request;
  const isPage = req.mode === 'navigate';
  const preload = isPage && event.preloadResponse ? event.preloadResponse : null;
  if (preload) event.waitUntil(preload.then(() => {}, () => {}));
  try {
    // no-cache: revalidate with the server (cheap 304s) instead of trusting
    // the HTTP cache, so a fresh deploy's code is what runs whenever online.
    const res = await withTimeout((async () => (preload && (await preload)) || fetch(req, isPage ? undefined : { cache: 'no-cache' }))(), TIMEOUT_MS);
    if (res && res.ok) {
      const copy = res.clone();
      event.waitUntil(caches.open(CACHE).then((c) => c.put(isPage ? scoped('./') : req, copy)).catch(() => {}));
    }
    return res;
  } catch {
    const cache = await caches.open(CACHE);
    const hit = (await cache.match(isPage ? scoped('./') : req, { ignoreSearch: true })) || (isPage ? null : await cache.match(req.url));
    return hit || Response.error();
  }
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
