#!/usr/bin/env node
/* ==========================================================================
   Tests de RAV·Dash dans un vrai navigateur (Chromium via Playwright),
   avec un faux GPS et un faux adaptateur OBD-II.

   Lancer :  node tests/run.js            (tous les tests)
             node tests/run.js obd        (seulement ceux dont le nom contient « obd »)
             PART=1/3 node tests/run.js   (un test sur trois, pour lancer trois processus)
   ========================================================================== */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = process.env.SHOTS_DIR || '';
const FILTER = (process.argv[2] || '').toLowerCase();
// PART=1/3 : ne lance qu'un test sur trois (pour lancer la suite en plusieurs processus).
const PART = /^(\d+)\/(\d+)$/.exec(process.env.PART || '');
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
  // 64 intervalles d'une seconde à 72 km/h = 1 280 m : la seconde du pic est comptée à la vitesse précédente.
  near(await page.evaluate(() => trip.dist), 1280, 20, 'distance (m)');
  assert(await page.evaluate(() => speed.target) <= 80, 'le compteur a suivi le pic');
  near(num(await text(page, '#t-avg')), 72, 2, 'vitesse moyenne');
  eq(clean(await text(page, '#t-max')), '72', 'vitesse maximale (le pic isolé est ignoré)');
  eq(clean(await text(page, '#t-moving')), '1min', 'temps roulé');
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
  eq(await text(page, '#heading-card'), 'N', 'cap affiché en roulant');
  await page.waitForFunction(() => document.getElementById('speed-val').textContent.trim() === '–', null, { timeout: 9000 });
  eq(await page.getAttribute('#chip-gps', 'data-state'), 'wait', 'état GPS');
  eq(await text(page, '#heading-card'), '—', 'cap périmé effacé');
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


/* ------------------------------ cas trouvés par la relecture de la version 2.0 ------------------------------ */
test('gps : à l\'arrêt, une position qui s\'affine ne crée ni vitesse ni distance', async () => {
  const page = await open();
  await start(page);
  const r = await page.evaluate(() => {
    const t0 = Date.now() - 60000, lat = -17.55, lon = -149.56;
    let top = 0;
    window.__gps.fix({ lat: lat + 30 / 111320, lon, t: t0, accuracy: 35, speed: null });      // première position, 30 m à côté
    for (let i = 1; i <= 8; i++) { window.__gps.fix({ lat, lon, t: t0 + i * 1000, accuracy: 5, speed: null }); top = Math.max(top, speed.target); }
    return { dist: trip.dist, top, startedAt: trip.startedAt };
  });
  eq(r.top, 0, 'vitesse visée');
  eq(r.dist, 0, 'distance');
  eq(r.startedAt, 0, 'trajet démarré');
});

test('gps : à la sortie d\'un tunnel, une première position décalée ne donne pas une vitesse aberrante', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 10, kmh: 90, native: false });
  const top = await page.evaluate(() => {
    const s = window.__drive; let top = 0;
    s.t += 30000; s.lat += 750 / 111320;
    window.__gps.fix({ lat: s.lat - 30 / 111320, lon: s.lon, t: s.t, accuracy: 30, speed: null });
    top = Math.max(top, speed.target);
    for (let i = 0; i < 8; i++) { s.t += 1000; s.lat += 25 / 111320; window.__gps.fix({ lat: s.lat, lon: s.lon, t: s.t, accuracy: 5, speed: null }); top = Math.max(top, speed.target); }
    return top;
  });
  assert(top <= 100, 'vitesse visée jusqu\'à ' + Math.round(top) + ' km/h');
  assert(await page.evaluate(() => trip.max) <= 100, 'vitesse maximale faussée');
  near(await page.evaluate(() => speed.target), 90, 3, 'vitesse retrouvée');
});

test('trajet : interruption, première position imprécise au retour, distance tout de même estimée', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 5, kmh: 60 });
  await page.evaluate(() => { const s = window.__drive; s.t += 300000; s.lat += 3000 / 111320; window.__gps.fix({ lat: s.lat, lon: s.lon, t: s.t, accuracy: 60, speed: 16.67, heading: 0 }); });
  await drive(page, { n: 3, kmh: 60 });
  near(await page.evaluate(() => trip.dist), 3117, 60, 'distance (m)');       // 67 + 3 000 + 50
});

test('trajet : positions imprécises mais vitesse connue, la distance n\'est pas comptée deux fois', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 5, kmh: 60 });
  await drive(page, { n: 60, kmh: 60, accuracy: 80 });                       // une minute de positions à ±80 m, vitesse fournie
  await drive(page, { n: 3, kmh: 60 });
  near(await page.evaluate(() => trip.dist), 67 * 16.67, 40, 'distance (m)');
});

test('trajet : un stationnement pendant une interruption ne compte pas comme du temps roulé', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 601, kmh: 60 });                                    // 10 min à 60 km/h
  await page.evaluate(() => { const s = window.__drive; s.t += 2 * 3600000; s.lat += 60 / 111320; window.__gps.fix({ lat: s.lat, lon: s.lon, t: s.t, speed: 0, heading: 0 }); });
  const r = await page.evaluate(() => ({ moving: trip.moving, dist: trip.dist, total: trip.total }));
  near(r.dist, 10060, 30, 'distance (m)');
  assert(r.moving < 10.5 * 60000, 'temps roulé : ' + Math.round(r.moving / 60000) + ' min');
  near(r.total, 2 * 3600000 + 600000, 5000, 'durée totale');
  await page.click('.rail-btn[data-go="trip"]');
  near(num(await text(page, '#t-avg')), 60, 2, 'moyenne');
});

