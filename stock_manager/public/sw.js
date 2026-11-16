/* DoorStock service worker: app shell works offline, last-seen data stays readable. */
const SHELL_CACHE = 'doorstock-shell-v1';
const API_CACHE = 'doorstock-api';
const SHELL = ['/', '/index.html', '/styles.css', '/app.js', '/config.js', '/icon.svg', '/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('doorstock-shell') && k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== location.origin || req.method !== 'GET') return;

  if (url.pathname.startsWith('/api/')) {
    // Exports, backups and auth are never cached.
    if (url.pathname.startsWith('/api/export') || url.pathname.startsWith('/api/admin') || url.pathname.startsWith('/api/auth')) return;
    e.respondWith(networkFirst(req));
    return;
  }
  // App shell: serve from cache instantly, refresh in the background.
  e.respondWith(
    caches.open(SHELL_CACHE).then(async (cache) => {
      const key = url.pathname.includes('.') ? req : '/index.html';
      const cached = await cache.match(key);
      const fresh = fetch(req)
        .then((res) => {
          if (res.ok) cache.put(key, res.clone());
          return res;
        })
        .catch(() => cached);
      return cached || fresh;
    })
  );
});

async function networkFirst(req) {
  const cache = await caches.open(API_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    else if (res.status === 401) await caches.delete(API_CACHE);
    return res;
  } catch (err) {
    const cached = await cache.match(req);
    if (!cached) throw err;
    const headers = new Headers(cached.headers);
    headers.set('X-DS-Cache', '1');
    return new Response(await cached.blob(), { status: 200, headers });
  }
}
