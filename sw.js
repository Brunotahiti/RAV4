/* ==========================================================================
   RAV·Dash — service worker : l'app s'ouvre même sans réseau.

   Chaque publication a son propre cache, rempli d'un bloc à l'installation :
   on ne mélange jamais des fichiers de deux versions. C'est le changement de
   ce fichier qui fait arriver la mise à jour sur les téléphones : à chaque
   publication, le déploiement (.github/workflows/pages.yml) remplace BUILD
   par l'identifiant du commit. VERSION doit rester identique à celle d'app.js.
   ========================================================================== */
const VERSION = '2.1.0';
const BUILD = 'dev';
const CACHE = 'ravdash-' + VERSION + '-' + BUILD;
const SHELL = ['./', 'index.html', 'app.css', 'app.js', 'obd.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // cache:'reload' : on prend la version du serveur, pas une copie du cache HTTP
    await cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('ravdash-') && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;            // météo, etc. : réseau direct
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try { return await fetch(req); }
    catch (e) {
      if (req.mode === 'navigate') { const page = await cache.match('index.html'); if (page) return page; }
      throw e;
    }
  })());
});
