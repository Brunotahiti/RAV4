/* ==========================================================================
   RAV·Dash — application
   Compteur GPS, alerte de vitesse, ordinateur de trajet avec historique,
   météo et thème jour/nuit, données moteur (module obd.js), raccourcis.
   Aucune dépendance, aucun serveur : tout reste sur le téléphone.
   ========================================================================== */
'use strict';

const VERSION = '2.1.0';

let started = false;                 // devient vrai quand l'utilisateur a touché « Démarrer »

/* ------------------------------------------------------------------ outils */
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const KM_PER_MI = 1.609344;
const CARDINALS = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
const cardinal = (deg) => CARDINALS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
const fr = (n, digits = 0) => n.toLocaleString('fr-FR', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* Distance en mètres entre deux points (formule de Haversine). */
function haversine(a, b) {
  const R = 6371008.8, k = Math.PI / 180;
  const dLat = (b.lat - a.lat) * k, dLon = (b.lon - a.lon) * k;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * k) * Math.cos(b.lat * k) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/* Durée lisible d'un coup d'œil, la même partout : « 12 min », « 1 h 05 ». */
function fmtDuration(ms) {
  const min = Math.floor(Math.max(0, ms) / 60000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
}

let toastTimer = 0;
function toast(msg, ms = 3200) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* ------------------------------------------------------------------ stockage */
const store = {
  get(key, fallback) { try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; } catch (e) { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* stockage indisponible */ } },
};

/* ------------------------------------------------------------------ réglages */
const CHOICES = {
  unit: ['kmh', 'mph'], theme: ['auto', 'day', 'night'], wake: ['on', 'off'], beep: ['on', 'off'],
  tol: ['0', '3', '5', '10'], nav: ['gmaps', 'waze', 'apple'],
};
const DEFAULTS = { unit: 'kmh', theme: 'auto', wake: 'on', beep: 'on', tol: '3', nav: 'gmaps', limit: 0,
  home: '', work: '', c1n: '', c1t: '', c2n: '', c2t: '' };
const cfg = { ...DEFAULTS };
{
  const saved = store.get('ravdash.cfg', {});
  for (const k of Object.keys(DEFAULTS)) {
    const v = saved && saved[k];
    if (k in CHOICES) { if (CHOICES[k].includes(v)) cfg[k] = v; }
    else if (k === 'limit') { if (Number.isFinite(v) && v >= 0 && v <= 300) cfg.limit = v; }
    else if (typeof v === 'string') cfg[k] = v.slice(0, 200);
  }
}
const saveCfg = () => store.set('ravdash.cfg', cfg);

const isMph = () => cfg.unit === 'mph';
const speedOut = (kmh) => (isMph() ? kmh / KM_PER_MI : kmh);          // km/h -> unité affichée
const distOut = (m) => (isMph() ? m / 1000 / KM_PER_MI : m / 1000);    // m -> km ou mi
const speedUnit = () => (isMph() ? 'mph' : 'km/h');
const distUnit = () => (isMph() ? 'mi' : 'km');

/* ------------------------------------------------------------------ trajet */
const newTrip = () => ({ dist: 0, moving: 0, total: 0, max: 0, startedAt: 0, lastT: 0 });
const validTrip = (t) => t && ['dist', 'moving', 'total', 'max', 'startedAt', 'lastT'].every((k) => Number.isFinite(t[k]) && t[k] >= 0);
let trip = newTrip();
let history = [];
let demoOn = false;
let realTrip = null, realHistory = null;   // trajet et historique réels mis de côté pendant la démonstration
const TRIP_IDLE_MS = 4 * 3600 * 1000;      // un trajet laissé plus longtemps est rangé tout seul

function loadTrip() {
  const t = store.get('ravdash.trip', null);
  trip = validTrip(t) ? { ...newTrip(), ...t } : newTrip();
  const h = store.get('ravdash.history', []);
  history = Array.isArray(h) ? h.filter(validTrip).slice(0, 30) : [];
  expireTrip();
}
/* Trajet resté sans nouvelle position depuis plus de 4 h : on le range et on repart de zéro.
   Vérifié au lancement, au retour au premier plan et à chaque position (l'app peut rester
   en mémoire d'un jour sur l'autre). */
function expireTrip() {
  if (demoOn || !trip.lastT || Date.now() - trip.lastT <= TRIP_IDLE_MS) return;
  archiveTrip();
  renderTrip();
  if (!$('view-trip').hidden) renderHistory();
}
let lastSave = 0;
function saveTrip(force) {
  if (demoOn) return;
  const now = Date.now();
  if (!force && now - lastSave < 5000) return;
  lastSave = now;
  store.set('ravdash.trip', trip);
  // Dernière position fiable du trajet en cours : si le téléphone ferme la page pendant qu'on
  // est sur une autre app, la distance parcourue entre-temps pourra quand même être estimée.
  const a = gps.anchor;
  store.set('ravdash.pos', trip.dist > 0 && a ? { lat: a.lat, lon: a.lon, t: a.t, dist: a.dist, last: gps.last ? gps.last.t : a.t } : null);
}
function archiveTrip() {
  if (trip.dist >= 100) {
    history.unshift({ ...trip });
    history = history.slice(0, 30);
    if (!demoOn) store.set('ravdash.history', history);
  }
  trip = newTrip();
  gps.anchor = null; gps.unc = 0; gps.gap = 0;                       // le nouveau trajet part de la prochaine position
  saveTrip(true);
}

function renderTrip() {
  const avg = trip.moving > 0 ? (trip.dist / 1000) / (trip.moving / 3600000) : 0;
  const d = distOut(trip.dist);
  $('t-dist').textContent = fr(d, d < 100 ? 1 : 0);
  $('t-dist-u').textContent = distUnit();
  $('t-moving').textContent = fmtDuration(trip.moving);
  $('t-total').textContent = fmtDuration(trip.total);
  $('t-avg').textContent = fr(speedOut(avg));
  $('t-max').textContent = fr(speedOut(trip.max));
  $('d-dist').textContent = fr(d, d < 100 ? 1 : 0);
  $('d-dist-u').textContent = distUnit();
  $('d-time').textContent = fmtDuration(trip.moving);
  document.querySelectorAll('.u-speed').forEach((el) => { el.textContent = speedUnit(); });
}

function renderHistory() {
  const box = $('t-history');
  if (!history.length) { box.innerHTML = '<p class="muted">Aucun trajet enregistré pour l\'instant.</p>'; return; }
  const rows = history.map((t) => {
    const when = new Date(t.startedAt || t.lastT).toLocaleString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const avg = t.moving > 0 ? (t.dist / 1000) / (t.moving / 3600000) : 0;
    return `<div class="h-row"><span>${escapeHtml(when)}</span><span><b>${fr(distOut(t.dist), 1)}</b> ${distUnit()}</span>`
         + `<span>${fmtDuration(t.moving)}</span><span>${fr(speedOut(avg))} ${speedUnit()}</span></div>`;
  });
  box.innerHTML = rows.join('') + '<button id="t-clear" class="btn-line">Effacer l\'historique</button>';
  $('t-clear').addEventListener('click', async () => {
    if (!(await ask('Effacer l\'historique ?', 'Les trajets précédents seront supprimés de ce téléphone.', 'Effacer'))) return;
    history = []; if (!demoOn) store.set('ravdash.history', history); renderHistory();
  });
}

/* ------------------------------------------------------------------ GPS */
const GOOD_ACC = 35;                 // précision (m) en dessous de laquelle une position est fiable
const gps = { watch: null, last: null, trail: [], prevKmh: null, recent: [], lastSpeedAt: 0, lastFixAt: 0,
  live: false, rejects: 0, prevAt: 0, streak: 0, old: 0, coarseTold: false, state: 'wait',
  anchor: null,                      // dernière position fiable, avec la distance du trajet à cet instant
  unc: 0,                            // secondes écoulées depuis l'ancre sans distance comptée
  gap: 0 };                          // dont : secondes d'interruption (pas de position du tout)
const speed = { target: 0, shown: 0, known: false, drawn: null, src: 'gps', obdAt: 0 };

function setGps(state, text) {
  gps.state = state;
  $('chip-gps').dataset.state = state;
  $('gps-txt').textContent = text;
}

function resetTrack() {
  gps.last = null; gps.trail = []; gps.prevKmh = null; gps.recent = []; gps.rejects = 0; gps.streak = 0; gps.old = 0;
  gps.anchor = null; gps.unc = 0; gps.gap = 0;
}
function clearHeading() { $('heading-card').textContent = '—'; $('heading-deg').textContent = ''; }

function onFix(pos) {
  const c = pos && pos.coords;
  if (!c || !Number.isFinite(c.latitude) || !Number.isFinite(c.longitude)) return;
  expireTrip();
  let t = Number(pos.timestamp);
  if (!Number.isFinite(t) || t <= 0) t = Date.now();
  const acc = Number.isFinite(c.accuracy) ? c.accuracy : 9999;
  const fix = { lat: c.latitude, lon: c.longitude, t, acc };
  let prev = gps.last;
  if (prev && t === prev.t) return;                                  // doublon
  if (prev && t < prev.t) {
    // Position plus ancienne : ignorée. Trois de suite : l'horloge du téléphone a été recalée
    // en arrière, on repart de cette position.
    if (++gps.old < 3) return;
    resetTrack(); prev = null;
  }
  gps.old = 0;
  const dt = prev ? (t - prev.t) / 1000 : 0;
  const good = acc <= GOOD_ACC;

  /* Vitesse : celle du GPS quand elle est fournie (effet Doppler, très fiable),
     sinon calculée sur les dernières secondes de déplacement. */
  const native = Number.isFinite(c.speed) && c.speed >= 0 ? c.speed * 3.6 : null;
  let kmh = native;
  if (kmh == null && good) {
    if (!gps.trail.some((f) => t - f.t <= 4000)) { gps.streak = 0; gps.recent = []; }   // après une coupure, on repart de zéro
    gps.trail = gps.trail.filter((f) => t - f.t <= 4000);
    const first = gps.trail[0];
    let ref = first;
    for (const f of gps.trail) if (t - f.t >= 1500) ref = f;      // la plus récente vieille d'au moins 1,5 s
    if (ref && t - ref.t >= 800) {
      // Déplacement net sur toute la fenêtre (jusqu'à 4 s) : s'il reste dans le bruit du GPS, on est
      // à l'arrêt. Quand la précision vient de changer (la position « s'affine »), le décalage peut
      // atteindre la précision entière. Il faut deux mesures de suite pour repartir. Contrepartie :
      // sans vitesse fournie par le GPS, on lit 0 en dessous d'environ 6 km/h.
      const worst = Math.max(first.acc, acc);
      const moving = haversine(first, fix) >= Math.max(6, Math.abs(first.acc - acc) > 8 ? worst : worst * 0.5);
      gps.streak = moving ? gps.streak + 1 : 0;
      if (gps.streak >= 2) {
        let r = null;                                                // point de précision comparable, le plus récent vieux d'au moins 1,5 s
        for (const f of gps.trail) if (Math.abs(f.acc - acc) <= 8 && t - f.t >= 800 && (!r || t - f.t >= 1500)) r = f;
        kmh = r ? (haversine(r, fix) / ((t - r.t) / 1000)) * 3.6 : null;
      }
      else if (gps.streak === 0) kmh = 0;                            // (1 : peut-être un départ, on attend la mesure suivante)
    }
  }
  gps.trail = gps.trail.filter((f) => t - f.t <= 4000);
  if (good) gps.trail.push(fix);
  if (kmh != null) kmh = kmh < 1.5 ? 0 : Math.min(kmh, 300);
  // Vitesse qui bondit d'un coup (saut de position, mesure aberrante) : on l'écarte, deux fois de
  // suite au plus, et on compte la distance de cette seconde à la vitesse précédente.
  let held = null;
  if (kmh != null && gps.prevKmh != null && kmh - gps.prevKmh > 45 * Math.max(1, dt, (t - gps.prevAt) / 1000) && gps.rejects < 2) {
    gps.rejects++; held = gps.prevKmh; kmh = null;
  } else if (kmh != null) gps.rejects = 0;
  const v = kmh != null ? kmh : held;                                // vitesse retenue pour la distance

  /* Trajet */
  const fresh = !trip.startedAt;                                     // trajet pas encore commencé avant cette position
  if (prev && dt > 0) {
    if (dt <= 10) {
      if (v != null && v >= 2) {
        const mean = gps.prevKmh != null ? (gps.prevKmh + v) / 2 : v;
        trip.dist += (mean / 3.6) * dt;
        trip.moving += dt * 1000;
        if (!trip.startedAt) trip.startedAt = Date.now() - dt * 1000;
      }
      if (trip.startedAt) trip.total += dt * 1000;
      if (v == null) gps.unc += dt;
    } else { gps.unc += dt; gps.gap += dt; }
  }
  if (good) {
    /* Interruption (tunnel, app en arrière-plan, positions inutilisables) : à la première position
       fiable qui suit, la distance est estimée en ligne droite depuis la dernière position fiable,
       moins ce qui a déjà été compté entre-temps. Le temps roulé est borné à une allure plausible
       (30 km/h au moins) pour qu'un stationnement ne compte pas comme du roulage. */
    const a = gps.anchor;
    if (a && gps.unc > 10 && t - a.t <= TRIP_IDLE_MS) {
      const line = haversine(a, fix), d = line - (trip.dist - a.dist);
      if (d >= 50 && (line / ((t - a.t) / 1000)) * 3.6 <= 200) {
        trip.dist += d;
        trip.moving += Math.min(gps.unc, d / 8.3) * 1000;
        if (!trip.startedAt) trip.startedAt = Date.now() - gps.unc * 1000;
      }
      if (trip.startedAt) trip.total += (fresh ? gps.unc : gps.gap) * 1000;
    }
    // L'ancre n'avance que si la distance est comptée jusqu'ici : sinon ces secondes seraient perdues.
    if (!a || v != null || gps.unc > 10) { gps.anchor = { lat: fix.lat, lon: fix.lon, t, dist: trip.dist }; gps.unc = 0; gps.gap = 0; }
  }
  if (kmh != null) {
    gps.recent.push(kmh);
    if (gps.recent.length > 3) gps.recent.shift();
    if (gps.recent.length === 3) {                                   // médiane de 3 : ignore un pic isolé
      const med = [...gps.recent].sort((a, b) => a - b)[1];
      if (med > trip.max) trip.max = med;
    }
    speed.target = kmh; speed.known = true; speed.src = 'gps'; gps.live = true; gps.lastSpeedAt = performance.now();
  }
  if (kmh != null || dt > 10) { gps.prevKmh = kmh; gps.prevAt = t; }
  gps.last = fix;
  gps.lastFixAt = performance.now();
  trip.lastT = Date.now();

  if (Number.isFinite(c.heading) && kmh != null && kmh >= 5) {
    $('heading-card').textContent = cardinal(c.heading);
    $('heading-deg').textContent = Math.round(c.heading) % 360 + '°';
  }
  if (acc > 1000) {
    setGps('weak', 'Position approximative');
    if (!gps.coarseTold) { gps.coarseTold = true; toast('Position approximative : autorise la « position exacte » pour ce site dans les réglages de localisation du téléphone.', 8000); }
  } else setGps(good ? 'ok' : 'weak', (good ? 'GPS ±' : 'GPS faible ±') + Math.round(acc) + ' m');
  $('set-acc').textContent = '± ' + Math.round(acc) + ' m';
  renderTrip();
  saveTrip(false);
  maybeWeather(fix.lat, fix.lon);
  kick();
}

function onFixError(err) {
  if (err && err.code === 1) {
    stopGps();                                                       // permet de réessayer
    setGps('err', 'Localisation refusée');
    toast('Localisation refusée. Autorise-la pour ce site dans les réglages du navigateur, puis touche « Localisation refusée » en haut de l\'écran pour réessayer.', 9000);
  } else if (err && err.code === 2) setGps('err', 'GPS indisponible');
  else setGps('wait', 'Recherche GPS…');
}

function startGps() {
  if (!('geolocation' in navigator)) { setGps('err', 'Pas de GPS'); return; }
  if (gps.watch != null) return;
  if (!gps.last && trip.dist > 0) {                                  // page rechargée en cours de trajet : on reprend d'où on en était
    const p = store.get('ravdash.pos', null);
    if (p && [p.lat, p.lon, p.t].every(Number.isFinite) && Math.abs(Date.now() - p.t) < TRIP_IDLE_MS) {
      // dist : distance du trajet à cette position ; last : heure de la dernière position reçue, même imprécise.
      const ok = Number.isFinite(p.dist) && p.dist >= 0 && p.dist <= trip.dist && Number.isFinite(p.last) && p.last >= p.t;
      gps.last = { lat: p.lat, lon: p.lon, t: ok ? p.last : p.t, acc: 5 };
      gps.anchor = { lat: p.lat, lon: p.lon, t: p.t, dist: ok ? p.dist : trip.dist };
    }
  }
  setGps('wait', 'Recherche GPS…');
  gps.watch = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}
function stopGps() {
  if (gps.watch != null) { try { navigator.geolocation.clearWatch(gps.watch); } catch (e) { /* rien */ } gps.watch = null; }
  resetTrack();
  gps.live = false; gps.lastSpeedAt = 0;
  clearHeading();
}
/* Relance l'écoute sans oublier la dernière position (pour estimer la distance de l'interruption). */
function restartGps() {
  if (gps.watch == null || demoOn) return;
  try { navigator.geolocation.clearWatch(gps.watch); } catch (e) { /* rien */ }
  gps.watch = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

/* Sans nouvelle vitesse depuis 5 s (tunnel, signal perdu) : ne pas laisser un chiffre périmé à l'écran.
   Si la prise OBD est connectée, le compteur se rabat sur la vitesse qu'elle donne. */
function gpsWatchdog() {
  const now = performance.now();
  if (gps.live && now - gps.lastSpeedAt > 5000) {
    gps.live = false; gps.prevKmh = null; gps.recent = []; gps.rejects = 0;
    clearHeading();                                                  // un cap périmé serait faux sans que rien ne le montre
    if (gps.state !== 'err') setGps('wait', 'Signal GPS perdu');
  }
  const obdLive = speed.src === 'obd' && now - speed.obdAt <= 5000;
  if (speed.known && !gps.live && !obdLive) { speed.known = false; speed.target = 0; speed.src = 'gps'; kick(); }
}
function obdSpeedFallback(d) {
  if (gps.live || demoOn || typeof d.speed !== 'number' || !Number.isFinite(d.speed)) return;
  speed.target = d.speed; speed.known = true; speed.src = 'obd'; speed.obdAt = performance.now();
  kick();
}

/* ------------------------------------------------------------------ compteur */
const SPEEDO_MAX = () => (isMph() ? 120 : 180);
let rafId = 0;
function frame() {
  rafId = 0;
  const diff = speed.target - speed.shown;
  speed.shown = Math.abs(diff) < 0.05 ? speed.target : speed.shown + diff * 0.2;
  drawSpeed();
  if (speed.shown !== speed.target && !document.hidden) rafId = requestAnimationFrame(frame);
}
function kick() { if (!rafId && !document.hidden) rafId = requestAnimationFrame(frame); }

function drawSpeed() {
  const shown = speed.known ? Math.round(speedOut(speed.shown)) : null;
  const viaObd = speed.known && speed.src === 'obd';
  const key = shown + '|' + cfg.unit + '|' + cfg.limit + '|' + cfg.tol + '|' + viaObd;
  if (key !== speed.drawn) {
    speed.drawn = key;
    $('speed-val').textContent = shown == null ? '–' : shown;
    $('speed-unit').textContent = speedUnit() + (viaObd ? ' · OBD' : '');
    checkLimit(shown);
  }
  const frac = speed.known ? clamp(speedOut(speed.shown) / SPEEDO_MAX(), 0, 1) : 0;
  const arc = $('sp-arc');
  arc.style.strokeDashoffset = (100 * (1 - frac)).toFixed(2);
  arc.style.visibility = frac > 0 ? '' : 'hidden';
}

/* ------------------------------------------------------------------ alerte de vitesse */
let over = false, overEdge = 0, lastBeep = 0, audio = null;
function checkLimit(shown) {
  const lim = cfg.limit;
  const edge = lim + Number(cfg.tol);
  // Une fois l'alerte lancée, elle ne s'arrête que 2 sous le seuil : pas de clignotement ni de
  // rafale de bips quand on roule pile à la limite.
  // Cela ne vaut que pour le seuil qui a déclenché l'alerte, pas si on vient d'en choisir un autre.
  const nowOver = lim > 0 && shown != null && (over && edge === overEdge ? shown > edge - 2 : shown > edge);
  overEdge = edge;
  if (nowOver !== over) {
    over = nowOver;
    $('speedo').classList.toggle('is-over', over);
    if (over && (!lastBeep || performance.now() - lastBeep > 10000)) { beep(); lastBeep = performance.now(); }
  }
  const b = $('limit-btn');
  b.dataset.on = lim > 0 ? '1' : '0';
  b.setAttribute('aria-label', lim > 0 ? `Alerte de vitesse : ${lim} ${speedUnit()}. Modifier` : 'Régler l\'alerte de vitesse');
  $('limit-val').textContent = lim > 0 ? lim : '—';
}
function initAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    // iPhone : son bref qui se mélange à la musique en cours au lieu de la couper
    if (navigator.audioSession) { try { navigator.audioSession.type = 'transient'; } catch (e) { /* rien */ } }
    if (!audio && AC) audio = new AC();
    if (audio && audio.state === 'suspended') audio.resume().catch(() => {});
  } catch (e) { audio = null; }
}
function beep() {
  if (cfg.beep !== 'on' || !audio) return;
  try {
    if (audio.state === 'suspended') audio.resume().catch(() => {});
    const t0 = audio.currentTime;
    for (const off of [0, 0.2]) {
      const osc = audio.createOscillator(), gain = audio.createGain();
      osc.type = 'sine'; osc.frequency.value = 1320;
      gain.gain.setValueAtTime(0.0001, t0 + off);
      gain.gain.exponentialRampToValueAtTime(0.3, t0 + off + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + off + 0.15);
      osc.connect(gain); gain.connect(audio.destination);
      osc.start(t0 + off); osc.stop(t0 + off + 0.17);
    }
  } catch (e) { /* son indisponible */ }
}
function limitTick() {                                               // rappel sonore toutes les 10 s tant qu'on dépasse
  if (over && !document.hidden && speed.known && performance.now() - lastBeep > 10000) { beep(); lastBeep = performance.now(); }
}
function buildLimitGrid() {
  const opts = isMph() ? [20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75] : [30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130];
  const g = $('limit-grid');
  g.innerHTML = opts.map((v) => `<button data-lim="${v}" class="${cfg.limit === v ? 'is-active' : ''}" aria-pressed="${cfg.limit === v}">${v}</button>`).join('')
    + '<button data-lim="0" class="wide">Aucune alerte</button><button data-lim="now" class="wide">Ma vitesse actuelle</button>';
  const tol = Number(cfg.tol);
  $('limit-note').textContent = 'Le compteur passe au rouge (et sonne si le son est activé) quand tu dépasses la vitesse choisie'
    + (tol > 0 ? ` de plus de ${tol} ${speedUnit()} (tolérance, modifiable dans les réglages).` : '.');
}
function setLimit(v) {
  cfg.limit = v; saveCfg(); speed.drawn = null; drawSpeed();
}

