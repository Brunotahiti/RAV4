#!/usr/bin/env node
/* ==========================================================================
   Tests de RAV·Dash dans un vrai navigateur (Chromium via Playwright),
   avec un faux GPS et un faux adaptateur OBD-II.

   Lancer :  node tests/run.js            (tous les tests)
             node tests/run.js obd        (seulement ceux dont le nom contient « obd »)
   ========================================================================== */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = process.env.SHOTS_DIR || '';
const FILTER = (process.argv[2] || '').toLowerCase();
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

function serve(root = ROOT, cacheControl = 'no-cache') {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(root, p);
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('404'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cacheControl });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const tests = [];
const test = (name, fn, opts) => tests.push({ name, fn, opts: opts || {} });
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const eq = (a, b, msg) => assert(a === b, `${msg} : attendu « ${b} », obtenu « ${a} »`);
const near = (a, b, tol, msg) => assert(Math.abs(a - b) <= tol, `${msg} : attendu ${b} ± ${tol}, obtenu ${a}`);
const clean = (s) => String(s).replace(/[\u202f\u00a0\s]/g, '');
const num = (s) => parseFloat(clean(s).replace(',', '.'));

/* Réponse météo simulée : il fait jour si day = true. */
function weatherBody(day) {
  const now = Math.floor(Date.now() / 1000);
  const rise = day ? now - 3600 : now + 3600, set = day ? now + 3600 : now + 7200;
  return JSON.stringify({ current: { temperature_2m: 27.4, weather_code: 2 }, daily: { sunrise: [rise, rise + 86400], sunset: [set, set + 86400] } });
}

let browser, base;
async function open(opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.viewport || { width: 844, height: 390 }, serviceWorkers: opts.sw ? 'allow' : 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('exception : ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console : ' + m.text()); });
  await ctx.route('**/api.open-meteo.com/**', (route) => {
    page.__wxUrl = route.request().url();
    if (opts.wxFail) return route.abort();
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: weatherBody(opts.day !== false) });
  });
  if (!opts.realGps) await page.addInitScript({ path: path.join(__dirname, 'fake-gps.js') });
  if (!opts.noBluetooth) await page.addInitScript({ path: path.join(__dirname, 'fake-elm327.js') });
  if (opts.init) await page.addInitScript(opts.init);
  await page.goto(base + '/index.html', { waitUntil: 'load' });
  page.errors = errors;
  page.ctx = ctx;
  return page;
}
/* Attend qu'une condition (asynchrone) devienne vraie. */
async function until(cond, what, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await cond()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('délai dépassé : ' + what);
}
const text = (page, sel) => page.locator(sel).first().textContent();
const start = async (page) => { await page.click('#start-btn'); };

/* Envoie n positions espacées d'une seconde (horodatage simulé), en ligne droite vers le nord. */
async function drive(page, { n, kmh, native = true, from, accuracy = 5, jitter = 0 }) {
  return page.evaluate(({ n, kmh, native, from, accuracy, jitter }) => {
    const st = window.__drive || (window.__drive = { lat: -17.55, lon: -149.56, t: Date.now() - 600000 });
    if (from) Object.assign(st, from);
    const stepDeg = (kmh / 3.6) / 111320;
    for (let i = 0; i < n; i++) {
      st.t += 1000; st.lat += stepDeg;
      const j = jitter ? (Math.sin(st.t * 12.9898) * 43758.5453 % 1) * jitter / 111320 : 0;
      window.__gps.fix({ lat: st.lat + j, lon: st.lon, t: st.t, accuracy, speed: native ? kmh / 3.6 : null, heading: native ? 0 : null });
    }
    return st;
  }, { n, kmh, native, from, accuracy, jitter });
}
const shown = (page) => text(page, '#speed-val').then(clean);
const waitSpeed = (page, v) => page.waitForFunction((v) => document.getElementById('speed-val').textContent.trim() === String(v), v, { timeout: 4000 });

/* ============================== tests ============================== */

test('démarrage : écran d\'accueil, puis compteur sans chiffre tant que le GPS n\'a rien donné', async () => {
  const page = await open();
  assert(await page.isVisible('#gate'), 'écran de démarrage absent');
  await start(page);
  assert(!(await page.isVisible('#gate')), 'écran de démarrage toujours visible');
  eq(await shown(page), '–', 'vitesse avant la première position');
  eq(await page.evaluate(() => window.__gps.watching()), 1, 'surveillance GPS active');
  assert(!page.errors.length, page.errors.join(' | '));
});

test('gps : vitesse fournie par le GPS, conversion en mph', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 5, kmh: 72 });
  await waitSpeed(page, 72);
  eq(await text(page, '#heading-card'), 'N', 'cap');
  eq(await page.getAttribute('#chip-gps', 'data-state'), 'ok', 'état GPS');
  await page.click('#btn-settings');
  await page.click('.seg[data-cfg="unit"] button[data-val="mph"]');
  await page.click('#sheet-settings [data-close]');
  await waitSpeed(page, 45);
  eq(await text(page, '#speed-unit'), 'mph', 'unité');
});