test('trajet : page rechargée pendant une interruption, la distance n\'est pas perdue', async () => {
  const page = await open();
  await start(page);
  const st = await drive(page, { n: 121, kmh: 60 });                         // 2 km
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.reload();
  await start(page);
  await page.evaluate((st) => window.__gps.fix({ lat: st.lat + 5000 / 111320, lon: st.lon, t: st.t + 300000, speed: 16.67, heading: 0 }), st);
  near(await page.evaluate(() => trip.dist), 7000, 80, 'distance (m)');
});

test('trajet : resté ouvert plus de 4 h sans recharger la page, il est rangé à la reprise', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 61, kmh: 72 });
  await page.evaluate(() => { trip.lastT = Date.now() - 5 * 3600 * 1000; });
  await drive(page, { n: 31, kmh: 72 });
  const r = await page.evaluate(() => ({ dist: trip.dist, saved: JSON.parse(localStorage.getItem('ravdash.history')).map((t) => Math.round(t.dist)) }));
  eq(r.saved.length, 1, 'trajets rangés');
  near(r.saved[0], 1200, 25, 'trajet de la veille (m)');
  near(r.dist, 600, 45, 'nouveau trajet (m)');
});

test('trajet : un essai sans rouler n\'allonge pas la durée du trajet suivant', async () => {
  const old = Date.now() - 2 * 24 * 3600 * 1000;
  const page = await open({ init: `localStorage.setItem('ravdash.trip', JSON.stringify({dist:0,moving:0,total:1500000,max:0,startedAt:0,lastT:${old}}));` });
  await start(page);
  await drive(page, { n: 20, kmh: 0 });                                      // à l'arrêt : le trajet n'a pas commencé
  await drive(page, { n: 1, kmh: 25 });
  await drive(page, { n: 60, kmh: 50 });
  const r = await page.evaluate(() => ({ total: trip.total, moving: trip.moving }));
  near(r.total, 61000, 1500, 'durée totale (ms)');
  near(r.moving, 61000, 1500, 'temps roulé (ms)');
});

test('gps : horloge du téléphone recalée en arrière, le compteur reprend après trois positions', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 5, kmh: 72 });
  await page.evaluate(() => { window.__drive.t -= 3600000; });
  await drive(page, { n: 8, kmh: 72 });
  const r = await page.evaluate(() => ({ dist: trip.dist, lastT: gps.last.t, drv: window.__drive.t }));
  eq(r.lastT, r.drv, 'dernière position retenue');
  near(r.dist, 180, 25, 'distance (m)');                                     // 4 intervalles avant, 5 après
});

test('gps : sans vitesse native, une précision qui varie n\'arrête ni le compteur ni la distance', async () => {
  for (const seq of [[5, 5, 18, 18], [8, 8, 8, 20]]) {
    const page = await open();
    await start(page);
    const r = await page.evaluate((seq) => {
      const t0 = Date.now() - 600000, lon = -149.56; let lat = -17.55, zero = 0;
      for (let i = 0; i <= 120; i++) {
        lat += 13.889 / 111320;                                                // 50 km/h
        window.__gps.fix({ lat, lon, t: t0 + i * 1000, accuracy: seq[i % 4], speed: null });
        if (i > 10 && !(speed.target > 40 && speed.target < 60)) zero++;
      }
      return { dist: trip.dist, zero };
    }, seq);
    near(r.dist, 1667, 100, seq + ' : distance (m)');
    eq(r.zero, 0, seq + ' : secondes avec une vitesse fausse');
    await page.ctx.close();
  }
});

test('trajet : positions imprécises puis page rechargée, la distance n\'est pas comptée deux fois', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 121, kmh: 60 });                                      // 2 km précis
  const st = await drive(page, { n: 300, kmh: 60, accuracy: 50 });             // 5 km à ±50 m, vitesse fournie
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.reload();
  await start(page);
  await page.evaluate((st) => window.__gps.fix({ lat: st.lat + 1000 / 111320, lon: st.lon, t: st.t + 60000, speed: 16.67, heading: 0 }), st);
  const r = await page.evaluate(() => ({ dist: trip.dist, moving: trip.moving, total: trip.total }));
  near(r.dist, 8000, 100, 'distance (m)');
  assert(r.moving <= r.total + 1000 && r.total < 500000, 'durées : ' + JSON.stringify(r));
});

test('trajet : départ avec des positions imprécises, le temps roulé ne dépasse pas la durée totale', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 1, kmh: 0, native: false });
  await drive(page, { n: 60, kmh: 30, native: false, accuracy: 60 });
  await drive(page, { n: 1, kmh: 30, native: false });
  const r = await page.evaluate(() => ({ dist: trip.dist, moving: trip.moving, total: trip.total }));
  near(r.dist, 508, 20, 'distance (m)');
  assert(r.moving <= r.total + 1, 'durées : ' + JSON.stringify(r));
});

const COUNT_BEEPS = `window.__osc = 0; (() => { const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
  const make = AC.prototype.createOscillator; AC.prototype.createOscillator = function () { window.__osc++; return make.call(this); }; })();`;