/* ------------------------------------------------------------------ horloge et thème */
const DAY_MS = 86400000;
const sun = { rise: 0, set: 0, at: 0 };                              // dernier lever et coucher connus (instants)
{
  const s = store.get('ravdash.sun', null);
  if (s && [s.rise, s.set, s.at].every(Number.isFinite) && s.set > s.rise) Object.assign(sun, { rise: s.rise, set: s.set, at: s.at });
}
function isNight(now) {
  // Les heures de lever et de coucher bougent de quelques minutes par jour : celles d'un jour
  // récent restent bonnes, on compare donc l'heure dans la journée.
  if (sun.set > sun.rise && Math.abs(now - sun.at) < 10 * DAY_MS) {
    const sinceRise = (((now - sun.rise) % DAY_MS) + DAY_MS) % DAY_MS;
    return sinceRise >= sun.set - sun.rise;
  }
  const h = new Date(now).getHours();
  return h < 6 || h >= 18;
}
function applyTheme() {
  const night = cfg.theme === 'auto' ? isNight(Date.now()) : cfg.theme === 'night';
  const theme = night ? 'night' : 'day';
  if (document.body.dataset.theme !== theme) {
    document.body.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = night ? '#05070a' : '#eef1f5';
  }
}
function tick() {
  const d = new Date();
  $('clock').textContent = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  $('date').textContent = d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  applyTheme();
  gpsWatchdog();
  limitTick();
  // Verrou d'écran repris par le système alors que l'app est restée à l'écran : on le redemande.
  if (started && d.getSeconds() % 15 === 0 && cfg.wake === 'on' && !wakeLock && 'wakeLock' in navigator) acquireWake();
  if (wx.shown && Date.now() - wx.at > 60 * 60000) clearWeather('indisponible');   // relevé de plus d'une heure : on ne l'affiche plus
  if (demoOn) demoStep();
}