test('gps : sans vitesse native, calcul d\'après les positions ; immobile malgré le bruit', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 8, kmh: 90, native: false });
  await page.waitForTimeout(700);
  near(num(await shown(page)), 90, 2, 'vitesse calculée');
  // À l'arrêt, positions qui tremblent de ±2 m : le compteur doit rester à 0.
  await drive(page, { n: 30, kmh: 0, native: false, jitter: 2.5 });
  await page.click('.rail-btn[data-go="trip"]');
  const before = num(await text(page, '#t-dist'));
  await drive(page, { n: 120, kmh: 0, native: false, jitter: 2.5 });
  eq(num(await text(page, '#t-dist')), before, 'distance ajoutée à l\'arrêt');
  await page.click('.rail-btn[data-go="drive"]');
  await waitSpeed(page, 0);
});

test('trajet : distance, temps roulé, moyenne, maximum sans pic isolé', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 61, kmh: 72 });                       // 60 s à 72 km/h = 1,2 km
  await page.evaluate(() => { const s = window.__drive; s.t += 1000; window.__gps.fix({ lat: s.lat, lon: s.lon, t: s.t, speed: 70, heading: 0 }); });   // pic à 252 km/h
  await drive(page, { n: 3, kmh: 72 });
  await page.click('.rail-btn[data-go="trip"]');
  near(num(await text(page, '#t-dist')), 1.3, 0.11, 'distance (km)');
  near(num(await text(page, '#t-avg')), 74, 4, 'vitesse moyenne');
  eq(clean(await text(page, '#t-max')), '72', 'vitesse maximale (le pic isolé est ignoré)');
  assert(/^1:0\d$/.test(clean(await text(page, '#t-moving'))), 'temps roulé : ' + await text(page, '#t-moving'));
});

test('trajet : une position imprécise n\'ajoute pas de distance', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 20, kmh: 80, native: false, accuracy: 150 });
  eq(await page.getAttribute('#chip-gps', 'data-state'), 'weak', 'état GPS');
  await page.click('.rail-btn[data-go="trip"]');
  eq(clean(await text(page, '#t-dist')), '0,0', 'distance');
});

test('trajet : après une interruption, distance estimée en ligne droite', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 3, kmh: 60 });
  await page.evaluate(() => { const s = window.__drive; s.t += 300000; s.lat += 3000 / 111320; window.__gps.fix({ lat: s.lat, lon: s.lon, t: s.t, speed: 16, heading: 0 }); });
  await page.click('.rail-btn[data-go="trip"]');
  near(num(await text(page, '#t-dist')), 3.03, 0.06, 'distance après interruption');
});

test('trajet : conservé après rechargement, archivé avec confirmation', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 61, kmh: 72 });
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.reload();
  await start(page);
  await page.click('.rail-btn[data-go="trip"]');
  near(num(await text(page, '#t-dist')), 1.2, 0.05, 'distance après rechargement');
  await page.click('#t-new');
  assert(await page.isVisible('#sheet-confirm'), 'confirmation absente');
  await page.click('#confirm-yes');
  eq(clean(await text(page, '#t-dist')), '0,0', 'distance remise à zéro');
  eq(await page.locator('#t-history .h-row').count(), 1, 'trajet archivé');
});

test('trajet : resté ouvert plus de 4 h, il est archivé au lancement', async () => {
  const old = Date.now() - 5 * 3600 * 1000;
  const page = await open({ init: `localStorage.setItem('ravdash.trip', JSON.stringify({dist:5400,moving:420000,total:500000,max:81,startedAt:${old - 500000},lastT:${old}}));` });
  await start(page);
  await page.click('.rail-btn[data-go="trip"]');
  eq(clean(await text(page, '#t-dist')), '0,0', 'nouveau trajet');
  eq(await page.locator('#t-history .h-row').count(), 1, 'ancien trajet dans l\'historique');
});

test('gps : signal perdu, le chiffre périmé disparaît', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 4, kmh: 50 });
  await waitSpeed(page, 50);
  await page.waitForFunction(() => document.getElementById('speed-val').textContent.trim() === '–', null, { timeout: 9000 });
  eq(await page.getAttribute('#chip-gps', 'data-state'), 'wait', 'état GPS');
});

test('gps : localisation refusée, message clair', async () => {
  const page = await open();
  await start(page);
  await page.evaluate(() => window.__gps.error(1));
  eq(await page.getAttribute('#chip-gps', 'data-state'), 'err', 'état GPS');
  assert(/refus/i.test(await text(page, '#gps-txt')), 'libellé');
});

test('alerte de vitesse : tolérance respectée, réglage conservé', async () => {
  const page = await open();
  await start(page);
  await page.click('#limit-btn');
  await page.click('#limit-grid button[data-lim="50"]');
  eq(clean(await text(page, '#limit-val')), '50', 'panneau');
  await drive(page, { n: 3, kmh: 53 });
  await waitSpeed(page, 53);
  assert(!(await page.locator('#speedo.is-over').count()), 'alerte déclenchée dans la tolérance (+3)');
  await drive(page, { n: 3, kmh: 55 });
  await waitSpeed(page, 55);
  assert(await page.locator('#speedo.is-over').count(), 'alerte non déclenchée à 55 pour 50 (+3)');
  await drive(page, { n: 3, kmh: 48 });
  await waitSpeed(page, 48);
  assert(!(await page.locator('#speedo.is-over').count()), 'alerte restée active');
  await page.reload();
  eq(clean(await text(page, '#limit-val')), '50', 'limite conservée');
});

