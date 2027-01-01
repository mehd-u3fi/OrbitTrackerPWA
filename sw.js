// The deploy workflow stamps the commit into this name so each publish gets a
// fresh cache and clients pick up the new files.
const CACHE = 'orbittracker-__BUILD_VERSION__';

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './icon.svg',
  './app.js',
  './vendor/satellite.min.js',
  './js/format.js',
  './js/store.js',
  './js/storage.js',
  './js/astro.js',
  './js/passes.js',
  './js/charts.js',
  './js/services.js',
  './js/globe.js',
  './js/views.js',
  './js/views2.js',
  './assets/earth.jpg',
  './assets/seed/stations.tle',
  './assets/seed/weather.tle',
  './assets/seed/gps-ops.tle',
  './assets/seed/amateur.tle',
  './assets/seed/hubble.tle',
  './assets/seed/starlink.tle'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // The SatNOGS proxy is live data: let it go straight to the network.
  if (url.pathname.startsWith('/api/')) return;

  // Bundled assets and seed data: cache first, filling in on demand.
  if (url.origin === self.location.origin) {
    const isAsset = url.pathname.includes('/assets/') || /[.](tle|jpg|jpeg|png|svg|ico)$/i.test(url.pathname);
    if (isAsset) {
      event.respondWith(
        caches.match(request, { ignoreSearch: true }).then((cached) => cached || fetch(request).then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        }))
      );
      return;
    }

    // App shell: answer from cache at once and refresh it in the background,
    // so startup never waits on the network.
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then((cached) => {
        const network = fetch(request).then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        }).catch(() => cached || Response.error());
        return cached || network;
      })
    );
    return;
  }

  // Data services: network first, fall back to whatever was cached.
  if (/(celestrak\.org|satnogs\.org|open-meteo\.com)$/.test(url.hostname)) {
    event.respondWith(
      fetch(request).then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      }).catch(() => caches.match(request))
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = data.url || './index.html';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.postMessage({ type: 'open-pass', noradID: data.noradID, aos: data.aos });
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    })
  );
});