/* ------------------------------------------------------------------ météo (Open-Meteo, sans compte) */
const WMO = {
  0: ['☀️', 'Ciel dégagé'], 1: ['🌤️', 'Peu nuageux'], 2: ['⛅', 'Nuageux'], 3: ['☁️', 'Couvert'],
  45: ['🌫️', 'Brouillard'], 48: ['🌫️', 'Brouillard givrant'],
  51: ['🌦️', 'Bruine légère'], 53: ['🌦️', 'Bruine'], 55: ['🌦️', 'Bruine forte'], 56: ['🌧️', 'Bruine givrante'], 57: ['🌧️', 'Bruine givrante'],
  61: ['🌧️', 'Pluie légère'], 63: ['🌧️', 'Pluie'], 65: ['🌧️', 'Forte pluie'], 66: ['🌧️', 'Pluie givrante'], 67: ['🌧️', 'Pluie givrante'],
  71: ['🌨️', 'Neige légère'], 73: ['🌨️', 'Neige'], 75: ['❄️', 'Forte neige'], 77: ['🌨️', 'Grésil'],
  80: ['🌦️', 'Averses'], 81: ['🌧️', 'Averses'], 82: ['⛈️', 'Fortes averses'], 85: ['🌨️', 'Averses de neige'], 86: ['🌨️', 'Averses de neige'],
  95: ['⛈️', 'Orage'], 96: ['⛈️', 'Orage, grêle'], 99: ['⛈️', 'Orage, grêle'],
};
const wx = { at: 0, retryAt: 0, busy: false, lat: null, lon: null, shown: false };
function clearWeather(why) {
  wx.shown = false;
  $('chip-wx').hidden = true;
  $('wx-big').textContent = '—';
  $('wx-desc').textContent = why;
}
function maybeWeather(lat, lon) {
  const now = Date.now();
  if (wx.busy || now < wx.retryAt) return;
  const moved = wx.lat == null || haversine({ lat: wx.lat, lon: wx.lon }, { lat, lon }) > 10000;
  if (!moved && now - wx.at < 20 * 60000) return;
  wx.busy = true;
  const forDemo = demoOn;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  // Position arrondie à ~1 km : suffisant pour la météo, plus discret.
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat.toFixed(2) + '&longitude=' + lon.toFixed(2)
    + '&current=temperature_2m,weather_code,is_day&daily=sunrise,sunset&timeformat=unixtime&timezone=auto&forecast_days=1';
  fetch(url, { signal: ctl.signal })
    .then((r) => { if (!r.ok) { if (r.status === 429) wx.retryAt = Date.now() + 15 * 60000; throw new Error('HTTP ' + r.status); } return r.json(); })
    .then((d) => {
      if (forDemo !== demoOn) return;                                // réponse d'avant un changement de mode : sans objet
      wx.at = Date.now(); wx.lat = lat; wx.lon = lon;
      const cur = d && d.current;
      if (cur && Number.isFinite(cur.temperature_2m)) {
        let [icon, label] = WMO[cur.weather_code] || ['', ''];
        if (cur.is_day === 0 && cur.weather_code <= 1) icon = '🌙';
        const temp = Math.round(cur.temperature_2m) + '°';
        $('wx-icon').textContent = icon; $('wx-temp').textContent = temp; $('chip-wx').hidden = false;
        $('wx-big').textContent = (icon ? icon + ' ' : '') + temp;
        $('wx-desc').textContent = label || '';
        wx.shown = true;
      }
      const day = d && d.daily;
      if (!forDemo && day && Array.isArray(day.sunrise) && Array.isArray(day.sunset) && day.sunset[0] > day.sunrise[0]) {
        sun.rise = day.sunrise[0] * 1000; sun.set = day.sunset[0] * 1000; sun.at = Date.now();
        store.set('ravdash.sun', sun);
        applyTheme();
      }
    })
    .catch(() => { wx.retryAt = Math.max(wx.retryAt, Date.now() + 120000); if (!wx.shown) $('wx-desc').textContent = 'indisponible'; })
    .finally(() => { clearTimeout(timer); wx.busy = false; });
}

