/* ==========================================================================
   RAV·Dash — module OBD-II (ELM327 sur Bluetooth BLE, via Web Bluetooth)
   --------------------------------------------------------------------------
   IMPORTANT :
   - Fonctionne avec un adaptateur ELM327 *BLE* (Bluetooth Low Energy),
     ex. Veepeak OBDCheck BLE, Vgate iCar Pro BLE 4.0.
     Les adaptateurs "Bluetooth classique" (SPP) ne sont PAS accessibles
     depuis un navigateur — Web Bluetooth ne parle qu'en BLE (GATT).
   - Nécessite HTTPS + Chrome/Edge sur Android. iPhone/Safari : Web Bluetooth
     n'existe pas → la connexion OBD n'est pas disponible sur iOS.
   - Lecture seule par défaut. L'effacement des codes défaut (mode 04) est
     possible mais protégé par confirmation.
   ========================================================================== */
'use strict';

const OBD = (() => {

  /* Profils de service BLE connus (service, écriture, notification).
     On les essaie dans l'ordre, puis on auto-détecte si aucun ne colle. */
  const KNOWN = [
    { s:'0000fff0-0000-1000-8000-00805f9b34fb', w:'0000fff2-0000-1000-8000-00805f9b34fb', n:'0000fff1-0000-1000-8000-00805f9b34fb' },
    { s:'0000ffe0-0000-1000-8000-00805f9b34fb', w:'0000ffe1-0000-1000-8000-00805f9b34fb', n:'0000ffe1-0000-1000-8000-00805f9b34fb' },
    { s:'0000ffe0-0000-1000-8000-00805f9b34fb', w:'0000ffe2-0000-1000-8000-00805f9b34fb', n:'0000ffe1-0000-1000-8000-00805f9b34fb' },
    { s:'6e400001-b5a3-f393-e0a9-e50e24dcca9e', w:'6e400002-b5a3-f393-e0a9-e50e24dcca9e', n:'6e400003-b5a3-f393-e0a9-e50e24dcca9e' }, // Nordic UART
  ];
  const ALL_SERVICES = [...new Set(KNOWN.map(k => k.s))];

  /* État interne */
  let device = null, server = null, writeCh = null, notifyCh = null;
  let connected = false, busy = false;
  let rxBuf = '';
  let pending = null;           // {resolve, reject, timer}
  const listeners = { data:[], status:[] };
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  /* Décodeurs de PID (mode 01). b = tableau d'octets de données. */
  const PIDS = {
    rpm:      { cmd:'010C', unit:'tr/min', dec:b => ((b[0]<<8)+b[1])/4 },
    speed:    { cmd:'010D', unit:'km/h',   dec:b => b[0] },
    coolant:  { cmd:'0105', unit:'°C',     dec:b => b[0]-40 },
    load:     { cmd:'0104', unit:'%',      dec:b => b[0]*100/255 },
    throttle: { cmd:'0111', unit:'%',      dec:b => b[0]*100/255 },
    intake:   { cmd:'010F', unit:'°C',     dec:b => b[0]-40 },
    maf:      { cmd:'0110', unit:'g/s',    dec:b => ((b[0]<<8)+b[1])/100 },
    fuelLvl:  { cmd:'012F', unit:'%',      dec:b => b[0]*100/255 },
    volt:     { cmd:'0142', unit:'V',      dec:b => ((b[0]<<8)+b[1])/1000 },
    fuelRate: { cmd:'015E', unit:'L/h',    dec:b => ((b[0]<<8)+b[1])/20 },
  };

  /* -------------------------------------------------- Événements */
  function on(evt, fn){ (listeners[evt] ||= []).push(fn); }
  function emit(evt, payload){ (listeners[evt]||[]).forEach(fn => { try { fn(payload); } catch(e){} }); }
  function setStatus(state, msg){ connected = (state==='connected'); emit('status', { state, msg }); }

  /* -------------------------------------------------- Réception BLE */
  function onNotify(e){
    const v = e.target.value;
    rxBuf += dec.decode(v);
    if (rxBuf.includes('>')){               // prompt ELM327 = fin de réponse
      const resp = rxBuf.replace('>','').trim();
      rxBuf = '';
      if (pending){ clearTimeout(pending.timer); const p = pending; pending = null; p.resolve(resp); }
    }
  }

  /* -------------------------------------------------- Envoi d'une commande */
  async function send(cmd, timeout = 4000){
    if (!writeCh) throw new Error('non connecté');
    // sérialise : une commande à la fois (l'ELM327 ne gère pas le parallèle)
    while (busy) await new Promise(r => setTimeout(r, 15));
    busy = true;
    try {
      rxBuf = '';
      const data = enc.encode(cmd + '\r');
      // écrit par morceaux de 20 octets (MTU BLE par défaut)
      for (let i=0;i<data.length;i+=20){
        const chunk = data.slice(i, i+20);
        if (writeCh.writeValueWithoutResponse) await writeCh.writeValueWithoutResponse(chunk);
        else await writeCh.writeValue(chunk);
      }
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject, timer:setTimeout(() => { pending = null; reject(new Error('timeout '+cmd)); }, timeout) };
      });
    } finally { busy = false; }
  }

  /* -------------------------------------------------- Parsing hex */
  function hexBytes(resp){
    // garde les paires hexadécimales, ignore "SEARCHING...", "NO DATA", espaces, retours ligne
    const cleaned = resp.replace(/[\r\n]+/g,' ').toUpperCase();
    if (cleaned.includes('NO DATA') || cleaned.includes('UNABLE') || cleaned.includes('STOPPED')) return null;
    const hex = cleaned.replace(/[^0-9A-F]/g,'');
    if (hex.length < 2) return null;
    const bytes = [];
    for (let i=0;i+1<hex.length;i+=2) bytes.push(parseInt(hex.substr(i,2),16));
    return bytes;
  }
  // extrait les octets de données après l'écho mode+PID (0x41 + pid)
  function dataAfter(bytes, pidHex){
    const mode = 0x40 + parseInt(pidHex.substr(0,2),16);   // 01 -> 41
    const pid  = parseInt(pidHex.substr(2,2),16);
    for (let i=0;i+1<bytes.length;i++){
      if (bytes[i]===mode && bytes[i+1]===pid) return bytes.slice(i+2);
    }
    return null;
  }

  /* -------------------------------------------------- Connexion */
  async function connect(){
    if (!('bluetooth' in navigator)) throw new Error('Web Bluetooth non supporté (iPhone/Safari non compatibles — utilise Chrome sur Android).');
    setStatus('connecting','Sélection de l\'adaptateur…');
    device = await navigator.bluetooth.requestDevice({
      acceptAllDevices:true, optionalServices:ALL_SERVICES
    });
    device.addEventListener('gattserverdisconnected', () => { setStatus('disconnected','Déconnecté'); });
    setStatus('connecting','Connexion…');
    server = await device.gatt.connect();

    // essaie les profils connus
    let profile = null;
    for (const k of KNOWN){
      try {
        const svc = await server.getPrimaryService(k.s);
        const w = await svc.getCharacteristic(k.w);
        const n = await svc.getCharacteristic(k.n);
        profile = { svc, w, n }; break;
      } catch(e){ /* profil suivant */ }
    }
    // auto-détection : un service avec une carac. notify + une carac. write
    if (!profile){
      const svcs = await server.getPrimaryServices();
      for (const svc of svcs){
        const chs = await svc.getCharacteristics();
        const n = chs.find(c => c.properties.notify || c.properties.indicate);
        const w = chs.find(c => c.properties.write || c.properties.writeWithoutResponse);
        if (n && w){ profile = { svc, w, n }; break; }
      }
    }
    if (!profile) throw new Error('Aucun service série BLE trouvé sur l\'adaptateur.');

    writeCh = profile.w; notifyCh = profile.n;
    await notifyCh.startNotifications();
    notifyCh.addEventListener('characteristicvaluechanged', onNotify);

    // init ELM327
    setStatus('connecting','Initialisation ELM327…');
    for (const c of ['ATZ','ATE0','ATL0','ATS0','ATH0','ATSP0']){
      try { await send(c, 3000); } catch(e){ /* certains ne répondent pas à ATZ */ }
    }
    try { await send('0100', 5000); } catch(e){}   // réveille le bus
    setStatus('connected','Connecté');
    return true;
  }

  async function disconnect(){
    try { await notifyCh?.stopNotifications(); } catch(e){}
    try { device?.gatt?.connected && device.gatt.disconnect(); } catch(e){}
    writeCh = notifyCh = server = null;
    setStatus('disconnected','Déconnecté');
  }

  /* -------------------------------------------------- Lecture d'un PID */
  async function read(name){
    const p = PIDS[name]; if (!p) return null;
    const resp = await send(p.cmd);
    const bytes = hexBytes(resp); if (!bytes) return null;
    const data = dataAfter(bytes, p.cmd); if (!data) return null;
    try { return { name, value:p.dec(data), unit:p.unit }; } catch(e){ return null; }
  }

  /* -------------------------------------------------- Boucle de sondage */
  let pollTimer = null;
  const poll = {
    set: ['rpm','speed','coolant','load','throttle','fuelLvl','intake','maf','fuelRate','volt'],
    idx: 0,
    latest: {},
  };
  function startPolling(intervalMs = 180){
    if (pollTimer) return;
    const step = async () => {
      if (!connected){ return; }
      // priorise le régime (lu 1 fois sur 2) pour une aiguille réactive
      let name;
      if (poll.idx % 2 === 0) name = 'rpm';
      else { name = poll.set[(Math.floor(poll.idx/2)) % poll.set.length]; }
      poll.idx++;
      try {
        const r = await read(name);
        if (r){
          poll.latest[name] = r.value;
          // conso instantanée estimée (L/100km) si on a MAF + vitesse, sinon fuelRate
          computeConsumption();
          emit('data', { ...poll.latest });
        }
      } catch(e){ /* ignore une lecture ratée */ }
    };
    pollTimer = setInterval(step, intervalMs);
  }
  function stopPolling(){ clearInterval(pollTimer); pollTimer = null; }

  function computeConsumption(){
    const L = poll.latest;
    let lph = null;
    if (typeof L.fuelRate === 'number' && L.fuelRate > 0) lph = L.fuelRate;
    else if (typeof L.maf === 'number' && L.maf > 0){
      // essence : densité ~820 g/L, AFR stœchio ~14.7
      lph = (L.maf * 3600) / (14.7 * 820);
    }
    if (lph != null){
      L.fuelLph = lph;
      if (typeof L.speed === 'number' && L.speed > 3) L.lp100 = (lph / L.speed) * 100;
      else L.lp100 = null;   // à l'arrêt : pas de L/100km pertinent
    }
  }

  /* -------------------------------------------------- Codes défaut (DTC) */
  function decodeDTC(bytes){
    const codes = [];
    // bytes = octets de données (après 0x43 et éventuel compteur)
    for (let i=0;i+1<bytes.length;i+=2){
      const a = bytes[i], b = bytes[i+1];
      if (a===0 && b===0) continue;
      const sys = ['P','C','B','U'][(a & 0xC0) >> 6];
      const d1  = (a & 0x30) >> 4;
      const d2  = a & 0x0F;
      const d3  = (b & 0xF0) >> 4;
      const d4  = b & 0x0F;
      codes.push(`${sys}${d1}${d2.toString(16)}${d3.toString(16)}${d4.toString(16)}`.toUpperCase());
    }
    return codes;
  }
  async function readDTC(){
    const resp = await send('03', 6000);
    const bytes = hexBytes(resp);
    if (!bytes) return [];
    const i = bytes.indexOf(0x43);
    const payload = i>=0 ? bytes.slice(i+1) : bytes;
    return decodeDTC(payload);
  }
  async function clearDTC(){            // efface les codes + éteint le voyant moteur
    const resp = await send('04', 6000);
    return /44|OK/i.test(resp);
  }

  return {
    get connected(){ return connected; },
    get available(){ return 'bluetooth' in navigator; },
    get latest(){ return poll.latest; },
    on, connect, disconnect, read, startPolling, stopPolling, readDTC, clearDTC,
  };
})();