test('thème : automatique selon le soleil, forçable', async () => {
  const night = await open({ day: false });
  await start(night);
  await drive(night, { n: 2, kmh: 30 });
  await night.waitForFunction(() => !document.getElementById('chip-wx').hidden, null, { timeout: 4000 });
  eq(await night.getAttribute('body', 'data-theme'), 'night', 'nuit');
  eq(clean(await text(night, '#wx-temp')), '27°', 'température');
  assert(/latitude=-17\.55&longitude=-149\.56&/.test(night.__wxUrl), 'position arrondie envoyée à la météo : ' + night.__wxUrl);
  const day = await open({ day: true });
  await start(day);
  await drive(day, { n: 2, kmh: 30 });
  await day.waitForFunction(() => document.body.dataset.theme === 'day', null, { timeout: 4000 });
  await day.click('#btn-settings');
  await day.click('.seg[data-cfg="theme"] button[data-val="night"]');
  eq(await day.getAttribute('body', 'data-theme'), 'night', 'thème forcé');
});

test('météo en panne : l\'app continue sans erreur', async () => {
  const page = await open({ wxFail: true });
  await start(page);
  await drive(page, { n: 3, kmh: 40 });
  await waitSpeed(page, 40);
  assert(await page.locator('#chip-wx').isHidden(), 'pastille météo affichée sans données');
  assert(!page.errors.filter((e) => !/Failed to load resource|net::ERR/.test(e)).length, page.errors.join(' | '));
});

test('raccourcis : adresses, appli de guidage, contacts, texte échappé', async () => {
  const page = await open();
  await start(page);
  await page.click('#btn-settings');
  await page.fill('#f-home', '12 rue des Fleurs, Papeete');
  await page.fill('#f-work', '<img src=x onerror="window.__xss=1">');
  await page.fill('#f-c1n', 'Maman');
  await page.fill('#f-c1t', '+689 87 12 34 56');
  await page.click('.seg[data-cfg="nav"] button[data-val="waze"]');
  await page.click('#sheet-settings [data-close]');
  await page.click('.rail-btn[data-go="links"]');
  const home = await page.getAttribute('#dest-grid a.link >> nth=0', 'href');
  eq(home, 'https://waze.com/ul?q=12%20rue%20des%20Fleurs%2C%20Papeete&navigate=yes', 'lien Maison');
  eq(await page.getAttribute('#call-grid a.link', 'href'), 'tel:+68987123456', 'lien d\'appel');
  eq(await page.locator('#dest-grid img').count(), 0, 'balise injectée');
  assert(!(await page.evaluate(() => window.__xss)), 'script injecté exécuté');
  await page.reload();
  eq(await page.inputValue('#f-home'), '12 rue des Fleurs, Papeete', 'adresse conservée');
});

test('affichage tête haute : activé puis quitté d\'un toucher', async () => {
  const page = await open();
  await start(page);
  await page.click('#btn-settings');
  await page.click('#hud-btn');
  eq(await page.getAttribute('body', 'data-hud'), '1', 'mode actif');
  assert(await page.locator('.rail').isHidden(), 'navigation encore visible');
  await page.mouse.click(400, 200);
  eq(await page.getAttribute('body', 'data-hud'), null, 'mode quitté');
});

test('démonstration : trajet simulé, trajet réel intact', async () => {
  const page = await open({ init: `if (!localStorage.getItem('ravdash.trip')) localStorage.setItem('ravdash.trip', JSON.stringify({dist:2500,moving:200000,total:240000,max:64,startedAt:${Date.now() - 300000},lastT:${Date.now() - 60000}}));` });
  await page.click('#demo-btn');
  assert(await page.isVisible('#chip-demo'), 'pastille DÉMO absente');
  await page.waitForFunction(() => parseInt(document.getElementById('speed-val').textContent, 10) > 20, null, { timeout: 9000 });
  await page.click('.rail-btn[data-go="engine"]');
  assert(num(await text(page, '#rpm-val')) > 800, 'régime simulé');
  near(await page.evaluate(() => JSON.parse(localStorage.getItem('ravdash.trip')).dist), 2500, 0.01, 'trajet réel enregistré');
  await page.click('#btn-settings');
  await page.click('.seg[data-cfg="demo"] button[data-val="off"]');
  await page.click('#sheet-settings [data-close]');
  assert(await page.locator('#chip-demo').isHidden(), 'pastille DÉMO restée');
  await page.click('.rail-btn[data-go="trip"]');
  near(num(await text(page, '#t-dist')), 2.5, 0.01, 'trajet réel restauré');
  assert(!page.errors.length, page.errors.join(' | '));
});

/* ------------------------------ OBD-II ------------------------------ */
async function obdConnect(page, tweak) {
  if (tweak) await page.evaluate(tweak);
  await start(page);
  await page.click('.rail-btn[data-go="engine"]');
  await page.click('#obd-connect');
  await page.waitForFunction(() => !document.getElementById('obd-on').hidden, null, { timeout: 15000 });
}
const waitCell = (page, id, re, timeout = 6000) =>
  page.waitForFunction(({ id, re }) => new RegExp(re).test(document.getElementById(id).textContent.replace(/[\u202f\u00a0\s]/g, '')), { id, re }, { timeout });

