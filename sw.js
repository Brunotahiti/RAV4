/* RAV·Dash — service worker : coque hors-ligne.
   L'interface fonctionne sans réseau ; seule la météo nécessite une connexion. */
const CACHE = 'ravdash-v2';
const ASSETS = [
  './',
  './index.html',
  './app.css',
  './app.js',
  './obd.js',
  './manifest.webmanifest',
  './icons/icon.svg'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Météo : toujours réseau (ne jamais mettre en cache)
  if (url.hostname.includes('open-meteo.com')) return;
  // Reste : cache d'abord, réseau en secours
  e.respondWith(
    caches.match(e.request).then(r => r || fetch(e.request).then(resp => {
      if (resp.ok && e.request.method === 'GET' && url.origin === location.origin){
        const copy = resp.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
      }
      return resp;
    }).catch(() => caches.match('./index.html')))
  );
});