test('alerte de vitesse : un seul signal quand on roule au seuil, silence en arrière-plan, rappel au premier plan', async () => {
  const page = await open({ init: COUNT_BEEPS });
  await start(page);
  await page.click('#limit-btn');
  assert(/de plus de 3 km\/h/.test(await text(page, '#limit-note')), 'la tolérance n\'est pas annoncée : ' + await text(page, '#limit-note'));
  await page.click('#limit-grid button[data-lim="50"]');
  eq(await page.getAttribute('#limit-btn', 'aria-label'), 'Alerte de vitesse : 50 km/h. Modifier', 'libellé du bouton');
  for (let i = 0; i < 30; i++) {                                             // 53,3 / 53,7 km/h : pile au seuil (50 + 3)
    await page.evaluate((v) => { const s = window.__drive || (window.__drive = { lat: -17.55, lon: -149.56, t: Date.now() - 600000 });
      s.t += 1000; s.lat += 15 / 111320; window.__gps.fix({ lat: s.lat, lon: s.lon, t: s.t, speed: v / 3.6, heading: 0 }); }, i % 2 ? 53.7 : 53.3);
    await page.waitForTimeout(110);
  }
  assert(await page.locator('#speedo.is-over').count(), 'alerte absente à 54 pour 50 (+3)');
  eq(await page.evaluate(() => window.__osc), 2, 'oscillateurs créés (2 = un double bip)');
  // en arrière-plan : plus de rappel, même si le délai de 10 s est passé
  await page.evaluate(() => { lastBeep = performance.now() - 20000; });
  await setHidden(page, true);
  await page.waitForTimeout(2300);
  eq(await page.evaluate(() => window.__osc), 2, 'bip en arrière-plan');
  // retour au premier plan, toujours en excès : l'alerte reprend, puis le rappel
  await setHidden(page, false);
  await drive(page, { n: 2, kmh: 60 });
  await page.waitForFunction(() => window.__osc === 4, null, { timeout: 3000 });
  await page.evaluate(() => { lastBeep = performance.now() - 20000; });
  await page.waitForFunction(() => window.__osc === 6, null, { timeout: 3000 });
});

test('alerte de vitesse : une nouvelle limite plus haute arrête l\'alerte aussitôt', async () => {
  const page = await open({ init: COUNT_BEEPS });
  await start(page);
  await page.click('#limit-btn');
  await page.click('#limit-grid button[data-lim="50"]');
  await drive(page, { n: 5, kmh: 62 });
  await waitSpeed(page, 62);
  await page.waitForSelector('#speedo.is-over');
  await page.evaluate(() => document.getElementById('limit-btn').click());     // le panneau clignote : page.click attendrait qu'il soit immobile
  await page.click('#limit-grid button[data-lim="60"]');                       // seuil 63 : 62 est permis
  await drive(page, { n: 2, kmh: 62 });
  await page.waitForFunction(() => !document.getElementById('speedo').classList.contains('is-over'), null, { timeout: 2000 });
  eq(await shown(page), '62', 'vitesse toujours affichée');
});

test('démonstration : l\'historique réel n\'est ni complété ni effacé par la démonstration', async () => {
  const now = Date.now();
  const tripOf = (dist, ago) => ({ dist, moving: dist * 60, total: dist * 70, max: 80, startedAt: now - ago, lastT: now - ago + dist * 70 });
  const page = await open({ init: `if (!localStorage.getItem('ravdash.trip')) {
    localStorage.setItem('ravdash.trip', JSON.stringify(${JSON.stringify({ dist: 2500, moving: 200000, total: 240000, max: 64, startedAt: now - 300000, lastT: now - 60000 })}));
    localStorage.setItem('ravdash.history', JSON.stringify(${JSON.stringify([tripOf(12000, 86400000), tripOf(8000, 172800000)])})); }` });
  await page.click('#demo-btn');
  await page.click('.rail-btn[data-go="trip"]');
  eq(await page.locator('#t-history .h-row').count(), 0, 'trajets réels visibles pendant la démonstration');
  await page.waitForFunction(() => trip.dist > 150, null, { timeout: 30000 });
  await page.click('#t-new');
  await page.click('#confirm-yes');
  eq(await page.locator('#t-history .h-row').count(), 1, 'trajet simulé rangé (dans la démonstration)');
  await page.click('#t-clear');
  await page.click('#confirm-yes');
  await page.click('#btn-settings');
  await page.click('.seg[data-cfg="demo"] button[data-val="off"]');
  await page.click('#sheet-settings [data-close]');
  eq(await page.locator('#t-history .h-row').count(), 2, 'trajets réels de retour');
  eq(await text(page, '#heading-card'), '—', 'cap simulé resté affiché');
  await page.click('#t-new');
  await page.click('#confirm-yes');
  eq(await page.evaluate(() => JSON.parse(localStorage.getItem('ravdash.history')).map((t) => Math.round(t.dist)).join(',')), '2500,12000,8000', 'historique enregistré');
});

test('météo : un relevé de plus d\'une heure n\'est plus affiché ; en panne, la tuile le dit', async () => {
  const page = await open();
  await start(page);
  await drive(page, { n: 2, kmh: 30 });
  await page.waitForFunction(() => !document.getElementById('chip-wx').hidden, null, { timeout: 4000 });
  await page.evaluate(() => { wx.at = Date.now() - 2 * 3600000; wx.retryAt = Date.now() + 3600000; });
  await page.waitForFunction(() => document.getElementById('chip-wx').hidden, null, { timeout: 3000 });
  eq(await text(page, '#wx-big'), '—', 'tuile météo');
  const down = await open({ wxFail: true });
  await start(down);
  await drive(down, { n: 2, kmh: 30 });
  await down.waitForFunction(() => document.getElementById('wx-desc').textContent === 'indisponible', null, { timeout: 4000 });
});