/* Simule le passage de la page en arrière-plan puis son retour. */
const setHidden = (page, hidden) => page.evaluate((hidden) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
  if (hidden && window.__wake) window.__wake.releaseAll();           // le navigateur relâche le verrou d'écran
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);

const FAKE_WAKE = `(() => {
  const w = window.__wake = { requests: 0, active: new Set(), releaseAll() { [...w.active].forEach((l) => l.release()); } };
  Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { async request() {
    w.requests++;
    const lock = new EventTarget();
    lock.released = false;
    lock.release = async () => { if (lock.released) return; lock.released = true; w.active.delete(lock); lock.dispatchEvent(new Event('release')); };
    w.active.add(lock);
    return lock;
  } } });
})();`;

test('écran allumé : verrou repris au retour au premier plan, relâché sur « Non »', async () => {
  const page = await open({ init: FAKE_WAKE });
  await start(page);
  await page.waitForFunction(() => window.__wake.active.size === 1);
  await setHidden(page, true);
  eq(await page.evaluate(() => window.__wake.active.size), 0, 'verrou relâché en arrière-plan');
  await setHidden(page, false);
  await page.waitForFunction(() => window.__wake.active.size === 1, null, { timeout: 3000 });
  eq(await page.evaluate(() => window.__wake.requests), 2, 'nombre de demandes');
  await page.click('#btn-settings');
  await page.click('.seg[data-cfg="wake"] button[data-val="on"]');     // déjà actif : pas de doublon
  await page.click('.seg[data-cfg="wake"] button[data-val="off"]');
  await page.waitForFunction(() => window.__wake.active.size === 0, null, { timeout: 3000 });
  await page.click('#sheet-settings [data-close]');
  await page.mouse.click(400, 200);
  await page.waitForTimeout(300);
  eq(await page.evaluate(() => window.__wake.active.size), 0, 'verrou resté relâché');
  eq(await page.evaluate(() => window.__wake.requests), 2, 'aucune demande après « Non »');
});

test('gps : refus, puis nouvel essai en touchant l\'indicateur', async () => {
  const page = await open();
  await start(page);
  await page.evaluate(() => window.__gps.error(1));
  eq(await page.evaluate(() => window.__gps.watching()), 0, 'écoute arrêtée après le refus');
  await page.click('#chip-gps');
  eq(await page.evaluate(() => window.__gps.watching()), 1, 'écoute relancée');
  await drive(page, { n: 3, kmh: 47 });
  await waitSpeed(page, 47);
});

test('gps : au retour au premier plan, l\'écoute est relancée si rien n\'arrive', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 3, kmh: 60 });
  await setHidden(page, true);
  await setHidden(page, false);
  await page.waitForFunction(() => window.__gps.starts === 2, null, { timeout: 6000 });
  eq(await page.evaluate(() => window.__gps.watching()), 1, 'une seule écoute active');
  // la distance de l'interruption reste estimée : la dernière position n'est pas oubliée
  await page.evaluate(() => { const s = window.__drive; s.t += 120000; s.lat += 2000 / 111320; window.__gps.fix({ lat: s.lat, lon: s.lon, t: s.t, speed: 16, heading: 0 }); });
  await page.click('.rail-btn[data-go="trip"]');
  near(num(await text(page, '#t-dist')), 2.03, 0.06, 'distance');
});

test('gps : un saut de position isolé ne fausse ni la vitesse ni la distance', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 10, kmh: 50, native: false });
  await page.evaluate(() => { const s = window.__drive; s.t += 1000; window.__gps.fix({ lat: s.lat + 400 / 111320, lon: s.lon, t: s.t, accuracy: 8, speed: null }); });
  await drive(page, { n: 6, kmh: 50, native: false });
  await page.waitForTimeout(600);
  near(num(await shown(page)), 50, 3, 'vitesse après le saut');
  await page.click('.rail-btn[data-go="trip"]');
  assert(num(await text(page, '#t-max')) <= 60, 'vitesse maximale faussée : ' + await text(page, '#t-max'));
  const dist = await page.evaluate(() => trip.dist);                 // 222 m réels, moins les secondes écartées
  assert(dist > 160 && dist < 230, 'distance : ' + Math.round(dist) + ' m');
});

test('gps perdu, prise OBD connectée : le compteur affiche la vitesse du véhicule', async () => {
  const page = await open();
  await obdConnect(page);
  await page.click('.rail-btn[data-go="drive"]');
  await waitSpeed(page, 62);
  eq(clean(await text(page, '#speed-unit')), 'km/h·OBD', 'mention de la source');
  await drive(page, { n: 3, kmh: 64 });                               // le GPS revient : il reprend la main
  await waitSpeed(page, 64);
  eq(clean(await text(page, '#speed-unit')), 'km/h', 'retour au GPS');
});

test('thème : lever et coucher mémorisés, utilisés sans réseau', async () => {
  const H = 3600000;
  const init = (rise, set) => `localStorage.setItem('ravdash.sun', JSON.stringify({ rise: ${rise}, set: ${set}, at: ${Date.now() - 2 * 24 * H} }));`;
  const now = Date.now();
  // il y a deux jours : levé il y a 1 h (modulo 24 h), couché dans 1 h -> jour
  const day = await open({ wxFail: true, init: init(now - 49 * H, now - 47 * H) });
  eq(await day.getAttribute('body', 'data-theme'), 'day', 'jour');
  // il y a deux jours : couché il y a 1 h (modulo 24 h) -> nuit
  const night = await open({ wxFail: true, init: init(now - 60 * H, now - 49 * H) });
  eq(await night.getAttribute('body', 'data-theme'), 'night', 'nuit');
});