/* ------------------------------------------------------------------ écran toujours allumé */
let wakeLock = null, wakeBusy = false, wakeTold = false;
async function acquireWake() {
  const out = $('set-wake');
  if (cfg.wake !== 'on') { out.textContent = 'désactivé'; return; }
  if (!('wakeLock' in navigator)) {
    out.textContent = 'non disponible sur ce navigateur';
    if (!wakeTold) { wakeTold = true; toast('Ce navigateur ne peut pas garder l\'écran allumé : règle le verrouillage automatique du téléphone sur « Jamais » pendant la conduite.', 9000); }
    return;
  }
  if (wakeLock || wakeBusy || document.hidden) return;
  wakeBusy = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    wakeLock = lock;
    out.textContent = 'oui';
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; if (cfg.wake === 'on') out.textContent = 'en pause'; });
    if (cfg.wake !== 'on') releaseWake();                            // réglage changé pendant la demande
  } catch (e) {
    out.textContent = 'refusé par le téléphone (économie d\'énergie ?)';
    if (!wakeTold) { wakeTold = true; toast('Le téléphone refuse de garder l\'écran allumé (économie d\'énergie ?). Il peut s\'éteindre pendant la conduite.', 8000); }
  }
  finally { wakeBusy = false; }
}
async function releaseWake() {
  const lock = wakeLock; wakeLock = null;
  try { if (lock) await lock.release(); } catch (e) { /* rien */ }
  $('set-wake').textContent = 'désactivé';
}