test('raccourcis : numéro contenant « # », numéro sans chiffre', async () => {
  const page = await open();
  await start(page);
  await page.click('#btn-settings');
  await page.fill('#f-c1n', 'Masqué');
  await page.fill('#f-c1t', '#31#87123456');
  await page.fill('#f-c2n', 'Bureau');
  await page.fill('#f-c2t', 'poste');
  await page.click('#sheet-settings [data-close]');
  await page.click('.rail-btn[data-go="links"]');
  eq(await page.getAttribute('#call-grid a.link', 'href'), 'tel:%2331%2387123456', 'lien d\'appel');
  eq(await page.evaluate(() => new URL(document.querySelector('#call-grid a.link').href).pathname), '%2331%2387123456', 'numéro transmis');
  eq(await page.locator('#call-grid .link.is-empty').count(), 1, 'contact sans numéro utilisable');
});

test('accessibilité : l\'accueil et les panneaux retiennent le clavier, Échap ferme, l\'option active est annoncée', async () => {
  const page = await open();
  assert(await page.evaluate(() => document.querySelector('.app').inert), 'app atteignable derrière l\'écran d\'accueil');
  await start(page);
  assert(!(await page.evaluate(() => document.querySelector('.app').inert)), 'app restée inerte');
  eq(await page.getAttribute('.rail-btn[data-go="drive"]', 'aria-current'), 'page', 'écran courant');
  await page.focus('#btn-settings');
  await page.keyboard.press('Enter');
  assert(await page.isVisible('#sheet-settings'), 'réglages non ouverts au clavier');
  assert(await page.evaluate(() => document.querySelector('.app').inert && !!document.activeElement.closest('#sheet-settings')), 'focus resté derrière le panneau');
  eq(await page.getAttribute('.seg[data-cfg="unit"] button[data-val="kmh"]', 'aria-pressed'), 'true', 'option active');
  eq(await page.getAttribute('.seg[data-cfg="unit"] button[data-val="mph"]', 'aria-pressed'), 'false', 'option inactive');
  eq(await page.getAttribute('#sheet-settings', 'role'), 'dialog', 'rôle du panneau');
  await page.keyboard.press('Escape');
  assert(await page.locator('#sheet-settings').isHidden(), 'Échap ne ferme pas');
  eq(await page.evaluate(() => document.activeElement.id), 'btn-settings', 'focus rendu');
  eq(await page.evaluate(() => document.getElementById('chip-gps').tagName), 'BUTTON', 'indicateur GPS');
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
  await page.waitForFunction(() => document.querySelectorAll('.dtc-code').length === 2, null, { timeout: 15000 });   // relecture automatique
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


test('obd : effacement « en cours » (7F 04 78) puis confirmé, ce n\'est pas un refus', async () => {
  for (const reply of ['78+44', '78']) {
    const page = await open();
    await obdConnect(page, `window.__elm.clearReply = '${reply}';`);
    await page.click('#dtc-read');
    await page.waitForSelector('.dtc-code');
    await page.click('#dtc-clear');
    await page.click('#confirm-yes');
    await page.waitForSelector('.dtc-ok', { timeout: 20000 });                // la relecture montre qu'il n'y a plus de code
    assert(!/refus|impossible/i.test(await text(page, '#toast')), reply + ' : annoncé comme un refus : ' + await text(page, '#toast'));
    await page.ctx.close();
  }
});

test('obd : calculateur « occupé » à la lecture des codes : nouvel essai, jamais « aucun code »', async () => {
  const page = await open();
  await obdConnect(page, () => { window.__elm.busy03 = 1; });
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-code', { timeout: 15000 });
  eq((await page.locator('.dtc-code').allTextContents()).join(','), 'P0133,P0301', 'codes lus au second essai');
  await page.evaluate(() => { window.__elm.busy03 = 99; });
  await page.click('#dtc-read');
  await page.waitForFunction(() => /Lecture impossible/.test(document.getElementById('dtc-list').textContent), null, { timeout: 25000 });
  eq(await page.locator('.dtc-ok').count(), 0, 'faux « aucun code »');
});

test('obd : réponse abîmée ou calculateur qui refuse, jamais « aucun code »', async () => {
  const page = await open();
  await obdConnect(page);
  for (const raw of ['7E8 04 43 01 01 33 <DATA ERROR\r7EA 02 43 00', '7EA 02 43 00\rBUFFER FULL', '7E8 21 01 33 03 01 00 00 00\r7EA 02 43 00', '7E8 03 7F 03 21\r7EA 02 43 00', '7E8 03 7F 03 31',
    '7E8 04 43 01 01\r7EA 02 43 00', '7E8 04 43 01 01 3\r7EA 02 43 00']) {
    await page.evaluate((raw) => { window.__elm.rawFor['03'] = raw; }, raw);
    await page.click('#dtc-read');
    await page.waitForFunction(() => !/en cours/.test(document.getElementById('dtc-list').textContent), null, { timeout: 25000 });
    assert(/Lecture impossible/.test(await text(page, '#dtc-list')), raw.replace(/\r/g, ' / ') + ' → ' + await text(page, '#dtc-list'));
  }
});

test('obd : un calculateur refuse, l\'autre donne ses codes : ils sont affichés, et le manque est signalé', async () => {
  const page = await open();
  await obdConnect(page);
  const read = async (raw) => {
    await page.evaluate((raw) => { window.__elm.rawFor['03'] = raw; }, raw);
    await page.click('#dtc-read');
    await page.waitForFunction(() => !/en cours/.test(document.getElementById('dtc-list').textContent), null, { timeout: 25000 });
    return page.evaluate(() => ({ codes: [...document.querySelectorAll('.dtc-code')].map((e) => e.textContent).join(','), warn: document.querySelectorAll('.dtc-warn').length, ok: document.querySelectorAll('.dtc-ok').length }));
  };
  let r = await read('7E8 04 43 01 01 33\r7EA 03 7F 03 31');
  assert(/P0133/.test(r.codes) && r.warn === 1 && !r.ok, 'refus et code : ' + JSON.stringify(r));
  r = await read('7E8 02 43 00\r7EA 03 7F 03 31');
  assert(!r.ok && r.warn === 1, 'refus sans code : ' + JSON.stringify(r));
  r = await read('7E8 04 43 01 01 33\r7EA 03 7F 03 11');
  assert(/P0133/.test(r.codes) && !r.warn, 'mode absent du second calculateur : ' + JSON.stringify(r));
});

test('obd : sans identifiants, « en préparation » suivi de la réponse : code lu du premier coup', async () => {
  const page = await open();
  await obdConnect(page, () => { Object.assign(window.__elm, { noHeaders: true, multiEcu: false }); window.__elm.rawFor['03'] = '7F 03 78\r43 01 01 33'; });
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-code', { timeout: 15000 });
  assert(/P0133/.test(await text(page, '#dtc-list')), await text(page, '#dtc-list'));
});

test('obd : ancien protocole, contact coupé : « NO DATA » n\'est pas « aucun code »', async () => {
  const page = await open();
  await obdConnect(page, () => { Object.assign(window.__elm, { canProtocol: false, dtcs: [], pendingDtcs: [], permanentDtcs: [] }); });
  await page.evaluate(() => { ['03', '07', '0A'].forEach((c) => { window.__elm.rawFor[c] = 'NO DATA'; }); });
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-ok', { timeout: 15000 });                 // le véhicule est là : pas de réponse = pas de code
  await page.evaluate(() => { window.__elm.ignitionOff = true; });
  await page.click('#dtc-read');
  await page.waitForFunction(() => /Lecture impossible/.test(document.getElementById('dtc-list').textContent), null, { timeout: 25000 });
});

test('obd : effacement confirmé, un calculateur secondaire sans ce mode : pas annoncé comme un refus', async () => {
  const page = await open();
  await obdConnect(page, () => { window.__elm.rawFor['04'] = '7E8 01 44\r7EA 03 7F 04 11'; });
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-code');
  await page.click('#dtc-clear');
  await page.click('#confirm-yes');
  await page.waitForFunction(() => /Codes effacés/.test(document.getElementById('toast').textContent), null, { timeout: 8000 });
});

test('obd : le mauvais calculateur a répondu le premier : la valeur du moteur s\'affiche dès qu\'elle arrive', async () => {
  const page = await open();
  await obdConnect(page, () => { window.__elm.rawFor['010C'] = '7EA 04 41 0C 00 00'; });
  await waitCell(page, 'rpm-val', '^0$');
  await page.evaluate(() => { window.__elm.rawFor['010C'] = '7E8 04 41 0C 1C E8\r7EA 04 41 0C 00 00'; });
  await waitCell(page, 'rpm-val', '^1850$', 3000);
});

test('obd : deux réinitialisations rapprochées de l\'adaptateur, les données reviennent vite', async () => {
  const page = await open();
  await obdConnect(page);
  await waitCell(page, 'rpm-val', '^1850$');
  for (const rpm of [2300, 2600]) {
    await page.evaluate((rpm) => { window.__elm.selfReset(); window.__elm.car.rpm = rpm; }, rpm);
    await waitCell(page, 'rpm-val', '^' + rpm + '$', 20000);
  }
});

test('obd : codes en attente illisibles : signalé, pas de « aucun code » ; mode absent : pas d\'alerte', async () => {
  const page = await open();
  await obdConnect(page, () => { Object.assign(window.__elm, { dtcs: [], mode07: 'canerror' }); });
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-warn', { timeout: 15000 });
  eq(await page.locator('.dtc-ok').count(), 0, 'faux « aucun code »');
  assert(/en attente/.test(await text(page, '.dtc-warn')), 'message : ' + await text(page, '.dtc-warn'));
  await page.evaluate(() => { window.__elm.mode07 = 'unsupported'; });
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-ok', { timeout: 15000 });
  eq(await page.locator('.dtc-warn').count(), 0, 'alerte pour un mode simplement absent');
});

test('obd : adaptateur qui ne répond plus, liaison ouverte : la vitesse périmée ne revient pas au compteur', async () => {
  const page = await open();
  await obdConnect(page);
  await page.click('.rail-btn[data-go="drive"]');
  await waitSpeed(page, 62);
  await page.evaluate(() => { window.__elm.dropNext = 1e9; window.__elm.car.speed = 0; });
  await page.waitForFunction(() => document.getElementById('speed-val').textContent.trim() === '–', null, { timeout: 12000 });
  const seen = await page.evaluate(() => new Promise((resolve) => {
    const out = new Set(), sp = document.getElementById('speed-val'), rpm = document.getElementById('d-rpm');
    const t = setInterval(() => out.add(sp.textContent.trim() + '|' + rpm.textContent.trim()), 100);
    setTimeout(() => { clearInterval(t); resolve([...out]); }, 26000);
  }));
  eq(seen.join(' '), '–|—', 'valeurs vues pendant 26 s');
  eq(await page.getAttribute('#chip-obd', 'data-state'), 'wait', 'voyant OBD');
});

test('obd : contact coupé, voyant orange et cases grisées ; contact remis, voyant vert', async () => {
  const page = await open();
  await obdConnect(page);
  await waitCell(page, 'o-coolant', '^88$');
  eq(await page.getAttribute('#chip-obd', 'data-state'), 'ok', 'voyant en marche');
  await page.evaluate(() => { window.__elm.ignitionOff = true; });
  await page.waitForFunction(() => document.getElementById('chip-obd').dataset.state === 'wait', null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll('.eng-grid .cell.is-na').length === 8, null, { timeout: 30000 });
  await page.evaluate(() => { window.__elm.ignitionOff = false; });
  await page.waitForFunction(() => document.getElementById('chip-obd').dataset.state === 'ok', null, { timeout: 15000 });
});

test('obd : sans identifiants, le second calculateur répond au milieu d\'une réponse longue', async () => {
  const page = await open();
  await obdConnect(page, () => { Object.assign(window.__elm, { noHeaders: true, interleave: true, dtcs: ['P0133', 'P0301', 'C1201', 'U0100', 'B1421'] }); });
  await page.click('#dtc-read');
  await page.waitForFunction(() => document.querySelectorAll('.dtc-code').length === 5, null, { timeout: 15000 });
  eq((await page.locator('.dtc-code').allTextContents()).join(','), 'P0133,P0301,C1201,U0100,B1421', 'cinq codes');
});

test('obd : écho impossible à couper, contact coupé : pas de fausse connexion', async () => {
  const page = await open();
  await page.evaluate(() => { Object.assign(window.__elm, { ignoreE0: true, ignitionOff: true }); });
  await start(page);
  await page.click('.rail-btn[data-go="engine"]');
  await page.click('#obd-connect');
  await page.waitForFunction(() => /contact/i.test(document.getElementById('obd-status').textContent), null, { timeout: 40000 });
  eq(await page.evaluate(() => OBD.state), 'off', 'état');
  // contact mis : avec l'écho, les valeurs et les codes sont lus correctement
  await page.evaluate(() => { window.__elm.ignitionOff = false; });
  await page.click('#obd-connect');
  await page.waitForFunction(() => !document.getElementById('obd-on').hidden, null, { timeout: 15000 });
  await waitCell(page, 'rpm-val', '^1850$');
  await page.click('#dtc-read');
  await page.waitForSelector('.dtc-code', { timeout: 15000 });
  eq((await page.locator('.dtc-code').allTextContents()).join(','), 'P0133,P0301', 'codes');
});

test('obd : adaptateur qui se réinitialise en route, les réglages sont refaits', async () => {
  const page = await open();
  await obdConnect(page);
  await waitCell(page, 'rpm-val', '^1850$');
  await page.evaluate(() => { window.__elm.selfReset(); window.__elm.car.rpm = 2300; });
  await waitCell(page, 'rpm-val', '^2300$', 20000);
  assert((await page.evaluate(() => window.__elm.log.filter((c) => c === 'ATZ').length)) >= 2, 'adaptateur non réinitialisé');
});

test('obd : appareil Bluetooth qui n\'est pas un adaptateur ELM327, message rapide et juste', async () => {
  const page = await open();
  await page.evaluate(() => { window.__elm.dropNext = 1e9; });
  await start(page);
  await page.click('.rail-btn[data-go="engine"]');
  await page.click('#obd-connect');
  await page.waitForFunction(() => /ne répond pas comme un adaptateur/.test(document.getElementById('obd-status').textContent), null, { timeout: 15000 });
  assert(await page.isEnabled('#obd-connect'), 'bouton resté bloqué');
});

test('obd : déconnexion pendant l\'établissement de la liaison, rien ne reste bloqué', async () => {
  const page = await open();
  await page.evaluate(() => { window.__elm.connectMs = 1500; });
  await start(page);
  await page.click('.rail-btn[data-go="engine"]');
  await page.click('#obd-connect');
  await page.waitForTimeout(300);
  await page.evaluate(() => OBD.disconnect());
  await page.waitForTimeout(3000);
  eq(await page.evaluate(() => OBD.state), 'off', 'état');
  assert(await page.isEnabled('#obd-connect'), 'bouton resté bloqué');
  eq(await page.evaluate(() => window.__elm.connected), false, 'liaison laissée ouverte');
  assert(!(await page.evaluate(() => window.__elm.log.length)), 'commandes envoyées après la déconnexion');
});

test('obd : liaison coupée pendant la recherche des services, message juste', async () => {
  const page = await open();
  await page.evaluate(() => { window.__elm.dropOnDiscovery = true; });
  await start(page);
  await page.click('.rail-btn[data-go="engine"]');
  await page.click('#obd-connect');
  await page.waitForFunction(() => document.getElementById('obd-status').textContent.length > 0 && OBD.state === 'off', null, { timeout: 15000 });
  assert(/coupée/.test(await text(page, '#obd-status')), 'message : ' + await text(page, '#obd-status'));
});

test('obd : le calculateur moteur manque dans une réponse, la valeur ne bascule pas sur un autre', async () => {
  const page = await open();
  await obdConnect(page);
  await waitCell(page, 'rpm-val', '^1850$');
  await page.evaluate(() => { window.__elm.rawFor['010C'] = '7EA 04 41 0C 00 00'; });
  const seen = await page.evaluate(() => new Promise((resolve) => {
    const out = new Set(); const el = document.getElementById('rpm-val');
    const t = setInterval(() => out.add(el.textContent.replace(/[^0-9—]/g, '')), 20);
    setTimeout(() => { clearInterval(t); resolve([...out]); }, 1200);
  }));
  assert(!seen.includes('0'), 'régime du mauvais calculateur affiché : ' + seen.join(','));
  await page.evaluate(() => { delete window.__elm.rawFor['010C']; });
  await waitCell(page, 'rpm-val', '^1850$');
});

test('obd : après déconnexion, aucune valeur de la session précédente ne subsiste', async () => {
  const page = await open();
  await obdConnect(page);
  await waitCell(page, 'rpm-val', '^1850$');
  await page.click('#obd-disconnect');
  await page.waitForFunction(() => document.getElementById('obd-on').hidden);
  eq(await page.evaluate(() => Object.keys(OBD.values).length), 0, 'valeurs conservées');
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
    const ver = /const VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8'))[1];
    eq(await text(page, '#set-ver'), ver, 'version de départ');
    // nouvelle publication : le code change, et le déploiement inscrit un nouvel identifiant dans sw.js
    edit('app.js', `const VERSION = '${ver}';`, "const VERSION = '9.9.9';");
    edit('sw.js', "const BUILD = 'dev';", "const BUILD = 'abc1234';");
    await page.reload();                                               // lancement 1 : l'ancienne version s'affiche, la nouvelle s'installe
    await until(async () => (await page.evaluate(() => caches.keys())).join() === 'ravdash-' + ver + '-abc1234', 'nouvelle version installée, ancienne supprimée');
    assert(/Mise à jour/.test(await text(page, '#toast')), 'mise à jour non annoncée');
    await page.close();                                                // lancement 2 (app rouverte) : la nouvelle version
    const again = await ctx.newPage();
    await again.goto(url);
    eq(await text(again, '#set-ver'), '9.9.9', 'version après mise à jour');
  } finally { await ctx.close(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

const SCREENS = [
  { name: 'telephone-paysage', width: 844, height: 390 }, { name: 'petit-paysage', width: 667, height: 375 },
  { name: 'telephone-portrait', width: 390, height: 844 }, { name: 'petit-portrait', width: 360, height: 640 },
  { name: 'autoradio-1024x600', width: 1024, height: 600 }, { name: 'tablette', width: 1180, height: 820 },
];
/* Sans adaptateur OBD (le cas de la plupart des trajets), avec historique, météo et message à l'écran. */
const SCREENS_PLAIN = [
  { name: 'petit-portrait', width: 360, height: 640 }, { name: 'tres-petit-portrait', width: 320, height: 568 },
  { name: 'telephone-portrait', width: 390, height: 844 }, { name: 'telephone-paysage', width: 844, height: 390 },
  { name: 'mini-paysage', width: 568, height: 320 }, { name: 'petit-paysage', width: 640, height: 360 },
  { name: 'paysage-bas', width: 800, height: 360 }, { name: 'paysage-tres-bas', width: 800, height: 280 },
];
test('affichage tête haute en thème jour : le message d\'entrée est lisible', async () => {
  const page = await open({ init: "localStorage.setItem('ravdash.cfg', JSON.stringify({theme:'day'}));" });
  await start(page);
  await page.evaluate(() => setHud(true));
  const lum = await page.evaluate(() => { const c = getComputedStyle(document.getElementById('toast')); return [c.color, c.backgroundColor].map((v) => v.match(/\d+/g).slice(0, 3).reduce((a, x) => a + Number(x), 0) / 3); });
  assert(lum[0] - lum[1] > 150, 'texte et fond trop proches : ' + lum.join(' / '));
});

test('raccourcis : colonnes selon la largeur, noms jamais coupés au milieu d\'un mot', async () => {
  for (const [w, h, cols] of [[360, 640, 2], [844, 390, 4], [1024, 600, 4], [1180, 820, 4]]) {
    const page = await open({ viewport: { width: w, height: h } });
    await start(page);
    await page.click('.rail-btn[data-go="links"]');
    eq(await page.evaluate(() => getComputedStyle(document.querySelector('.links-grid')).gridTemplateColumns.split(' ').length), cols, `colonnes à ${w}×${h}`);
    await page.ctx.close();
  }
});

for (const vp of SCREENS_PLAIN) {
  test(`mise en page sans OBD ${vp.name} (${vp.width}×${vp.height})`, async () => {
    const now = Date.now();
    const old = (dist, ago) => ({ dist, moving: dist * 60, total: dist * 70, max: 118, startedAt: now - ago, lastT: now - ago + dist * 70 });
    for (const theme of ['night', 'day']) {
      const page = await open({ viewport: { width: vp.width, height: vp.height }, init: `
        localStorage.setItem('ravdash.cfg', JSON.stringify({theme:'${theme}', limit:110, home:'12 rue des Fleurs, Papeete', c1n:'Maman', c1t:'+68987123456'}));
        localStorage.setItem('ravdash.history', JSON.stringify(${JSON.stringify([old(123400, 86400000), old(8200, 3 * 86400000)])}));` });
      await start(page);
      await drive(page, { n: 70, kmh: 128 });
      await waitSpeed(page, 128);
      await page.waitForFunction(() => document.getElementById('wx-big').textContent.trim() !== '—', null, { timeout: 4000 });
      await page.evaluate(() => toast('Position approximative : autorise la « position exacte » pour ce site dans les réglages de localisation du téléphone.', 60000));
      await page.waitForTimeout(350);
      const issues = [];
      const add = (view, list) => list.forEach((x) => issues.push(`${theme}/${view} : ${x}`));
      add('conduite', await page.evaluate(() => {
        const r = (el) => el.getBoundingClientRect(), out = [];
        const hit = (a, b) => !(a.right <= b.left + 0.5 || a.left >= b.right - 0.5 || a.bottom <= b.top + 0.5 || a.top >= b.bottom - 0.5);
        document.querySelectorAll('.drive-side .tile:not([hidden]) .t-val, .drive-side .tile:not([hidden]) .t-sub, .drive-side .tile:not([hidden]) .t-label').forEach((el) => {
          if (el.scrollWidth > el.clientWidth + 1) out.push('texte coupé : « ' + el.textContent.trim() + ' »');
        });
        const kids = [...document.querySelectorAll('.status > *, .st-chips > .chip:not([hidden])')].filter((el) => !el.classList.contains('st-chips') && r(el).width);
        kids.forEach((a, i) => kids.slice(i + 1).forEach((b) => { if (hit(r(a), r(b))) out.push('bandeau : « ' + a.textContent.trim() + ' » chevauche « ' + b.textContent.trim() + ' »'); }));
        const clock = document.getElementById('clock');
        if (clock.scrollWidth > clock.clientWidth + 1 || r(clock).right > innerWidth) out.push('heure coupée');
        document.querySelectorAll('.rail-btn').forEach((b) => { const x = r(b); if (x.bottom > innerHeight + 0.5 || x.right > innerWidth + 0.5 || x.height < 44 || x.width < 44) out.push('bouton « ' + b.textContent.trim() + ' » hors écran ou trop petit'); });
        const t = r(document.getElementById('toast'));
        if (t.left < 0 || t.right > innerWidth || t.top < 0 || t.bottom > innerHeight) out.push('message hors écran');
        if (hit(t, r(document.getElementById('speed-val')))) out.push('le message recouvre la vitesse');
        return out;
      }));
      await page.evaluate(() => { document.getElementById('toast').hidden = true; });
      await page.click('.rail-btn[data-go="trip"]');
      await page.waitForTimeout(250);
      add('trajet', await page.evaluate(() => {
        const r = (el) => el.getBoundingClientRect(), out = [];
        document.querySelectorAll('#t-history .h-row').forEach((row) => {
          const cells = [...row.children];
          cells.forEach((el) => { if (el.scrollWidth > el.clientWidth + 1) out.push('historique coupé : « ' + el.textContent.trim() + ' »'); });
          cells.forEach((a, i) => cells.slice(i + 1).forEach((b) => { const x = r(a), y = r(b);
            if (!(x.right <= y.left + 0.5 || x.left >= y.right - 0.5 || x.bottom <= y.top + 0.5 || x.top >= y.bottom - 0.5)) out.push('historique : textes superposés'); }));
        });
        if (!document.querySelectorAll('#t-history .h-row').length) out.push('historique absent');
        return out;
      }));
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `sans-obd-${vp.name}-${theme}-trajet.png`) });
      await page.click('.rail-btn[data-go="links"]');
      await page.waitForTimeout(250);
      add('raccourcis', await page.evaluate(() => {
        const out = [];
        document.querySelectorAll('.link .l-txt').forEach((el) => {
          const name = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
          if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) out.push('raccourci coupé : « ' + name + ' »');
        });
        const v = document.querySelector('.view:not([hidden])');
        if (v.scrollWidth > v.clientWidth + 1) out.push('défilement horizontal');
        return out;
      }));
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `sans-obd-${vp.name}-${theme}-raccourcis.png`) });
      await page.click('#btn-settings');
      await page.waitForTimeout(250);
      add('réglages', await page.evaluate(() => {
        const r = (el) => el.getBoundingClientRect(), out = [];
        const card = r(document.querySelector('#sheet-settings .sheet-card'));
        document.querySelectorAll('#sheet-settings .row').forEach((row) => {
          const label = row.querySelector(':scope > span'), ctl = row.querySelector(':scope > .seg, :scope > .btn-small');
          if (ctl && (r(ctl).right > card.right + 0.5 || r(ctl).left < card.left - 0.5)) out.push('réglage hors du panneau : « ' + (label ? label.textContent.trim() : '') + ' »');
          if (label && ctl && r(label).width < 60 && r(label).top < r(ctl).bottom && r(label).bottom > r(ctl).top) out.push('libellé écrasé : « ' + label.textContent.trim() + ' »');
          row.querySelectorAll('.seg button').forEach((b) => { if (r(b).width < 44 || r(b).height < 44) out.push('option trop petite : « ' + b.textContent.trim() + ' »'); });
        });
        if (document.documentElement.scrollWidth > innerWidth) out.push('la page déborde');
        return out;
      }));
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `sans-obd-${vp.name}-${theme}-reglages.png`) });
      await page.click('#sheet-settings [data-close]');
      await page.click('.rail-btn[data-go="drive"]');
      await page.evaluate(() => toast('Position approximative : autorise la « position exacte » pour ce site dans les réglages de localisation du téléphone.', 60000));
      await page.waitForTimeout(300);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `sans-obd-${vp.name}-${theme}-conduite.png`) });
      assert(!issues.length, [...new Set(issues)].join(' ; '));
      assert(!page.errors.length, page.errors.join(' | '));
      await page.ctx.close();
    }
  });
}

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
  const chosen = tests.filter((t) => !FILTER || t.name.toLowerCase().includes(FILTER))
    .filter((t, i) => !PART || i % Number(PART[2]) === Number(PART[1]) - 1);
  for (const t of chosen) {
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