test('obd : connexion, valeurs exactes, une seule commande à la fois', async () => {
  const page = await open();
  await obdConnect(page);
  await waitCell(page, 'rpm-val', '^1850$');
  await waitCell(page, 'o-coolant', '^88$');
  await waitCell(page, 'o-volt', '^14,2$');
  await waitCell(page, 'o-fuel', '^57$');
  await waitCell(page, 'o-load', '^41$');
  await waitCell(page, 'o-throttle', '^23$');
  await waitCell(page, 'o-intake', '^27$');
  await waitCell(page, 'o-speed', '^62$');
  await waitCell(page, 'o-cons', '^(4,9|5,0)$', 12000);                     // 9,4 g/s d'air à 62 km/h
  eq(await text(page, '#o-cons-u'), 'L/100', 'unité de consommation');
  const elm = await page.evaluate(() => ({ max: window.__elm.maxInFlight, log: window.__elm.log, opts: window.__elm.requestOptions }));
  eq(elm.max, 1, 'commandes simultanées');
  assert(!elm.log.includes('015E'), 'PID non pris en charge interrogé');
  assert(elm.log.includes('0100') && elm.log.includes('ATE0'), 'initialisation incomplète');
  assert(await page.isVisible('#chip-obd') && await page.locator('#tile-obd').count(), 'indicateurs OBD');
  assert(!page.errors.length, page.errors.join(' | '));
});

test('obd : hybride moteur arrêté, 0 tr/min et consommation nulle', async () => {
  const page = await open();
  await obdConnect(page, () => { Object.assign(window.__elm.car, { rpm: 0, maf: 0, speed: 35 }); });
  await waitCell(page, 'rpm-val', '^0$');
  await waitCell(page, 'o-cons', '^0,0$');
});

test('obd : à l\'arrêt, consommation en L/h', async () => {
  const page = await open();
  await obdConnect(page, () => { Object.assign(window.__elm.car, { rpm: 800, maf: 2.4, speed: 0 }); });
  await waitCell(page, 'o-cons', '^0,8$', 12000);
  eq(await text(page, '#o-cons-u'), 'L/h', 'unité');
});

test('obd : codes défaut (CAN), réponse longue, effacement confirmé', async () => {
  const page = await open();
  await obdConnect(page);
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-code');
  eq((await page.locator('.dtc-code').allTextContents()).join(','), 'P0133,P0301', 'deux codes');
  await page.evaluate(() => { window.__elm.dtcs = ['P0133', 'P0301', 'C1201', 'U0100', 'B1421']; });
  await page.click('#dtc-read');
  await page.waitForFunction(() => document.querySelectorAll('.dtc-code').length === 5, null, { timeout: 8000 });
  eq((await page.locator('.dtc-code').allTextContents()).join(','), 'P0133,P0301,C1201,U0100,B1421', 'cinq codes (réponse en plusieurs trames)');
  await page.click('#dtc-clear');
  assert(await page.isVisible('#sheet-confirm'), 'pas de confirmation avant effacement');
  await page.click('#confirm-no');
  assert(!(await page.evaluate(() => window.__elm.cleared)), 'effacé malgré l\'annulation');
  await page.click('#dtc-clear');
  await page.click('#confirm-yes');
  await page.waitForFunction(() => window.__elm.cleared === true, null, { timeout: 8000 });
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-ok', { timeout: 8000 });
});

test('obd : codes défaut sur ancien protocole (sans octet de comptage)', async () => {
  const page = await open();
  await obdConnect(page, () => { window.__elm.canProtocol = false; window.__elm.multiEcu = false; window.__elm.dtcs = ['P0420', 'P0171']; });
  await waitCell(page, 'rpm-val', '^1850$');
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-code');
  eq((await page.locator('.dtc-code').allTextContents()).join(','), 'P0420,P0171', 'codes');
});

test('obd : aucune réponse puis réponse tardive, sans valeur fausse', async () => {
  const page = await open();
  await obdConnect(page);
  await waitCell(page, 'rpm-val', '^1850$');
  await page.evaluate(() => { window.__elm.dropNext = 2; });
  await page.waitForTimeout(3500);
  await page.evaluate(() => { window.__elm.lateMs = 3200; window.__elm.car.rpm = 2400; window.__elm.car.coolant = 91; });
  await waitCell(page, 'rpm-val', '^2400$', 30000);
  await waitCell(page, 'o-coolant', '^91$', 30000);
  // aucune case ne doit contenir une valeur aberrante issue d'une réponse mal attribuée
  const cells = await page.evaluate(() => ['o-coolant', 'o-load', 'o-throttle', 'o-fuel', 'o-intake', 'o-volt', 'o-speed'].map((id) => document.getElementById(id).textContent));
  eq(cells.map(clean).join('|'), '91|41|23|57|27|14,2|62', 'valeurs après incident');
  eq(await page.evaluate(() => window.__elm.maxInFlight), 1, 'commandes simultanées');
});

