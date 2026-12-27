/* ==========================================================================
   RAV·Dash — logique du tableau de bord
   - Compteur de vitesse via GPS (Geolocation API)
   - Boussole / cap, altitude
   - Ordinateur de trajet (distance Haversine, moyenne, max, durées)
   - Horloge, météo (Open-Meteo, sans clé), thème jour/nuit auto
   - Wake Lock (écran allumé), plein écran, réglages persistants
   ========================================================================== */
'use strict';

/* ------------------------------------------------------------------ Utils */
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const CARDS = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSO','SO','OSO','O','ONO','NO','NNO'];
const cardinal = (deg) => CARDS[Math.round(((deg % 360) / 22.5)) % 16];

function toast(msg, ms = 2600){
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

/* Distance Haversine en mètres entre deux fixes GPS */
function haversine(a, b){
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const la1 = a.lat * rad, la2 = b.lat * rad;
  const h = Math.sin(dLat/2)**2 + Math.cos(la1)*Math.cos(la2)*Math.sin(dLon/2)**2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/* ------------------------------------------------------------- Réglages */
const DEFAULTS = { unit:'kmh', theme:'auto', wake:'on', size:'l' };
let cfg = { ...DEFAULTS };
try { cfg = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('ravdash.cfg') || '{}') }; } catch(e){}
function saveCfg(){ try { localStorage.setItem('ravdash.cfg', JSON.stringify(cfg)); } catch(e){} }

/* --------------------------------------------------------- État trajet */
const TRIP_KEY = 'ravdash.trip';
let trip = { dist:0, max:0, started:0, moving:0, sumSpeed:0, samples:0 };
try {
  const s = JSON.parse(localStorage.getItem(TRIP_KEY) || 'null');
  if (s && typeof s.dist === 'number') trip = s;
} catch(e){}
let saveTripT = 0;
function saveTrip(){
  const now = performance.now();
  if (now - saveTripT < 2000) return;        // throttle écriture
  saveTripT = now;
  try { localStorage.setItem(TRIP_KEY, JSON.stringify(trip)); } catch(e){}
}

/* ------------------------------------------------------------- Vitesse */
const MS_TO_KMH = 3.6;
const unitFactor = () => cfg.unit === 'mph' ? 0.621371 : 1;   // depuis km/h
const unitLabel  = () => cfg.unit === 'mph' ? 'mph' : 'km/h';
const SPEEDO_MAX_KMH = 180;                   // pleine échelle de l'arc
const ARC_LEN = 553;                          // 2πr * (3/4) approx. pour r=88

let lastFix = null;        // {lat,lon,t}
let displaySpeed = 0;      // km/h lissé
let wakeLock = null;
let geoWatch = null;

/* ------------------------------------------------------------- Horloge */
function tickClock(){
  const d = new Date();
  $('clock').textContent = d.toLocaleTimeString('fr-FR', {hour:'2-digit', minute:'2-digit'});
  $('date').textContent  = d.toLocaleDateString('fr-FR', {weekday:'long', day:'numeric', month:'long'});
  if (cfg.theme === 'auto') applyAutoTheme(d);
}

/* ------------------------------------------------------------- Thème */
let sun = null;   // {rise:Date, set:Date}
function applyAutoTheme(now = new Date()){
  let night;
  if (sun && sun.rise && sun.set){
    night = now < sun.rise || now > sun.set;
  } else {
    const h = now.getHours();
    night = h < 7 || h >= 19;
  }
  document.body.dataset.theme = night ? 'night' : 'day';
  $('btn-theme').textContent = night ? '🌙' : '☀️';
}
function applyTheme(){
  if (cfg.theme === 'auto') applyAutoTheme();
  else {
    document.body.dataset.theme = cfg.theme === 'day' ? 'day' : 'night';
    $('btn-theme').textContent = cfg.theme === 'day' ? '☀️' : '🌙';
  }
}

