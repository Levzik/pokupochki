const CACHE_NAME = 'pokupochki-v7';
const STATIC_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './app-logo.png',
  './favicon.ico'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      const index = await fetch('./index.html', { cache: 'reload' });
      if (!index.ok) throw new Error('Cannot load app shell');
      const html = await index.clone().text();
      const assets = Array.from(html.matchAll(/(?:src|href)="(\.\/assets\/[^"]+)"/g), m => m[1]);
      await cache.addAll([...STATIC_ASSETS.filter(path => path !== './index.html'), ...assets]);
      await cache.put('./index.html', index);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key.startsWith('pokupochki-') && key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Skip external APIs
  if (url.origin !== self.location.origin) {
    return;
  }

  // Network-First for HTML navigation to ensure users always see the latest version when online
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return networkResponse;
        })
        .catch(() => {
          return caches.match(event.request).then((cached) => cached || caches.match('./index.html'));
        })
    );
    return;
  }

  // Stale-While-Revalidate for JS/CSS and images
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      const fetchPromise = fetch(event.request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return networkResponse;
        })
        .catch(() => cachedResponse);

      return cachedResponse || fetchPromise;
    })
  );
});