test('obd : contact coupé, les valeurs s\'effacent puis reviennent', async () => {
  const page = await open();
  await obdConnect(page);
  await waitCell(page, 'rpm-val', '^1850$');
  await page.evaluate(() => { window.__elm.ignitionOff = true; });
  await waitCell(page, 'rpm-val', '^—$', 12000);
  await page.evaluate(() => { window.__elm.ignitionOff = false; });
  await waitCell(page, 'rpm-val', '^1850$', 12000);
});

test('obd : liaison perdue, reconnexion automatique', async () => {
  const page = await open();
  await obdConnect(page);
  await waitCell(page, 'rpm-val', '^1850$');
  await page.evaluate(() => { window.__elm.car.rpm = 2100; window.__elm.unplug(); });
  await page.waitForFunction(() => document.getElementById('obd-on').hidden, null, { timeout: 4000 });
  await page.waitForFunction(() => !document.getElementById('obd-on').hidden, null, { timeout: 20000 });
  await waitCell(page, 'rpm-val', '^2100$', 8000);
});

test('obd : déconnexion demandée, pas de reconnexion', async () => {
  const page = await open();
  await obdConnect(page);
  await page.click('#obd-disconnect');
  await page.waitForFunction(() => document.getElementById('obd-on').hidden);
  await page.waitForTimeout(2500);
  assert(await page.isVisible('#obd-connect'), 'bouton de connexion absent');
  eq(await page.evaluate(() => window.__elm.connected), false, 'liaison fermée');
});

test('obd : véhicule muet à la connexion, message utile', async () => {
  const page = await open();
  await page.evaluate(() => { window.__elm.ignitionOff = true; });
  await start(page);
  await page.click('.rail-btn[data-go="engine"]');
  await page.click('#obd-connect');
  await page.waitForFunction(() => /contact/i.test(document.getElementById('obd-status').textContent), null, { timeout: 40000 });
  assert(await page.isEnabled('#obd-connect'), 'bouton resté bloqué');
});

test('obd : deux calculateurs répondent dans le désordre, le calculateur moteur est retenu', async () => {
  const page = await open();
  await obdConnect(page, () => { window.__elm.flipEcu = true; });
  await waitCell(page, 'rpm-val', '^1850$');
  // le calculateur hybride annonce 0 tr/min : la valeur ne doit jamais basculer dessus
  const seen = await page.evaluate(() => new Promise((resolve) => {
    const out = new Set(); const el = document.getElementById('rpm-val');
    const t = setInterval(() => out.add(el.textContent.replace(/[^0-9—]/g, '')), 20);
    setTimeout(() => { clearInterval(t); resolve([...out]); }, 1500);
  }));
  eq(seen.join(','), '1850', 'valeurs de régime vues');
  assert((await page.evaluate(() => window.__elm.log)).includes('ATH1'), 'identifiants de calculateur non demandés');
});

test('obd : adaptateur sans identifiants de calculateur, réponse longue lue quand même', async () => {
  const page = await open();
  await obdConnect(page, () => { window.__elm.noHeaders = true; window.__elm.dtcs = ['P0133', 'P0301', 'C1201', 'U0100', 'B1421']; });
  await waitCell(page, 'rpm-val', '^1850$');
  await page.click('#dtc-read');
  await page.waitForFunction(() => document.querySelectorAll('.dtc-code').length === 5, null, { timeout: 8000 });
  eq((await page.locator('.dtc-code').allTextContents()).join(','), 'P0133,P0301,C1201,U0100,B1421', 'cinq codes');
});

test('obd : effacement refusé par le véhicule, pas de faux succès', async () => {
  const page = await open();
  await obdConnect(page, () => { window.__elm.refuseClear = true; });
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-code');
  await page.click('#dtc-clear');
  await page.click('#confirm-yes');
  await page.waitForFunction(() => /refuse/.test(document.getElementById('toast').textContent), null, { timeout: 8000 });
  eq((await page.locator('.dtc-code').allTextContents()).join(','), 'P0133,P0301', 'codes toujours affichés');
});

test('obd : codes en attente et permanents affichés à part', async () => {
  const page = await open();
  await obdConnect(page, () => { Object.assign(window.__elm, { dtcs: [], pendingDtcs: ['P0456'], permanentDtcs: ['P0420'] }); });
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-code');
  const txt = clean(await text(page, '#dtc-list'));
  assert(/Enattentedeconfirmation:P0456/.test(txt) && /Permanents[^:]*:P0420/.test(txt), 'affichage : ' + txt);
});

test('obd : réponse longue incomplète, pas de codes partiels', async () => {
  const page = await open();
  await obdConnect(page, () => { Object.assign(window.__elm, { dtcs: ['P0133', 'P0301', 'C1201', 'U0100', 'B1421'], truncate: true }); });
  await page.click('#dtc-read');
  await page.waitForFunction(() => !/en cours/.test(document.getElementById('dtc-list').textContent), null, { timeout: 15000 });
  assert(/Lecture impossible/.test(await text(page, '#dtc-list')), 'annonce : ' + await text(page, '#dtc-list'));
  eq(await page.locator('.dtc-code').count() + await page.locator('.dtc-ok').count(), 0, 'codes partiels ou faux « aucun code »');
});