/* ------------------------------------------------------------------ écrans et panneaux */
const VIEWS = ['drive', 'trip', 'engine', 'links'];
function go(view) {
  if (!VIEWS.includes(view)) return;
  document.body.dataset.view = view;
  VIEWS.forEach((v) => { $('view-' + v).hidden = v !== view; });
  document.querySelectorAll('.rail-btn[data-go]').forEach((b) => {
    const on = b.dataset.go === view;
    b.classList.toggle('is-active', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  if (view === 'trip') { renderTrip(); renderHistory(); }
  if (view === 'links') renderLinks();
}
/* Panneaux : tant qu'un panneau est ouvert, le reste de l'app est inerte (clavier, lecteur d'écran). */
const openers = {};
const anySheet = () => [...document.querySelectorAll('.sheet')].some((el) => !el.hidden);
function openSheet(id) {
  const el = $(id);
  if (el.hidden) openers[id] = document.activeElement;
  el.hidden = false;
  document.querySelector('.app').inert = true;
  const first = el.querySelector('[data-close], button');
  if (first) first.focus({ preventScroll: true });
}
function closeSheet(id) {
  const el = $(id);
  if (el.hidden) return;
  el.hidden = true;
  if (!anySheet()) document.querySelector('.app').inert = !started;
  const back = openers[id]; openers[id] = null;
  if (back && back.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true });
  if (id === 'sheet-settings') renderLinks();
}

let askResolve = null;
function ask(title, text, yesLabel) {
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-yes').textContent = yesLabel || 'Confirmer';
  openSheet('sheet-confirm');
  return new Promise((resolve) => { askResolve = resolve; });
}
function answer(value) { closeSheet('sheet-confirm'); if (askResolve) { const r = askResolve; askResolve = null; r(value); } }

function setHud(on) {
  if (on) { closeSheet('sheet-settings'); go('drive'); document.body.dataset.hud = '1'; toast('Pose le téléphone à plat sous le pare-brise. Touche l\'écran pour quitter.', 5000); }
  else delete document.body.dataset.hud;
  $('hud-exit').hidden = !on;
}

/* ------------------------------------------------------------------ raccourcis */
function navUrl(address) {
  const q = encodeURIComponent(address);
  if (cfg.nav === 'waze') return 'https://waze.com/ul?q=' + q + '&navigate=yes';
  if (cfg.nav === 'apple') return 'https://maps.apple.com/?daddr=' + q + '&dirflg=d';
  return 'https://www.google.com/maps/dir/?api=1&destination=' + q + '&travelmode=driving';
}
const telDigits = (n) => String(n).replace(/[^\d+*#]/g, '');
const telUrl = (n) => 'tel:' + telDigits(n).replace(/#/g, '%23');     // « # » doit être encodé, sinon il coupe le numéro
function linkTile(href, icon, label, sub, external) {
  const attrs = external ? ' target="_blank" rel="noopener noreferrer"' : '';
  return `<a class="link" href="${escapeHtml(href)}"${attrs}><span class="l-ico">${icon}</span>`
       + `<span class="l-txt">${escapeHtml(label)}${sub ? `<em>${escapeHtml(sub)}</em>` : ''}</span></a>`;
}
const emptyTile = (icon, label) => `<button class="link is-empty" data-open-settings><span class="l-ico">${icon}</span>`
  + `<span class="l-txt">${escapeHtml(label)}<em>à définir</em></span></button>`;

function renderLinks() {
  $('dest-grid').innerHTML =
      (cfg.home.trim() ? linkTile(navUrl(cfg.home.trim()), '🏠', 'Maison', cfg.home.trim(), true) : emptyTile('🏠', 'Maison'))
    + (cfg.work.trim() ? linkTile(navUrl(cfg.work.trim()), '🏢', 'Travail', cfg.work.trim(), true) : emptyTile('🏢', 'Travail'));
  const contact = (n, t, fallback) => (telDigits(t) ? linkTile(telUrl(t), '📞', n.trim() || t.trim(), n.trim() ? t.trim() : '', false) : emptyTile('📞', fallback));
  $('call-grid').innerHTML = contact(cfg.c1n, cfg.c1t, 'Contact 1') + contact(cfg.c2n, cfg.c2t, 'Contact 2');
  $('app-grid').innerHTML = [
    ['https://www.google.com/maps', '🗺️', 'Maps'], ['https://waze.com/ul', '🚗', 'Waze'], ['https://maps.apple.com/', '🧭', 'Plans'],
    ['https://open.spotify.com/', '🎵', 'Spotify'], ['https://music.youtube.com/', '▶️', 'YT Music'], ['https://music.apple.com/', '🎶', 'Apple Music'],
  ].map(([h, i, l]) => linkTile(h, i, l, '', true)).join('');
}

/* ------------------------------------------------------------------ données moteur (OBD-II) */
const RPM_MAX = 6500;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function setCell(id, value, digits) {
  const el = $(id);
  const cell = el.closest('.cell');
  const ok = typeof value === 'number' && Number.isFinite(value);
  el.textContent = ok ? fr(value, digits || 0) : '—';
  if (cell) cell.classList.toggle('is-na', !ok);
}
function showEngine(d) {
  const has = (k) => typeof d[k] === 'number' && Number.isFinite(d[k]);
  $('rpm-val').textContent = has('rpm') ? fr(Math.round(d.rpm / 10) * 10) : '—';
  const arc = $('rpm-arc');
  const frac = has('rpm') ? clamp(d.rpm / RPM_MAX, 0, 1) : 0;
  arc.style.strokeDashoffset = (100 * (1 - frac)).toFixed(2);
  arc.style.visibility = frac > 0 ? '' : 'hidden';
  arc.style.stroke = has('rpm') && d.rpm > 5500 ? 'var(--warn)' : has('rpm') && d.rpm > 4200 ? 'var(--amber)' : '';
  setCell('o-coolant', d.coolant);
  setCell('o-load', d.load);
  setCell('o-throttle', d.throttle);
  setCell('o-fuel', d.fuel);
  setCell('o-volt', d.volt, 1);
  setCell('o-intake', d.intake);
  setCell('o-speed', has('speed') ? speedOut(d.speed) : null);
  // Consommation : L/100 km en roulant, L/h à l'arrêt ou au ralenti.
  if (has('lp100')) { setCell('o-cons', Math.min(d.lp100, 99.9), 1); $('o-cons-u').textContent = 'L/100'; }
  else if (has('lph')) { setCell('o-cons', d.lph, 1); $('o-cons-u').textContent = 'L/h'; }
  else setCell('o-cons', null);
  $('o-coolant').closest('.cell').classList.toggle('is-alert', has('coolant') && d.coolant >= 110);
  $('o-volt').closest('.cell').classList.toggle('is-alert', has('volt') && d.volt < 11.8);
  $('d-rpm').textContent = has('rpm') ? fr(Math.round(d.rpm / 10) * 10) : '—';
  $('d-coolant').textContent = has('coolant') ? fr(d.coolant) : '—';
  $('d-lp100').textContent = has('lp100') ? fr(Math.min(d.lp100, 99.9), 1) : '—';
}
function engineUi(on, label) {
  $('obd-off').hidden = on; $('obd-on').hidden = !on;
  $('chip-obd').hidden = !on; $('tile-obd').hidden = !on;
  $('chip-obd').dataset.state = demoOn ? 'ok' : 'wait';              // orange tant que le véhicule n'a rien répondu
  if (on) {
    $('dtc-list').className = 'dtc-list muted';
    $('dtc-list').textContent = 'Appuie sur « Lire » pour interroger le véhicule.';
    $('dtc-clear').hidden = true;
    document.querySelectorAll('.eng-grid .cell').forEach((c) => c.classList.add('is-na'));
    if (label) toast(label + ' connecté');
  }
}

function setupObd() {
  const btn = $('obd-connect'), help = $('obd-help'), status = $('obd-status');
  if (!OBD.available) {
    btn.disabled = true;
    help.hidden = false;
    help.textContent = !window.isSecureContext
      ? 'Le Bluetooth n\'est accessible que si l\'app est ouverte en HTTPS.'
      : isIos()
        ? 'Sur iPhone et iPad, ni Safari ni Chrome ne donnent accès au Bluetooth aux pages web : les données moteur ne sont pas disponibles ici. Elles fonctionnent avec Chrome sur un téléphone Android. (Sur iPhone, seul un navigateur spécialisé comme Bluefy le permet ; non testé avec cette app.)'
        : 'Ce navigateur ne donne pas accès au Bluetooth. Utilise Chrome ou Edge (Android ou ordinateur).';
  }
  btn.addEventListener('click', () => { if (!demoOn) OBD.connect().catch((e) => { status.textContent = String(e && e.message || e); }); });
  $('obd-disconnect').addEventListener('click', () => { if (demoOn) setDemo(false); else OBD.disconnect(); });

  OBD.on('status', ({ state, msg }) => {
    if (demoOn) return;
    status.textContent = msg || '';
    btn.disabled = state === 'connecting' || !OBD.available;
    if (state === 'on') engineUi(true, msg);
    else { engineUi(false); if (state === 'off') showEngine({}); }
  });
  OBD.on('data', (d) => {
    if (demoOn) return;
    showEngine(d); obdSpeedFallback(d);
    // Vert seulement si le véhicule répond (la tension seule peut venir de l'adaptateur).
    const alive = Object.keys(d).some((k) => k !== 'volt' && typeof d[k] === 'number' && Number.isFinite(d[k]));
    $('chip-obd').dataset.state = alive ? 'ok' : 'wait';
  });

  const readCodes = async () => {
    const list = $('dtc-list');
    list.className = 'dtc-list muted'; list.textContent = 'Lecture en cours…';
    try {
      const res = demoOn ? { stored: ['P0171'], pending: [], permanent: [] } : await OBD.readDTC();
      const permanent = res.permanent || [];
      const scope = '<div class="muted small">Seuls les codes du moteur et de la dépollution passent par cette prise : les voyants ABS, airbag, etc. demandent l\'outil d\'un garagiste.</div>';
      // Codes en attente ou permanents que le véhicule n'a pas pu donner : on le dit, sans annoncer « aucun code ».
      const missing = [res.pendingError && 'en attente', res.permanentError && 'permanents'].filter(Boolean);
      const warn = (res.partial ? '<div class="dtc-warn">Un calculateur n\'a pas donné ses codes : la liste est peut-être incomplète.</div>' : '')
        + (missing.length ? `<div class="dtc-warn">Codes ${missing.join(' et ')} : lecture impossible. Appuie de nouveau sur « Lire ».</div>` : '');
      const tag = (c) => `<span class="dtc-code">${escapeHtml(c)}</span>`;
      list.className = 'dtc-list';
      if (!res.stored.length && !res.pending.length && !permanent.length) {
        list.innerHTML = (res.partial ? '<span>Aucun code dans les réponses reçues.</span>' : missing.length ? '<span>Aucun code confirmé.</span>' : '<span class="dtc-ok">Aucun code défaut moteur enregistré.</span>') + warn + scope;
        $('dtc-clear').hidden = true;
      } else {
        list.innerHTML = (res.stored.length ? res.stored.map(tag).join('') : '')
          + (res.pending.length ? `<div class="muted">En attente de confirmation : ${res.pending.map(tag).join('')}</div>` : '')
          + (permanent.length ? `<div class="muted">Permanents (ils ne s'effacent qu'après réparation) : ${permanent.map(tag).join('')}</div>` : '')
          + warn
          + '<div class="muted small">Note ces codes : un garagiste ou une recherche « code + Toyota RAV4 » en donne la signification.</div>' + scope;
        $('dtc-clear').hidden = !res.stored.length && !res.pending.length;
      }
    } catch (e) { list.className = 'dtc-list muted'; list.textContent = 'Lecture impossible : ' + (e && e.message || e) + '.'; $('dtc-clear').hidden = true; }
  };
  $('dtc-read').addEventListener('click', readCodes);
  $('dtc-clear').addEventListener('click', async () => {
    const ok = await ask('Effacer les codes défaut ?',
      'Le voyant moteur s\'éteindra, mais la panne ne sera pas réparée, et les informations utiles au garagiste (ainsi que les autodiagnostics du véhicule) seront remises à zéro. À faire contact mis, moteur arrêté.', 'Effacer');
    if (!ok) return;
    if (demoOn) {
      toast('Codes effacés.');
      $('dtc-list').className = 'dtc-list'; $('dtc-list').innerHTML = '<span class="dtc-ok">Aucun code défaut moteur enregistré.</span>'; $('dtc-clear').hidden = true;
      return;
    }
    try {
      const done = await OBD.clearDTC();
      toast(done ? 'Codes effacés.' : 'Le véhicule n\'a pas confirmé l\'effacement : relecture des codes…', done ? 3200 : 6000);
    } catch (e) { toast('Effacement impossible : ' + (e && e.message || e) + '.', 8000); }
    if (OBD.state === 'on') await readCodes();                       // dans tous les cas, la liste montre ce qui reste vraiment
  });
}

/* ------------------------------------------------------------------ démonstration (trajet simulé) */
const demo = { t: 0, lat: -17.5516, lon: -149.5585, kmh: 0, heading: 70 };
function setDemo(on) {
  if (on === demoOn) return;
  if (on) {
    if (typeof OBD !== 'undefined' && OBD.state !== 'off') OBD.disconnect();
    stopGps();
    realTrip = trip; trip = newTrip();
    realHistory = history; history = [];
    demoOn = true;
    demo.t = 0; demo.kmh = 0;
    engineUi(true);
  } else {
    demoOn = false;
    stopGps();
    trip = realTrip || newTrip(); realTrip = null;
    history = realHistory || []; realHistory = null;
    speed.known = false; speed.target = 0;
    engineUi(false); showEngine({});
    expireTrip();
    startGps();
  }
  // La météo affichée appartient au mode qu'on quitte (la démo se déroule à Papeete).
  wx.at = 0; wx.lat = null; clearWeather('en attente');
  $('chip-demo').hidden = !demoOn;
  syncSegs();
  renderTrip(); renderHistory(); kick();
}
function demoStep() {                                                // appelé une fois par seconde
  demo.t++;
  const phase = demo.t % 90;
  const goal = phase < 12 ? 50 : phase < 40 ? 92 : phase < 60 ? 70 : phase < 78 ? 38 : 0;
  demo.kmh += clamp(goal - demo.kmh, -9, 6);
  demo.heading = (demo.heading + (phase > 40 && phase < 50 ? 6 : 0.4)) % 360;
  const m = demo.kmh / 3.6, k = Math.PI / 180;
  demo.lat += (m * Math.cos(demo.heading * k)) / 111320;
  demo.lon += (m * Math.sin(demo.heading * k)) / (111320 * Math.cos(demo.lat * k));
  onFix({ timestamp: Date.now(), coords: { latitude: demo.lat, longitude: demo.lon, accuracy: 5, speed: m, heading: demo.heading } });
  const moving = demo.kmh > 1;
  const rpm = moving ? 1100 + demo.kmh * 21 + 180 * Math.sin(demo.t / 2) : 0;
  const lph = moving ? 0.9 + demo.kmh * 0.055 : 0;
  showEngine({ rpm, speed: demo.kmh, coolant: 88 + Math.sin(demo.t / 20) * 2, load: moving ? 28 + demo.kmh * 0.35 : 0,
    throttle: moving ? 12 + demo.kmh * 0.25 : 0, fuel: 61, volt: 14.1, intake: 31, lph, lp100: demo.kmh >= 5 ? (lph / demo.kmh) * 100 : null });
  kick();
}

/* ------------------------------------------------------------------ réglages : liaison avec l'interface */
const AFTER = {
  unit() { if (cfg.limit) { cfg.limit = 0; saveCfg(); } speed.drawn = null; drawSpeed(); renderTrip(); renderHistory(); if (typeof OBD !== 'undefined' && !demoOn && OBD.state === 'on') showEngine(OBD.values); },
  theme: applyTheme,
  wake() { if (cfg.wake === 'on') acquireWake(); else releaseWake(); },
  beep() { if (cfg.beep === 'on') { initAudio(); beep(); } },
  tol() { speed.drawn = null; drawSpeed(); },
  nav: renderLinks,
};
function syncSegs() {
  document.querySelectorAll('.seg[data-cfg]').forEach((seg) => {
    const key = seg.dataset.cfg;
    const cur = key === 'demo' ? (demoOn ? 'on' : 'off') : cfg[key];
    seg.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.val === cur);
      b.setAttribute('aria-pressed', String(b.dataset.val === cur));
    });
  });
}
function bindSettings() {
  document.querySelectorAll('.seg[data-cfg]').forEach((seg) => {
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-val]');
      if (!b) return;
      const key = seg.dataset.cfg;
      if (key === 'demo') { setDemo(b.dataset.val === 'on'); return; }
      if (cfg[key] === b.dataset.val) return;
      cfg[key] = b.dataset.val; saveCfg(); syncSegs();
      if (AFTER[key]) AFTER[key]();
    });
  });
  const fields = { 'f-home': 'home', 'f-work': 'work', 'f-c1n': 'c1n', 'f-c1t': 'c1t', 'f-c2n': 'c2n', 'f-c2t': 'c2t' };
  for (const [id, key] of Object.entries(fields)) {
    const el = $(id);
    el.value = cfg[key];
    el.addEventListener('input', () => { cfg[key] = el.value.slice(0, 200); saveCfg(); });
    el.addEventListener('change', renderLinks);
  }
  syncSegs();
}

