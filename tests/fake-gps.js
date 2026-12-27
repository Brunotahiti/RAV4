/* Faux GPS pour les tests : remplace navigator.geolocation.
   window.__gps.fix({lat, lon, speed, heading, accuracy, t}) envoie une position,
   window.__gps.error(code) envoie une erreur. */
(() => {
  'use strict';
  const watchers = new Map();
  let nextId = 1;
  const gps = {
    watching: () => watchers.size,
    starts: 0,                       // nombre d'appels à watchPosition
    fix(f) {
      const pos = { timestamp: f.t, coords: {
        latitude: f.lat, longitude: f.lon, accuracy: f.accuracy == null ? 5 : f.accuracy,
        speed: f.speed === undefined ? null : f.speed, heading: f.heading === undefined ? null : f.heading,
        altitude: null, altitudeAccuracy: null } };
      watchers.forEach((w) => w.ok(pos));
    },
    error(code) { watchers.forEach((w) => w.err && w.err({ code, message: 'simulé' })); },
  };
  window.__gps = gps;
  Object.defineProperty(navigator, 'geolocation', { configurable: true, value: {
    watchPosition(ok, err) { gps.starts++; const id = nextId++; watchers.set(id, { ok, err }); return id; },
    clearWatch(id) { watchers.delete(id); },
    getCurrentPosition() {},
  } });
})();