test('obd : contact coupé pendant la lecture des codes, pas de « aucun code »', async () => {
  const page = await open();
  await obdConnect(page);
  await page.evaluate(() => { window.__elm.ignitionOff = true; });
  await page.click('#dtc-read');
  await page.waitForFunction(() => /Lecture impossible/.test(document.getElementById('dtc-list').textContent), null, { timeout: 15000 });
  eq(await page.locator('.dtc-ok').count(), 0, 'faux « aucun code »');
});

test('obd : une donnée qui ne répond plus s\'efface au lieu de rester figée', async () => {
  const page = await open();
  await obdConnect(page);
  await waitCell(page, 'o-coolant', '^88$');
  await page.evaluate(() => { window.__elm.supported = window.__elm.supported.filter((p) => p !== 0x05); });
  await waitCell(page, 'o-coolant', '^—$', 15000);
  await waitCell(page, 'rpm-val', '^1850$');
});

for (const prof of [
  { name: 'FFE0 (une seule caractéristique)', s: 'ffe0', n: 'ffe1', w: 'ffe1' },
  { name: '18F0 (Vgate)', s: '18f0', n: '2af0', w: '2af1' },
]) {
  test('obd : adaptateur à service ' + prof.name, async () => {
    const page = await open();
    await obdConnect(page, `(() => { const u = (x) => '0000' + x + '-0000-1000-8000-00805f9b34fb'; window.__elm.profile = { s: u('${prof.s}'), n: u('${prof.n}'), w: u('${prof.w}') }; })()`);
    await waitCell(page, 'rpm-val', '^1850$');
  });
}

test('obd : caractéristique acceptant seulement l\'écriture avec réponse', async () => {
  const page = await open();
  await obdConnect(page, () => { window.__elm.writeProps = { write: true, writeWithoutResponse: false }; });
  await waitCell(page, 'rpm-val', '^1850$');
});

test('obd : sans Bluetooth dans le navigateur, explication au lieu d\'un bouton mort', async () => {
  const page = await open({ noBluetooth: true, init: 'try { delete Navigator.prototype.bluetooth; } catch (e) {}' });
  await start(page);
  await page.click('.rail-btn[data-go="engine"]');
  assert(await page.isDisabled('#obd-connect'), 'bouton actif sans Bluetooth');
  assert((await text(page, '#obd-help')).length > 20, 'explication absente');
});

/* ------------------------------ installation, hors ligne, mise en page ------------------------------ */
test('versions : sw.js et app.js annoncent la même version, fichiers du cache présents', async () => {
  const sw = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const v1 = /const VERSION = '([^']+)'/.exec(sw)[1], v2 = /const VERSION = '([^']+)'/.exec(app)[1];
  eq(v1, v2, 'version');
  const shell = /const SHELL = \[([^\]]+)\]/.exec(sw)[1].match(/'[^']+'/g).map((s) => s.slice(1, -1));
  for (const f of shell) assert(f === './' || fs.existsSync(path.join(ROOT, f)), 'fichier du cache introuvable : ' + f);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
  for (const i of manifest.icons) assert(fs.existsSync(path.join(ROOT, i.src)), 'icône introuvable : ' + i.src);
});

test('hors ligne : l\'app se relance sans réseau', async () => {
  const page = await open({ sw: true });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 10000 });
  await page.ctx.setOffline(true);
  await page.reload({ waitUntil: 'load' });
  await start(page);
  await drive(page, { n: 3, kmh: 44 });
  await waitSpeed(page, 44);
  await page.click('.rail-btn[data-go="engine"]');
  assert(await page.isVisible('#obd-connect'), 'écran moteur incomplet hors ligne');
});

