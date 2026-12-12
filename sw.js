/* Site-scoped relative subpath Service Worker (strictly isolated via ./ and fn-cache-<site_id>) */
const CACHE_NAME = 'fn-cache-111837701b17';
const SHELL_VER = '9bc2a854';
const SHELL_ASSETS = [
  './',
  './index.html',
  './app.js',
  './worker.js',
  './fflate.min.js',
  './manifest.webmanifest',
  './icon.svg',
  './key.enc',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      for (const u of SHELL_ASSETS) {
        try {
          const resp = await fetch(u, { cache: 'no-cache' });
          if (resp && resp.ok) await cache.put(u, resp);
        } catch (_e) {}
      }
      try {
        const appUrl = './app.js?v=' + SHELL_VER;
        const vr = await fetch(appUrl, { cache: 'no-cache' });
        if (vr && vr.ok) await cache.put(appUrl, vr);
      } catch (_e) {}
    } catch (_e) {}
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys
        .filter((k) => k.startsWith('fn-cache-') && k !== CACHE_NAME)
        .map((k) => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const scope = self.registration ? self.registration.scope : '';
  if (!scope || !req.url.startsWith(scope)) return;
  const rel = req.url.slice(scope.length).split('?')[0];
  if (rel === 'latest.json' || rel === 'fast.json') {
    event.respondWith(fetch(req, { cache: 'no-store' }));
    return;
  }
  if ((rel.startsWith('o/') || rel.startsWith('d/')) && rel.endsWith('.bin')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const resp = await fetch(req);
        if (resp && resp.ok) {
          cache.put(req, resp.clone()).catch(() => {});
        }
        return resp;
      })
    );
    return;
  }
  if (SHELL_ASSETS.includes('./' + rel) || rel === '') {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const resp = await fetch(req, { cache: 'no-cache' });
          if (resp && resp.ok) cache.put(req, resp.clone()).catch(() => {});
          return resp;
        } catch (_e) {
          const hit = (await cache.match(req)) || (await cache.match('./' + rel));
          if (hit) return hit;
          throw _e;
        }
      })
    );
  }
});