/* ------------------------------------------------------------------ démarrage */
function boot() {
  loadTrip();
  applyTheme();
  bindSettings();
  buildLimitGrid();
  renderTrip(); renderLinks(); drawSpeed();
  $('set-ver').textContent = VERSION;
  tick();
  setInterval(tick, 1000);

  // Navigation
  document.querySelectorAll('.rail-btn[data-go]').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));
  $('btn-settings').addEventListener('click', () => { syncSegs(); openSheet('sheet-settings'); });
  document.addEventListener('click', (e) => {
    const closer = e.target.closest('[data-close]');
    if (closer) { closeSheet(closer.closest('.sheet').id); return; }
    if (e.target.classList.contains('sheet') && e.target.id !== 'sheet-confirm') { closeSheet(e.target.id); return; }
    if (e.target.closest('[data-open-settings]')) { syncSegs(); openSheet('sheet-settings'); }
  });
  // Touche Échap : ferme le panneau ouvert (ou quitte l'affichage tête haute).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('sheet-confirm').hidden) answer(false);
    else if (!$('sheet-limit').hidden) closeSheet('sheet-limit');
    else if (!$('sheet-settings').hidden) closeSheet('sheet-settings');
    else if (document.body.dataset.hud) setHud(false);
  });
  $('confirm-yes').addEventListener('click', () => answer(true));
  $('confirm-no').addEventListener('click', () => answer(false));

  // Alerte de vitesse
  $('limit-btn').addEventListener('click', () => { buildLimitGrid(); openSheet('sheet-limit'); });
  $('limit-grid').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-lim]');
    if (!b) return;
    if (b.dataset.lim === 'now') {
      if (!speed.known || speedOut(speed.target) < 5) { toast('Disponible en roulant.'); return; }
      setLimit(Math.round(speedOut(speed.target)));
    } else setLimit(Number(b.dataset.lim));
    initAudio();
    closeSheet('sheet-limit');
  });

  // Trajet
  $('t-new').addEventListener('click', async () => {
    if (trip.dist >= 100 && !(await ask('Terminer ce trajet ?', 'Il sera rangé dans les trajets précédents et les compteurs repartiront de zéro.', 'Terminer'))) return;
    archiveTrip(); renderTrip(); renderHistory(); toast('Nouveau trajet.');
  });

  // Affichage
  $('hud-btn').addEventListener('click', () => setHud(true));
  $('hud-exit').addEventListener('click', () => setHud(false));
  // Plein écran : inutile si l'app est installée, impossible sur iPhone (il faut alors l'installer).
  const installed = navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches);
  if (!document.fullscreenEnabled || installed) $('row-full').hidden = true;
  $('full-btn').addEventListener('click', () => {
    try {
      const p = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
      Promise.resolve(p).catch(() => toast('Plein écran indisponible.'));
    } catch (e) { toast('Plein écran indisponible.'); }
  });
  $('chip-gps').addEventListener('click', () => { if (started && gps.state === 'err' && !demoOn) { stopGps(); startGps(); } });

  if (typeof OBD !== 'undefined') setupObd();

  // Retour au premier plan : reprendre l'écran allumé, le son et l'animation.
  let swReg = null;
  const resume = () => {
    if (document.hidden || !started) return;
    expireTrip();
    acquireWake();
    if (audio && audio.state === 'suspended') audio.resume().catch(() => {});
    speed.shown = speed.target; speed.drawn = null; kick();           // pas d'animation depuis une valeur d'avant la pause
    // Si le GPS ne redonne rien dans les 3 s, on relance l'écoute.
    const since = performance.now();
    setTimeout(() => { if (!document.hidden && gps.lastFixAt < since) restartGps(); }, 3000);
    if (swReg) swReg.update().catch(() => {});
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { resume(); return; }
    saveTrip(true);
    // En arrière-plan l'écran n'est plus mis à jour : l'alerte s'arrête, et la vitesse sera relue au retour.
    over = false; $('speedo').classList.remove('is-over');
    speed.known = false; speed.target = 0; speed.drawn = null;
  });
  window.addEventListener('pageshow', resume);
  window.addEventListener('pagehide', () => saveTrip(true));
  // Si le téléphone a refusé de garder l'écran allumé, on redemande au prochain toucher.
  document.addEventListener('pointerdown', () => { if (started && cfg.wake === 'on' && !wakeLock && 'wakeLock' in navigator) acquireWake(); }, { passive: true });

  // Fonctionnement hors connexion et mises à jour
  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').then((reg) => { swReg = reg; }).catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController) toast('Mise à jour installée : elle s\'appliquera au prochain lancement.', 6000);
    });
  }
}

function start(withDemo) {
  started = true;
  $('gate').hidden = true;
  document.querySelector('.app').inert = false;
  initAudio();
  acquireWake();
  if (withDemo) setDemo(true); else startGps();
  kick();
}
$('start-btn').addEventListener('click', () => start(false));
$('demo-btn').addEventListener('click', () => start(true));

boot();