/* ------------------------------------------------------------- Rendu */
function renderSpeed(){
  const shown = Math.round(displaySpeed * unitFactor());
  $('speed-val').textContent = shown;
  $('speed-unit').textContent = unitLabel();
  const frac = clamp(displaySpeed / SPEEDO_MAX_KMH, 0, 1);
  $('sp-arc').style.strokeDashoffset = ARC_LEN * (1 - frac);
  // couleur : vert → bleu → rouge selon vitesse
  const arc = $('sp-arc');
  if (displaySpeed > 130) arc.style.stroke = 'var(--warn)';
  else if (displaySpeed > 90) arc.style.stroke = 'var(--accent)';
  else arc.style.stroke = 'var(--accent2)';
}

function renderTrip(){
  $('t-dist').textContent = (trip.dist / 1000 * unitFactor()).toFixed(1);
  $('t-max').textContent  = Math.round(trip.max * unitFactor());
  const avg = trip.samples ? (trip.sumSpeed / trip.samples) : 0;
  $('t-avg').textContent  = Math.round(avg * unitFactor());
  document.querySelectorAll('#t-avg').forEach(()=>{});
  // libellés d'unité dynamiques
  document.querySelectorAll('.view-trip .tc-u').forEach(el=>{
    if (el.previousSibling) {} // laissé statique côté HTML; on met à jour ci-dessous
  });
  $('t-time').textContent   = fmtDur(trip.started ? (Date.now() - trip.started) : 0);
  $('t-moving').textContent = fmtDur(trip.moving);
}
function fmtDur(ms){
  const s = Math.floor(ms/1000);
  const h = Math.floor(s/3600), m = Math.floor((s%3600)/60), ss = s%60;
  return h ? `${h}:${String(m).padStart(2,'0')}:${String(ss).padStart(2,'0')}`
           : `${String(m).padStart(2,'0')}:${String(ss).padStart(2,'0')}`;
}
function updateTripUnits(){
  const u = unitLabel();
  const cells = document.querySelectorAll('.view-trip .tc-u');
  // ordre dans le HTML : distance(km), v.moyenne, v.max
  if (cells[0]) cells[0].textContent = cfg.unit === 'mph' ? 'mi' : 'km';
  if (cells[1]) cells[1].textContent = u;
  if (cells[2]) cells[2].textContent = u;
}

/* ------------------------------------------------- Boucle d'animation */
let targetSpeed = 0;
function loop(){
  // lissage pour un aiguillage fluide
  displaySpeed += (targetSpeed - displaySpeed) * 0.18;
  if (Math.abs(targetSpeed - displaySpeed) < 0.1) displaySpeed = targetSpeed;
  renderSpeed();
  requestAnimationFrame(loop);
}

/* ------------------------------------------------------- Géolocalisation */
function onFix(pos){
  const c = pos.coords;
  const now = pos.timestamp || Date.now();
  setGps('ok', `GPS ±${Math.round(c.accuracy)} m`);
  $('set-acc').textContent = Math.round(c.accuracy);

  // Vitesse : préfère coords.speed (m/s), sinon calcul distance/temps
  let kmh = null;
  if (typeof c.speed === 'number' && !Number.isNaN(c.speed) && c.speed >= 0){
    kmh = c.speed * MS_TO_KMH;
  }
  const fix = { lat:c.latitude, lon:c.longitude, t:now };
  if (lastFix){
    const dt = (now - lastFix.t) / 1000;
    if (dt > 0.2){
      const d = haversine(lastFix, fix);            // mètres
      if (kmh === null && c.accuracy < 40) kmh = (d / dt) * MS_TO_KMH;
      // Accumuler distance seulement si fix fiable et déplacement réel
      if (c.accuracy < 35 && d > 1 && d < 500){
        trip.dist += d;
        trip.moving += dt * 1000;
      }
    }
  }
  if (kmh === null) kmh = 0;
  if (c.accuracy > 60) { kmh = Math.min(kmh, displaySpeed); setGps('weak', `GPS faible ±${Math.round(c.accuracy)} m`); }
  kmh = clamp(kmh, 0, 400);
  targetSpeed = kmh < 1.5 ? 0 : kmh;            // seuil anti-dérive à l'arrêt

  // Statistiques trajet
  if (!trip.started) trip.started = Date.now();
  if (targetSpeed > trip.max) trip.max = targetSpeed;
  if (targetSpeed > 2){ trip.sumSpeed += targetSpeed; trip.samples++; }

  // Cap & altitude
  if (typeof c.heading === 'number' && !Number.isNaN(c.heading) && targetSpeed > 3){
    $('heading-card').textContent = cardinal(c.heading);
    $('heading-deg').textContent  = Math.round(c.heading);
  }
  $('alt-val').textContent = (typeof c.altitude === 'number' && !Number.isNaN(c.altitude))
    ? Math.round(c.altitude) : '—';

  lastFix = fix;
  renderTrip();
  saveTrip();

  // Météo : premier fix + rafraîchissement toutes les 15 min
  maybeWeather(c.latitude, c.longitude);
}