test('mise à jour : une nouvelle publication arrive au lancement suivant, malgré le cache du navigateur', async () => {
  // Copie du site servie comme GitHub Pages (cache de 10 minutes), puis « publication » d'une nouvelle version.
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ravdash-'));
  const files = ['index.html', 'app.css', 'app.js', 'obd.js', 'sw.js', 'manifest.webmanifest'];
  for (const f of files) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  fs.cpSync(path.join(ROOT, 'icons'), path.join(dir, 'icons'), { recursive: true });
  const edit = (f, from, to) => { const t = fs.readFileSync(path.join(dir, f), 'utf8'); assert(t.includes(from), 'texte introuvable dans ' + f); fs.writeFileSync(path.join(dir, f), t.replace(from, to)); };
  const server = await serve(dir, 'max-age=600');
  const ctx = await browser.newContext({ viewport: { width: 844, height: 390 } });
  try {
    const page = await ctx.newPage();
    const url = 'http://127.0.0.1:' + server.address().port + '/index.html';
    await page.goto(url);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 10000 });
    await page.reload();
    eq(await text(page, '#set-ver'), '2.0.0', 'version de départ');
    // nouvelle publication : le code change, et le déploiement inscrit un nouvel identifiant dans sw.js
    edit('app.js', "const VERSION = '2.0.0';", "const VERSION = '2.0.1';");
    edit('sw.js', "const BUILD = 'dev';", "const BUILD = 'abc1234';");
    await page.reload();                                               // lancement 1 : l'ancienne version s'affiche, la nouvelle s'installe
    await until(async () => (await page.evaluate(() => caches.keys())).join() === 'ravdash-2.0.0-abc1234', 'nouvelle version installée, ancienne supprimée');
    assert(/Mise à jour/.test(await text(page, '#toast')), 'mise à jour non annoncée');
    await page.close();                                                // lancement 2 (app rouverte) : la nouvelle version
    const again = await ctx.newPage();
    await again.goto(url);
    eq(await text(again, '#set-ver'), '2.0.1', 'version après mise à jour');
  } finally { await ctx.close(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

const SCREENS = [
  { name: 'telephone-paysage', width: 844, height: 390 }, { name: 'petit-paysage', width: 667, height: 375 },
  { name: 'telephone-portrait', width: 390, height: 844 }, { name: 'petit-portrait', width: 360, height: 640 },
  { name: 'autoradio-1024x600', width: 1024, height: 600 }, { name: 'tablette', width: 1180, height: 820 },
];
for (const vp of SCREENS) {
  test(`mise en page ${vp.name} (${vp.width}×${vp.height})`, async () => {
    for (const theme of ['night', 'day']) {
      const page = await open({ viewport: { width: vp.width, height: vp.height }, init: `localStorage.setItem('ravdash.cfg', JSON.stringify({theme:'${theme}', limit:90, home:'12 rue des Fleurs, Papeete', c1n:'Maman', c1t:'+68987123456'}));` });
      await start(page);
      await drive(page, { n: 70, kmh: 128 });
      await waitSpeed(page, 128);
      await page.click('.rail-btn[data-go="engine"]');
      await page.click('#obd-connect');
      await page.waitForFunction(() => !document.getElementById('obd-on').hidden, null, { timeout: 15000 });
      await waitCell(page, 'o-volt', '^14,2$', 10000);
      for (const view of ['drive', 'trip', 'engine', 'links']) {
        await page.click(`.rail-btn[data-go="${view}"]`);
        await page.waitForTimeout(350);
        const m = await page.evaluate(() => {
          const r = (el) => el.getBoundingClientRect();
          const out = { sw: document.documentElement.scrollWidth, iw: innerWidth, sh: document.documentElement.scrollHeight, ih: innerHeight, issues: [] };
          const stage = r(document.querySelector('.stage'));
          const view = document.querySelector('.view:not([hidden])');
          if (view.scrollWidth > view.clientWidth + 1) out.issues.push('défilement horizontal dans la vue');
          document.querySelectorAll('.rail-btn, .btn-small, .icon-btn, .limit').forEach((b) => {
            const x = r(b); if (x.width && (x.width < 44 || x.height < 44)) out.issues.push('zone tactile trop petite : ' + (b.id || b.textContent.trim()) + ' ' + Math.round(x.width) + '×' + Math.round(x.height));
          });
          if (document.body.dataset.view === 'drive') {
            const sp = r(document.getElementById('speedo')), val = r(document.getElementById('speed-val'));
            if (sp.left < stage.left - 1 || sp.right > stage.right + 1 || sp.top < stage.top - 1 || sp.bottom > stage.bottom + 1) out.issues.push('compteur hors de la zone');
            if (val.left < sp.left || val.right > sp.right) out.issues.push('chiffres plus larges que le compteur');
            if (val.height < Math.min(innerWidth, innerHeight) * 0.24) out.issues.push('chiffres de vitesse trop petits : ' + Math.round(val.height) + ' px');
            document.querySelectorAll('.drive-side .tile:not([hidden])').forEach((t) => {
              const x = r(t);
              if (x.right > stage.right + 1 || x.bottom > stage.bottom + 1) out.issues.push('tuile hors de la zone');
              if (!(x.right <= sp.left + 1 || x.left >= sp.right - 1 || x.bottom <= sp.top + 1 || x.top >= sp.bottom - 1)) out.issues.push('tuile sous le compteur');
            });
          }
          view.querySelectorAll('.c-val, .t-val, .c-label').forEach((el) => { if (el.scrollWidth > el.clientWidth + 1) out.issues.push('texte coupé : ' + el.textContent.trim()); });
          return out;
        });
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${vp.name}-${theme}-${view}.png`) });
        assert(m.sw <= m.iw && m.sh <= m.ih, `${theme}/${view} : la page déborde (${m.sw}×${m.sh} pour ${m.iw}×${m.ih})`);
        assert(!m.issues.length, `${theme}/${view} : ${[...new Set(m.issues)].join(' ; ')}`);
      }
      await page.click('#btn-settings');
      await page.waitForTimeout(200);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${vp.name}-${theme}-reglages.png`) });
      assert(!page.errors.length, page.errors.join(' | '));
      await page.ctx.close();
    }
  });
}

/* ============================== exécution ============================== */
(async () => {
  const server = await serve();
  base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ args: ['--no-sandbox'] });
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  let failed = 0, ran = 0;
  for (const t of tests) {
    if (FILTER && !t.name.toLowerCase().includes(FILTER)) continue;
    ran++;
    const before = browser.contexts().length;
    try { await t.fn(); console.log('  ok   ' + t.name); }
    catch (e) { failed++; console.log('ÉCHEC  ' + t.name + '\n         ' + String(e && e.message || e).split('\n')[0]); }
    for (const c of browser.contexts().slice(before)) await c.close().catch(() => {});
    for (const c of browser.contexts()) await c.close().catch(() => {});
  }
  await browser.close();
  server.close();
  console.log(`\n${ran - failed}/${ran} tests réussis`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