function onFixErr(err){
  if (err.code === 1) setGps('err', 'GPS refusé');
  else if (err.code === 2) setGps('err', 'GPS indisponible');
  else setGps('weak', 'GPS…');
}
function setGps(cls, txt){
  const dot = $('gps-dot');
  dot.className = 'gps-dot' + (cls === 'ok' ? ' ok' : cls === 'weak' ? ' weak' : '');
  $('gps-txt').textContent = txt;
}

function startGeo(){
  if (!('geolocation' in navigator)){ setGps('err','Pas de GPS'); return; }
  if (geoWatch !== null) return;
  geoWatch = navigator.geolocation.watchPosition(onFix, onFixErr, {
    enableHighAccuracy:true, maximumAge:1000, timeout:15000
  });
}

/* ------------------------------------------------------------- Météo */
let wxLast = { lat:0, lon:0, t:0 };
const WMO = {
  0:['☀️','Dégagé'],1:['🌤️','Peu nuageux'],2:['⛅','Nuageux'],3:['☁️','Couvert'],
  45:['🌫️','Brouillard'],48:['🌫️','Brouillard givrant'],
  51:['🌦️','Bruine'],53:['🌦️','Bruine'],55:['🌦️','Bruine'],
  61:['🌧️','Pluie'],63:['🌧️','Pluie'],65:['🌧️','Forte pluie'],
  66:['🌧️','Pluie verglaçante'],67:['🌧️','Pluie verglaçante'],
  71:['🌨️','Neige'],73:['🌨️','Neige'],75:['❄️','Forte neige'],77:['🌨️','Grésil'],
  80:['🌦️','Averses'],81:['🌦️','Averses'],82:['⛈️','Fortes averses'],
  85:['🌨️','Averses neige'],86:['🌨️','Averses neige'],
  95:['⛈️','Orage'],96:['⛈️','Orage grêle'],99:['⛈️','Orage grêle']
};
function maybeWeather(lat, lon){
  const now = Date.now();
  const moved = Math.abs(lat - wxLast.lat) > 0.05 || Math.abs(lon - wxLast.lon) > 0.05;
  if (now - wxLast.t < 15*60*1000 && !moved && wxLast.t) return;
  wxLast = { lat, lon, t:now };
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}`
            + `&current=temperature_2m,weather_code&daily=sunrise,sunset&timezone=auto&forecast_days=1`;
  fetch(url).then(r => r.ok ? r.json() : Promise.reject(r.status)).then(d => {
    if (d.current){
      const code = d.current.weather_code;
      const [ic, desc] = WMO[code] || ['·','—'];
      $('wx-icon').textContent = ic;
      $('wx-temp').textContent = Math.round(d.current.temperature_2m);
      $('wx-desc').textContent = desc;
    }
    if (d.daily && d.daily.sunrise && d.daily.sunset){
      sun = { rise:new Date(d.daily.sunrise[0]), set:new Date(d.daily.sunset[0]) };
      if (cfg.theme === 'auto') applyAutoTheme();
    }
  }).catch(() => { /* hors-ligne : on garde l'affichage précédent */ });
}

/* ------------------------------------------------------------- Wake Lock */
async function requestWake(){
  if (cfg.wake !== 'on') return;
  if (!('wakeLock' in navigator)){ $('set-wake-state').textContent = 'non supporté'; return; }
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    $('set-wake-state').textContent = 'actif';
    wakeLock.addEventListener('release', () => { $('set-wake-state').textContent = 'relâché'; });
  } catch(e){ $('set-wake-state').textContent = 'refusé'; }
}
async function releaseWake(){ try { await wakeLock?.release(); wakeLock = null; } catch(e){} $('set-wake-state').textContent = 'désactivé'; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && cfg.wake === 'on' && !wakeLock) requestWake();
});

/* ------------------------------------------------------------- Plein écran */
function toggleFull(){
  if (!document.fullscreenElement){
    document.documentElement.requestFullscreen?.().catch(()=>toast('Plein écran non disponible'));
  } else document.exitFullscreen?.();
}

/* ------------------------------------------------------------- Vues / onglets */
function go(view){
  document.body.dataset.view = view;
  document.querySelectorAll('.view').forEach(v => v.hidden = (v.dataset.view !== view));
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('is-active', t.dataset.go === view));
  if (view === 'trip') renderTrip();
}

/* ------------------------------------------------------------- Segments réglages */
function bindSeg(id, key, after){
  const el = $(id);
  el.querySelectorAll('button').forEach(b => {
    b.classList.toggle('is-active', b.dataset.val === cfg[key]);
    b.addEventListener('click', () => {
      cfg[key] = b.dataset.val;
      el.querySelectorAll('button').forEach(x => x.classList.toggle('is-active', x === b));
      saveCfg();
      after && after();
    });
  });
}

/* ------------------------------------------------------------- Démarrage */
function boot(){
  // Réglages visuels initiaux
  document.body.dataset.size = cfg.size;
  applyTheme();
  updateTripUnits();
  renderSpeed();
  renderTrip();

  // Horloge
  tickClock();
  setInterval(tickClock, 1000);
  setInterval(renderTrip, 1000);

  // Boucle d'affichage
  requestAnimationFrame(loop);

  // Barre du haut
  $('btn-theme').addEventListener('click', () => {
    cfg.theme = (document.body.dataset.theme === 'night') ? 'day' : 'night';
    // bascule manuelle : sort du mode auto
    saveCfg(); applyTheme();
    $('seg-theme')?.querySelectorAll('button').forEach(x => x.classList.toggle('is-active', x.dataset.val === cfg.theme));
  });
  $('btn-full').addEventListener('click', toggleFull);
  $('btn-settings').addEventListener('click', () => { $('settings').hidden = false; });
  $('set-close').addEventListener('click', () => { $('settings').hidden = true; });
  $('settings').addEventListener('click', (e) => { if (e.target === $('settings')) $('settings').hidden = true; });

  // Onglets
  document.querySelectorAll('.tab').forEach(t => t.addEventListener('click', () => go(t.dataset.go)));

  // Réinitialiser trajet
  $('t-reset').addEventListener('click', () => {
    trip = { dist:0, max:0, started:Date.now(), moving:0, sumSpeed:0, samples:0 };
    saveTrip(); renderTrip(); toast('Trajet réinitialisé');
  });

  // Segments
  bindSeg('seg-unit','unit', () => { updateTripUnits(); renderSpeed(); renderTrip(); });
  bindSeg('seg-theme','theme', applyTheme);
  bindSeg('seg-size','size', () => { document.body.dataset.size = cfg.size; });
  bindSeg('seg-wake','wake', () => { cfg.wake === 'on' ? requestWake() : releaseWake(); });

  // Lanceurs : masquer tel:/sms: vides pour éviter page morte si pas de numéro
  // (laissés tels quels : l'utilisateur les personnalise dans le code)

  // --- OBD-II (données moteur) ---
  setupObd();

  // Service worker (installable / hors-ligne)
  if ('serviceWorker' in navigator){
    navigator.serviceWorker.register('sw.js').catch(()=>{});
  }
}

/* ------------------------------------------------------------- OBD-II */
const RPM_MAX = 7000;
function setupObd(){
  if (typeof OBD === 'undefined') return;

  // Disponibilité (iPhone/Safari : Web Bluetooth absent)
  if (!OBD.available){
    $('obd-warn').textContent = '⚠️ Web Bluetooth n\'est pas disponible sur cet appareil '
      + '(iPhone/Safari non compatibles). Utilise Chrome sur Android.';
    $('obd-connect-btn').disabled = true;
    $('obd-connect-btn').style.opacity = .5;
  }

  const show = (live) => { $('obd-disconnected').hidden = live; $('obd-live').hidden = !live; };

  $('obd-connect-btn').addEventListener('click', async () => {
    try {
      $('obd-status').textContent = 'Connexion…';
      await OBD.connect();            // geste utilisateur requis
      OBD.startPolling();
    } catch(e){
      $('obd-status').textContent = '❌ ' + (e.message || 'Échec de connexion');
    }
  });
  $('obd-disconnect-btn').addEventListener('click', () => OBD.disconnect());

  OBD.on('status', ({state, msg}) => {
    $('obd-status').textContent = msg;
    if (state === 'connected'){ show(true); $('obd-badge').textContent = '● connecté'; }
    else if (state === 'disconnected'){ show(false); OBD.stopPolling?.(); }
  });

  OBD.on('data', (d) => {
    if (typeof d.rpm === 'number'){
      $('rpm-val').textContent = Math.round(d.rpm);
      const arc = $('rpm-arc');
      const frac = clamp(d.rpm / RPM_MAX, 0, 1);
      arc.style.strokeDashoffset = ARC_LEN * (1 - frac);
      arc.style.stroke = d.rpm > 5500 ? 'var(--warn)' : d.rpm > 3800 ? 'var(--accent)' : 'var(--accent2)';
    }
    const set = (id, v, dec=0) => { if (typeof v === 'number') $(id).textContent = v.toFixed(dec); };
    set('o-coolant', d.coolant);
    set('o-load', d.load);
    set('o-throttle', d.throttle);
    set('o-fuel', d.fuelLvl);
    set('o-intake', d.intake);
    set('o-volt', d.volt, 1);
    set('o-speed', d.speed);
    if (typeof d.lp100 === 'number') $('o-lp100').textContent = d.lp100.toFixed(1);
    else if (d.fuelLph) $('o-lp100').textContent = '—';
  });

  // Codes défaut
  $('dtc-read').addEventListener('click', async () => {
    if (!OBD.connected){ toast('Connecte d\'abord l\'adaptateur'); return; }
    $('dtc-list').textContent = 'Lecture…';
    try {
      const codes = await OBD.readDTC();
      if (!codes.length){
        $('dtc-list').innerHTML = '<span class="dtc-ok">✓ Aucun code défaut enregistré.</span>';
        $('dtc-clear').hidden = true;
      } else {
        $('dtc-list').innerHTML = codes.map(c => `<span class="dtc-code">${c}</span>`).join('');
        $('dtc-clear').hidden = false;
      }
    } catch(e){ $('dtc-list').textContent = '❌ Lecture impossible : ' + (e.message||''); }
  });
  $('dtc-clear').addEventListener('click', async () => {
    // confirm() est fiable ici (page servie, pas dans un cadre sandbox)
    if (!confirm('Effacer les codes défaut et éteindre le voyant moteur ?\n\nÀ ne faire qu\'après avoir traité la panne : cela efface aussi les données de diagnostic.')) return;
    try {
      const ok = await OBD.clearDTC();
      toast(ok ? 'Codes effacés' : 'Échec de l\'effacement');
      if (ok){ $('dtc-list').textContent = 'Effacé. Relance « Lire » pour vérifier.'; $('dtc-clear').hidden = true; }
    } catch(e){ toast('Erreur : ' + (e.message||'')); }
  });
}

/* Écran d'accueil : clic requis pour permissions (GPS, wake lock, plein écran) */
$('start-btn').addEventListener('click', () => {
  $('gate').classList.add('hidden');
  startGeo();
  requestWake();
  // tente le plein écran (geste utilisateur requis)
  document.documentElement.requestFullscreen?.().catch(()=>{});
}, { once:true });

boot();
