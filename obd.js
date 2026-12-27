/* ==========================================================================
   RAV·Dash — module OBD-II : adaptateur ELM327 en Bluetooth LE (Web Bluetooth)

   Ce qu'il faut savoir :
   - Il faut un adaptateur ELM327 « Bluetooth LE / BLE / 4.0 ». Les adaptateurs
     Bluetooth « classique » ne sont pas visibles depuis un navigateur.
   - Web Bluetooth existe dans Chrome/Edge sur Android (et sur ordinateur).
     Safari sur iPhone ne le propose pas.
   - Lecture seule, sauf l'effacement des codes défaut, demandé explicitement.

   API : OBD.connect(), OBD.disconnect(), OBD.on('status'|'data', fn),
         OBD.readDTC(), OBD.clearDTC(), OBD.values, OBD.state, OBD.available
   ========================================================================== */
'use strict';

const OBD = (() => {

  /* ---------------------------------------------------------------- GATT */
  const U16 = (s) => `0000${s}-0000-1000-8000-00805f9b34fb`;
  /* Services « port série » rencontrés sur les adaptateurs ELM327 BLE.
     n = caractéristique de notification, w = caractéristique d'écriture. */
  const PROFILES = [
    { s: U16('fff0'), n: U16('fff1'), w: U16('fff2') },
    { s: U16('ffe0'), n: U16('ffe1'), w: U16('ffe1') },
    { s: U16('18f0'), n: U16('2af0'), w: U16('2af1') },
    { s: '6e400001-b5a3-f393-e0a9-e50e24dcca9e', n: '6e400003-b5a3-f393-e0a9-e50e24dcca9e', w: '6e400002-b5a3-f393-e0a9-e50e24dcca9e' },
    { s: '49535343-fe7d-4ae5-8fa9-9fafd205e455', n: '49535343-1e4d-4bd9-ba61-23c647249616', w: '49535343-8841-43f4-a8d4-ecbe34729bb3' },
    { s: 'e7810a71-73ae-499d-8c15-faa9aef0c3f2', n: 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f', w: 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f' },
  ];
  const SERVICES = [...new Set(PROFILES.map((p) => p.s))];

  /* ---------------------------------------------------------------- PID (mode 01, SAE J1979) */
  const PIDS = {
    rpm:      { pid: 0x0C, len: 2, f: (a, b) => (a * 256 + b) / 4 },        // tr/min
    speed:    { pid: 0x0D, len: 1, f: (a) => a },                           // km/h
    coolant:  { pid: 0x05, len: 1, f: (a) => a - 40 },                      // °C
    load:     { pid: 0x04, len: 1, f: (a) => a * 100 / 255 },               // %
    throttle: { pid: 0x11, len: 1, f: (a) => a * 100 / 255 },               // %
    intake:   { pid: 0x0F, len: 1, f: (a) => a - 40 },                      // °C
    maf:      { pid: 0x10, len: 2, f: (a, b) => (a * 256 + b) / 100 },      // g/s
    fuel:     { pid: 0x2F, len: 1, f: (a) => a * 100 / 255 },               // %
    volt:     { pid: 0x42, len: 2, f: (a, b) => (a * 256 + b) / 1000 },     // V
    fuelRate: { pid: 0x5E, len: 2, f: (a, b) => (a * 256 + b) / 20 },       // L/h
  };
  const FAST = ['rpm', 'speed'];                                 // lus à chaque tour
  const FLOW = ['fuelRate', 'maf'];                              // débit : un seul des deux, à chaque tour
  const SLOW = ['coolant', 'load', 'throttle', 'fuel', 'intake', 'volt'];   // un par tour, à tour de rôle

  /* Essence : 14,7 g d'air par g de carburant, environ 745 g par litre. */
  const MAF_TO_LPH = 3600 / (14.7 * 745);

  /* ---------------------------------------------------------------- état */
  let device = null, writeCh = null, notifyCh = null;
  let state = 'off';                       // 'off' | 'connecting' | 'on'
  let wantOpen = false;                    // l'utilisateur veut rester connecté
  let session = 0;                         // change à chaque (dé)connexion
  let rx = '';
  let waiter = null;                       // commande en attente de l'invite « > »
  let promptPending = false;               // une commande est partie, son invite n'est pas revenue
  let chain = Promise.resolve();
  let supported = null;                    // Set des PID annoncés par le véhicule, ou null si inconnu
  let misses = {}, disabledAt = {};
  let reconnecting = false;
  let isCan = null;
  let hdr = false;                         // identifiant du calculateur affiché en tête de chaque ligne (ATH1)
  let fails = {};
  let values = {};
  let stamp = {};                          // heure de la dernière lecture de chaque valeur
  let source = {};                         // calculateur retenu pour chaque donnée
  let absentAt = {};                       // depuis quand ce calculateur manque dans les réponses
  let echoOff = false;                     // l'adaptateur a accepté ATE0
  let needInit = false, reinitAfter = 0;   // l'adaptateur s'est réinitialisé tout seul : réglages à refaire
  let ecuCount = 1;                        // nombre de calculateurs qui répondent
  let slowSet = false;                     // délai d'attente allongé (ATSTFF) resté en place
  let lphSmooth = null;
  const listeners = { status: [], data: [] };
  const log = [];
  const enc = new TextEncoder();
  let dec = new TextDecoder();

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function note(dir, text) { log.push(dir + ' ' + text.replace(/[\r\n]+/g, '␍')); if (log.length > 80) log.shift(); }
  function on(evt, fn) { listeners[evt].push(fn); }
  function emit(evt, payload) { listeners[evt].forEach((fn) => { try { fn(payload); } catch (e) { console.error(e); } }); }
  function setState(s, msg) { state = s; emit('status', { state: s, msg: msg || '' }); }

  /* ---------------------------------------------------------------- liaison série */
  function onNotify(e) {
    const v = e.target.value;
    rx += dec.decode(v, { stream: true }).replace(/\0/g, '');
    let i;
    while ((i = rx.indexOf('>')) >= 0) {
      const text = rx.slice(0, i);
      rx = rx.slice(i + 1);
      promptPending = false;
      note('<', text);
      if (waiter) { const w = waiter; waiter = null; clearTimeout(w.timer); w.resolve(text); }
    }
  }

  async function write(text) {
    const data = enc.encode(text);
    const p = writeCh.properties || {};
    for (let i = 0; i < data.length; i += 20) {
      const chunk = data.slice(i, i + 20);
      if (p.writeWithoutResponse && writeCh.writeValueWithoutResponse) await writeCh.writeValueWithoutResponse(chunk);
      else if (writeCh.writeValueWithResponse) await writeCh.writeValueWithResponse(chunk);
      else await writeCh.writeValue(chunk);
    }
  }

  /* Envoie une commande et attend l'invite « > ». Une seule commande à la fois :
     l'ELM327 abandonne la commande en cours s'il reçoit autre chose. */
  function exec(cmd, timeout = 2500) {
    const mine = session;
    const run = async () => {
      if (mine !== session || !writeCh) throw new Error('liaison fermée');
      if (promptPending) {                              // la commande précédente a expiré : laisser arriver sa réponse
        const until = Date.now() + 3000;
        while (promptPending && Date.now() < until) await sleep(25);
        if (mine !== session || !writeCh) throw new Error('liaison fermée');
      }
      rx = '';
      promptPending = true;
      note('>', cmd);
      const answer = new Promise((resolve, reject) => {
        waiter = {
          resolve, reject,
          timer: setTimeout(() => { if (waiter) { waiter = null; reject(new Error('pas de réponse à ' + cmd)); } }, timeout),
        };
      });
      try { await write(cmd + '\r'); }
      catch (e) { if (waiter) { clearTimeout(waiter.timer); waiter = null; } promptPending = false; throw e; }
      return answer;
    };
    const p = chain.then(run, run);
    chain = p.catch(() => {});
    return p;
  }

  /* ---------------------------------------------------------------- lecture des réponses */
  const ERR = /NO DATA|UNABLE TO CONNECT|CAN ERROR|BUS ERROR|BUS BUSY|FB ERROR|DATA ERROR|BUFFER FULL|STOPPED|ACT ALERT|LV RESET|LP ALERT|RX ERROR|^ERR\d+|^\?$/;
  const toBytes = (hex) => { const b = []; for (let i = 0; i + 1 < hex.length; i += 2) b.push(parseInt(hex.substr(i, 2), 16)); return b; };

  /* Transforme le texte brut en messages : un tableau d'octets par calculateur,
     avec sa propriété .ecu (identifiant du calculateur, ou null s'il est inconnu).
     Gère : « SEARCHING... », erreurs, plusieurs calculateurs, et les réponses longues,
     - avec en-têtes (bus CAN) : « 7E8 10 0A 43 … », « 7E8 21 … » (trames ISO-TP) ;
     - sans en-têtes : « 00A », « 0: … », « 1: … ». */
  function parse(raw, withHeaders = hdr) {
    const out = { msgs: [], error: null, incomplete: false };
    let multi = null;
    const open = {};                                   // réponse longue en cours, par calculateur
    for (const line of raw.split(/[\r\n]+/)) {
      const up = line.trim().toUpperCase();
      if (!up) continue;
      if (/^SEARCHING|^BUS INIT/.test(up)) { if (/ERROR/.test(up)) out.error = up; continue; }
      if (ERR.test(up)) { out.error = out.error || up; continue; }
      const c = up.replace(/\s+/g, '');
      if (withHeaders) {
        const h = /^([0-9A-F]{3})((?:[0-9A-F]{2})+)$/.exec(c);
        if (!h) { if (/^[0-9A-F]+$/.test(c)) out.incomplete = true; continue; }      // ligne coupée en route
        const ecu = h[1], d = toBytes(h[2]), type = d[0] >> 4;
        if (type === 0) {
          if (d.length - 1 < (d[0] & 15)) out.incomplete = true;                     // moins d'octets qu'annoncé
          out.msgs.push({ ecu, len: Infinity, bytes: d.slice(1, 1 + (d[0] & 15)) });
        }
        else if (type === 1) { open[ecu] = { ecu, len: ((d[0] & 15) << 8) | d[1], bytes: d.slice(2) }; out.msgs.push(open[ecu]); }
        else if (type === 2 && open[ecu]) open[ecu].bytes.push(...d.slice(1));
        else if (type === 2) out.incomplete = true;    // suite d'une réponse longue dont le début manque
        continue;
      }
      if (/^[0-9A-F]{3}$/.test(c)) { multi = { len: parseInt(c, 16), bytes: [] }; out.msgs.push(multi); continue; }
      const m = /^[0-9A-F]:([0-9A-F]*)$/.exec(c);
      if (m) {
        if (!multi) { multi = { len: Infinity, bytes: [] }; out.msgs.push(multi); }
        multi.bytes.push(...toBytes(m[1]));
        continue;
      }
      // Ligne simple (un autre calculateur peut répondre au milieu d'une réponse longue : celle-ci reste ouverte).
      if (/^[0-9A-F]+$/.test(c)) {
        if (c.length % 2 === 0) out.msgs.push({ len: Infinity, bytes: toBytes(c) }); else out.incomplete = true;
      }
    }
    const whole = (x) => x.len === Infinity || x.bytes.length >= x.len;
    if (!out.msgs.every(whole)) out.incomplete = true; // une réponse longue a perdu une trame
    out.msgs = out.msgs
      .filter(whole)
      .map((x) => {
        const b = x.len < x.bytes.length ? x.bytes.slice(0, x.len) : x.bytes;
        b.ecu = x.ecu || null;
        return b;
      }).filter((b) => b.length);
    return out;
  }

  async function query(cmd, timeout) {
    let raw = await exec(cmd, timeout);
    // Écho de la commande (adaptateur qui ignore ATE0, ou qui vient de se réinitialiser) : à retirer,
    // sinon « 0100 » serait lu comme une réponse du véhicule.
    const m = /^\s*([^\r\n]*)[\r\n]+/.exec(raw);
    if (m && m[1].replace(/\s+/g, '').toUpperCase() === cmd) { raw = raw.slice(m[0].length); if (echoOff) needInit = true; }
    if (/LV RESET|ERR94/i.test(raw)) needInit = true;
    return parse(raw);
  }

  /* Réponses au mode 01 pour un PID : données de chaque calculateur qui a répondu,
     calculateur moteur (7E8, le plus petit identifiant) en premier quand il est connu.
     Sur une hybride, le calculateur hybride répond aussi : sans ce tri, la valeur
     affichée pourrait changer de source d'une lecture à l'autre. */
  function pidPayloads(res, pid) {
    return res.msgs.filter((b) => b[0] === 0x41 && b[1] === pid)
      .sort((a, b) => String(a.ecu || '').localeCompare(String(b.ecu || '')))
      .map((b) => b.slice(2));
  }

  /* Lit un PID. Renvoie 'ok' (valeur rangée dans values), 'nodata' (le véhicule
     dit ne pas avoir cette donnée) ou 'fail' (pas de réponse exploitable).
     Le calculateur moteur (le plus petit identifiant) est toujours préféré. S'il manque dans
     une réponse, on ne bascule pas tout de suite sur la valeur d'un autre ; dès qu'il
     répond de nouveau, c'est lui qu'on affiche. */
  async function sample(name, mine) {
    const d = PIDS[name];
    try {
      const res = await query('01' + d.pid.toString(16).toUpperCase().padStart(2, '0'));
      if (mine !== session) return 'fail';
      const ok = res.msgs.filter((b) => b[0] === 0x41 && b[1] === d.pid && b.length - 2 >= d.len)
        .sort((a, b) => String(a.ecu || '').localeCompare(String(b.ecu || '')));
      if (ok.length) {
        const m = ok[0];
        if (source[name] != null && String(m.ecu) > source[name]) {
          // Le calculateur retenu manque : on patiente 10 s avant d'en accepter un autre.
          if (!absentAt[name]) absentAt[name] = Date.now();
          if (Date.now() - absentAt[name] < 10000) return 'fail';
        }
        source[name] = m.ecu; absentAt[name] = 0;
        values[name] = d.f(m[2], m[3]); stamp[name] = Date.now(); misses[name] = 0; fails[name] = 0;
        return 'ok';
      }
      if (res.msgs.some((b) => b[0] === 0x7F && b[1] === 0x01)) return 'nodata';     // refus explicite du calculateur
      return res.error && /NO DATA/.test(res.error) ? 'nodata' : 'fail';
    } catch (e) { return 'fail'; }
  }

  /* ---------------------------------------------------------------- connexion */
  function pickChars(chars, prof) {
    const canN = (c) => c.properties.notify || c.properties.indicate;
    const canW = (c) => c.properties.write || c.properties.writeWithoutResponse;
    const n = chars.find((c) => prof && c.uuid === prof.n && canN(c)) || chars.find(canN);
    const w = chars.find((c) => prof && c.uuid === prof.w && canW(c)) || chars.find(canW);
    return n && w ? { n, w } : null;
  }

  const LINK_LOST = 'La liaison Bluetooth avec l\'adaptateur a été coupée. Réessaie.';

  async function openGatt(mine) {
    const server = await device.gatt.connect();
    if (mine !== session) {                                        // déconnexion demandée pendant la connexion
      if (state === 'off') { try { device.gatt.disconnect(); } catch (e) { /* rien */ } }
      throw new Error('liaison fermée');
    }
    let found = null;
    for (const prof of PROFILES) {
      try {
        const svc = await server.getPrimaryService(prof.s);
        found = pickChars(await svc.getCharacteristics(), prof);
        if (found) break;
      } catch (e) { /* service absent : profil suivant */ }
      if (!device.gatt.connected) break;
    }
    if (!found && device.gatt.connected) {
      let svcs = [];
      try { svcs = await server.getPrimaryServices(); } catch (e) { /* aucun service autorisé */ }
      for (const svc of svcs) {
        try { found = pickChars(await svc.getCharacteristics(), null); } catch (e) { /* suivant */ }
        if (found || !device.gatt.connected) break;
      }
    }
    if (mine !== session) throw new Error('liaison fermée');
    if (!found) throw new Error(device.gatt.connected ? 'Cet appareil ne ressemble pas à un adaptateur OBD-II Bluetooth LE compatible.' : LINK_LOST);
    writeCh = found.w; notifyCh = found.n;
    rx = ''; waiter = null; promptPending = false; dec = new TextDecoder();
    chain = Promise.resolve();
    notifyCh.addEventListener('characteristicvaluechanged', onNotify);
    await notifyCh.startNotifications();
  }

  /* Numéro du protocole trouvé par l'adaptateur (6 à 9 : bus CAN). NaN s'il est inconnu. */
  async function readProtocol() {
    try {
      const lines = (await exec('ATDPN', 2000)).split(/[\r\n]+/).map((l) => l.trim().toUpperCase()).filter(Boolean);
      const m = /^A?([1-9A-C])$/.exec(lines[lines.length - 1] || '');
      if (!m) return NaN;
      const proto = parseInt(m[1], 16);
      isCan = proto >= 6;
      return proto;
    } catch (e) { return NaN; }
  }

  async function initElm() {
    needInit = false; echoOff = false;
    let alive = false;
    try { await exec('ATZ', 4000); alive = true; } catch (e) { /* certains clones ne renvoient pas d'invite après ATZ */ }
    await sleep(150);
    for (const c of ['ATE0', 'ATL0', 'ATS0', 'ATH0', 'ATAT1', 'ATSP0']) {
      try {
        let r = await exec(c, 2000);
        alive = true;
        if (c === 'ATE0') {
          if (!/OK/i.test(r)) r = await exec(c, 2000);                 // parfois perdue juste après la réinitialisation
          echoOff = /OK/i.test(r);
        }
      } catch (e) { /* commande ignorée par certains clones */ }
      if (!alive) {                                                  // ni ATZ ni ATE0 n'ont eu de réponse
        throw new Error(device.gatt.connected ? 'Cet appareil ne répond pas comme un adaptateur OBD-II (ELM327).' : LINK_LOST);
      }
    }
    // Premier échange avec le véhicule : la recherche du protocole peut durer plusieurs secondes.
    supported = null; misses = {}; disabledAt = {}; fails = {}; source = {}; absentAt = {}; isCan = null; hdr = false;
    const answered = (r) => !!r && pidPayloads(r, 0x00).length > 0;
    let res = null;
    for (let attempt = 0; attempt < 2 && !answered(res); attempt++) {
      try { res = await query('0100', 12000); } catch (e) { res = null; }
    }
    if (!answered(res)) {
      if (!device.gatt.connected) throw new Error(LINK_LOST);
      throw new Error('Adaptateur trouvé, mais le véhicule ne répond pas. Mets le contact (ou démarre) puis réessaie.');
    }
    // Écho toujours là alors que ATE0 a été accepté : cet adaptateur ne sait pas le couper.
    // query() le retire ; il ne doit plus être pris pour le signe d'une réinitialisation.
    if (needInit) { echoOff = false; needInit = false; }
    const proto = await readProtocol();
    // Bus CAN à identifiants courts (cas des Toyota récentes) : faire afficher l'identifiant
    // du calculateur devant chaque réponse. Si l'adaptateur ne suit pas, on revient en arrière.
    if (proto === 6 || proto === 8) {
      try {
        await exec('ATH1', 2000);
        hdr = true;
        const check = await query('0100', 4000);
        if (check.msgs.some((m) => m.ecu && m[0] === 0x41)) res = check;
        else { hdr = false; await exec('ATH0', 2000); }
      } catch (e) {
        hdr = false;
        try { await exec('ATH0', 2000); } catch (e2) { /* rien */ }
      }
    }
    ecuCount = Math.max(1, pidPayloads(res, 0x00).length);
    const set = new Set();
    const addMask = (base, r) => {
      let more = false;
      for (const p of pidPayloads(r, base)) {
        for (let i = 0; i < 32 && i < p.length * 8; i++) {
          if (p[i >> 3] & (0x80 >> (i & 7))) { set.add(base + i + 1); if (i === 31) more = true; }
        }
      }
      return more;
    };
    try {
      if (addMask(0x00, res) && addMask(0x20, await query('0120', 3000))) addMask(0x40, await query('0140', 3000));
      if (set.size) supported = set;
    } catch (e) { /* liste inconnue : on sondera tout */ }
  }

  function supports(name) {
    if (supported && !supported.has(PIDS[name].pid)) return false;
    if ((misses[name] || 0) >= 3) {
      if (Date.now() - (disabledAt[name] || 0) < 60000) return false;
      misses[name] = 2;                                // nouvel essai une fois par minute
    }
    return true;
  }

  async function connect() {
    if (!('bluetooth' in navigator)) throw new Error('Bluetooth indisponible dans ce navigateur.');
    if (state !== 'off') return;
    wantOpen = true;
    setState('connecting', 'Choisis ton adaptateur dans la liste…');
    try {
      device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: SERVICES });
    } catch (e) {
      wantOpen = false;
      setState('off', e && e.name === 'NotFoundError' ? '' : 'Sélection impossible : ' + (e && e.message || e));
      return;
    }
    device.addEventListener('gattserverdisconnected', onLost);
    await open('Connexion à ' + (device.name || 'l\'adaptateur') + '…');
  }

  async function open(msg) {
    const mine = ++session;
    setState('connecting', msg);
    try {
      await openGatt(mine);
      if (mine !== session) return;
      setState('connecting', 'Dialogue avec le véhicule…');
      await initElm();
      if (mine !== session) return;
      values = {}; stamp = {}; lphSmooth = null;
      setState('on', device.name || 'Adaptateur connecté');
      pollLoop(mine);
    } catch (e) {
      if (mine !== session) return;
      const text = e && e.message || String(e);
      closeLink();
      wantOpen = false;
      setState('off', text);
    }
  }

  function closeLink() {
    session++;
    failPending('liaison fermée');
    try { notifyCh && notifyCh.removeEventListener('characteristicvaluechanged', onNotify); } catch (e) { /* rien */ }
    writeCh = notifyCh = null;
    promptPending = false;
    values = {}; stamp = {}; lphSmooth = null;         // rien de la session qui se termine ne doit réapparaître
    // Sans condition : cela annule aussi une connexion encore en cours d'établissement.
    try { if (device) device.gatt.disconnect(); } catch (e) { /* rien */ }
  }

  function disconnect() {
    wantOpen = false;
    closeLink();
    setState('off', '');
  }

  function failPending(why) {
    if (waiter) { clearTimeout(waiter.timer); const w = waiter; waiter = null; w.reject(new Error(why)); }
  }

  /* Liaison perdue sans que l'utilisateur l'ait demandé (adaptateur en veille,
     contact coupé…) : quelques tentatives de reconnexion, puis on abandonne. */
  async function onLost() {
    if (!wantOpen || reconnecting) return;
    if (state === 'connecting') { failPending('liaison perdue'); return; }   // pendant l'ouverture : open() conclut
    reconnecting = true;
    closeLink();
    let done = false;
    for (let i = 1; i <= 4 && wantOpen && !done; i++) {
      setState('connecting', 'Liaison perdue — reconnexion (' + i + '/4)…');
      await sleep(1500 * i);
      if (!wantOpen) break;
      const mine = ++session;
      try { await openGatt(mine); await initElm(); if (mine !== session) break; done = true; }
      catch (e) { if (mine === session) closeLink(); }
    }
    reconnecting = false;
    if (done) { values = {}; stamp = {}; lphSmooth = null; setState('on', device.name || 'Adaptateur connecté'); pollLoop(session); }
    else if (wantOpen) { wantOpen = false; setState('off', 'Liaison perdue avec l\'adaptateur.'); }
  }

  /* ---------------------------------------------------------------- sondage */
  /* Publie les valeurs lues. Une valeur qui n'a pas été relue depuis trop longtemps est retirée :
     mieux vaut un tiret qu'un chiffre périmé (surtout pour la vitesse, reprise par le compteur). */
  const STALE_FAST = 4000, STALE_SLOW = 25000;
  function publish() {
    const v = values;
    const now = Date.now();
    for (const n of Object.keys(PIDS)) {
      if (n in v && now - (stamp[n] || 0) > (FAST.includes(n) || FLOW.includes(n) ? STALE_FAST : STALE_SLOW)) delete v[n];
    }
    let lph = null;
    if (typeof v.rpm === 'number' && v.rpm < 50) lph = 0;   // moteur thermique arrêté (hybride en électrique)
    else if (typeof v.fuelRate === 'number') lph = v.fuelRate;
    else if (typeof v.maf === 'number') lph = v.maf * MAF_TO_LPH;
    if (lph == null) { delete v.lph; delete v.lp100; lphSmooth = null; }
    else {
      lphSmooth = lphSmooth == null ? lph : lphSmooth + (lph - lphSmooth) * 0.3;
      v.lph = lphSmooth;
      v.lp100 = typeof v.speed === 'number' && v.speed >= 5 ? (lphSmooth / v.speed) * 100 : null;
    }
    emit('data', { ...v });
  }

  const QUIET_MS = 5 * 60000;
  async function pollLoop(mine) {
    let slow = 0, silent = 0, silentSince = 0;
    while (mine === session && state === 'on') {
      // L'adaptateur s'est réinitialisé tout seul (tension basse…) : ses réglages sont à refaire.
      if (needInit && Date.now() >= reinitAfter) {
        try { await initElm(); reinitAfter = Date.now() + 10000; }
        catch (e) { needInit = true; reinitAfter = Date.now() + 60000; /* véhicule muet : nouvel essai dans une minute */ }
        if (mine !== session) return;
      }
      if (slowSet) await normalWait();
      let names;
      if (silent >= 4) names = [FAST.find(supports) || 'rpm'];      // véhicule muet : une seule question, de loin en loin
      else {
        names = FAST.filter(supports);
        const flow = FLOW.find(supports);
        if (flow) names.push(flow);
        const pool = SLOW.filter(supports);
        if (pool.length) names.push(pool[slow % pool.length]);
      }
      slow++;
      let ok = 0;
      const nodata = [];
      for (const n of names) {
        const r = await sample(n, mine);
        if (mine !== session) return;
        if (r === 'ok') { ok++; continue; }
        if (r === 'nodata') nodata.push(n);
        fails[n] = (fails[n] || 0) + 1;
        if (fails[n] >= 3) delete values[n];           // ne pas laisser une valeur périmée à l'écran
        publish();                                     // sans attendre la fin du tour, qui peut durer
      }
      if (ok) {
        silent = 0;
        // le véhicule répond : un « NO DATA » répété signifie que cette donnée n'existe pas
        for (const n of nodata) {
          misses[n] = (misses[n] || 0) + 1;
          if (misses[n] >= 3) { delete values[n]; disabledAt[n] = Date.now(); }
        }
      } else {
        if (!silent) silentSince = Date.now();
        if (++silent >= 4) {                           // plus rien ne répond : contact coupé
          const volt = supports('volt') ? null : values.volt, at = stamp.volt;       // mesurée par l'adaptateur : reste valable
          values = {}; stamp = {}; lphSmooth = null;
          if (volt != null) { values.volt = volt; stamp.volt = at; }
        }
        // Contact coupé depuis longtemps : on arrête d'interroger la voiture (inutile de tenir ses calculateurs éveillés).
        if (Date.now() - silentSince > QUIET_MS) {
          wantOpen = false; closeLink();
          setState('off', 'Aucune réponse du véhicule depuis 5 minutes : adaptateur déconnecté. Remets le contact puis reconnecte-le.');
          return;
        }
      }
      // tension : repli sur la mesure de l'adaptateur si le véhicule ne la fournit pas
      if (!supports('volt') && slow % (silent >= 4 ? 3 : 8) === 1) {
        try {
          const m = /(\d+\.\d)\s*V/i.exec(await exec('ATRV', 1500));
          if (mine !== session) return;
          if (m) { values.volt = parseFloat(m[1]); stamp.volt = Date.now(); }
        } catch (e) { /* rien */ }
      }
      publish();
      await sleep(ok ? 40 : silent >= 4 ? 5000 : 800);
    }
  }

  /* ---------------------------------------------------------------- codes défaut */
  function decodeDtcs(res, sid) {
    const codes = [];
    for (const b of res.msgs) {
      if (b[0] !== sid) continue;
      let body = b.slice(1);
      // Sur bus CAN, le premier octet est le nombre de codes. Protocole inconnu : parité de la longueur.
      const counted = isCan === true || (isCan === null && body.length % 2 === 1);
      if (counted) body = body.slice(1, 1 + body[0] * 2);
      for (let i = 0; i + 1 < body.length; i += 2) {
        const a = body[i], c = body[i + 1];
        if (!a && !c) continue;
        const code = 'PCBU'[a >> 6] + ((a >> 4) & 3) + (a & 15).toString(16) + (c >> 4).toString(16) + (c & 15).toString(16);
        codes.push(code.toUpperCase());
      }
    }
    return [...new Set(codes)];
  }

  /* Pour une requête rare et importante : laisse au véhicule une seconde pour répondre
     (au lieu de 0,2 s), puis remet le délai d'attente normal de l'adaptateur. */
  async function patient(fn) {
    try { await exec('ATSTFF', 1500); } catch (e) { /* réglage refusé : tant pis */ }
    try { return await fn(); }
    finally { slowSet = true; await normalWait(); }
  }
  async function normalWait() {
    try { await exec('ATST00', 1500); slowSet = false; } catch (e) { /* pollLoop réessaiera */ }
  }
  const fault = (msg, extra) => Object.assign(new Error(msg), extra || {});

  /* Réponse coupée : moins d'octets que le nombre de codes annoncé (bus CAN), ou un code à moitié (autres protocoles). */
  const cut = (b) => (isCan === true ? b.length < 2 || b.length < 2 + 2 * b[1] : isCan === false && b.length % 2 === 0);

  /* Lit les codes d'un mode (03, 07 ou 0A). Renvoie { codes, refused, busy } :
     - refused : un calculateur a refusé de répondre, busy : un calculateur est resté occupé
       (les codes des autres sont donnés, mais la liste est peut-être incomplète).
     Une réponse abîmée ou coupée donne une erreur, jamais une liste vide. */
  async function readCodes(cmd, sid) {
    const svc = sid - 0x40;
    for (let attempt = 0; ; attempt++) {
      const res = await patient(() => query(cmd, 6000));
      const positive = res.msgs.filter((b) => b[0] === sid);
      if (res.incomplete || positive.some(cut) || (res.msgs.length && res.error && /DATA ERROR|RX ERROR|BUFFER FULL|CAN ERROR/.test(res.error))) {
        throw fault('réponse incomplète, réessaie');
      }
      const neg = res.msgs.filter((b) => b[0] === 0x7F && b[1] === svc);
      // 78 : « réponse en préparation » ; 21 : « occupé, répète ». Le calculateur a-t-il répondu depuis ?
      // Sans identifiants, on compare le nombre de réponses au nombre de calculateurs connus.
      const busy = neg.filter((b) => b[2] === 0x78 || b[2] === 0x21)
        .some((b) => (b.ecu == null ? positive.length < ecuCount : !positive.some((p) => p.ecu === b.ecu)));
      if (busy && attempt < 2) { await sleep(1000); continue; }
      const codes = decodeDtcs(res, sid);
      if (busy && !codes.length) throw fault('un calculateur n\'a pas pu répondre, réessaie');
      const no = neg.filter((b) => b[2] !== 0x78 && b[2] !== 0x21);
      if (!positive.length) {
        // 10, 11, 12, 31, 7F : ce calculateur ne connaît pas ce mode.
        if (no.length) throw fault('le véhicule a refusé la lecture', { unsupported: no.every((b) => [0x10, 0x11, 0x12, 0x31, 0x7F].includes(b[2])) });
        const nodata = !!res.error && /NO DATA/.test(res.error);
        if (nodata && isCan !== true) {
          // Anciens protocoles : pas de réponse = pas de code, à condition que le véhicule soit bien là.
          if (pidPayloads(await query('0100', 5000), 0x00).length) return { codes: [], refused: false, busy: false };
        }
        if (res.error && /UNABLE|NO DATA|CAN ERROR|BUS/.test(res.error)) throw fault('le véhicule ne répond pas (contact mis ?)', { nodata });
        throw fault('réponse illisible, réessaie');
      }
      // 11 et 12 : mode absent de ce calculateur, qui n'a donc aucun code à donner.
      return { codes, refused: no.some((b) => b[2] !== 0x11 && b[2] !== 0x12), busy };
    }
  }

  /* Renvoie { stored, partial, pending, permanent, pendingError, permanentError } : codes confirmés
     (mode 03 ; partial : un calculateur n'a pas répondu), en attente de confirmation (mode 07) et
     permanents (mode 0A, que l'effacement ne supprime pas).
     Les modes 07 et 0A sont facultatifs : leur absence n'est pas une erreur, une lecture ratée si. */
  async function readDTC() {
    if (state !== 'on') throw new Error('adaptateur non connecté');
    if (isCan === null) await readProtocol();          // protocole encore inconnu à la connexion
    const main = await readCodes('03', 0x43);
    const stored = main.codes;
    let dead = false;
    const optional = async (cmd, sid) => {
      if (dead) return { codes: [], error: true };     // l'adaptateur ne répond plus : inutile de faire attendre
      try {
        const r = await readCodes(cmd, sid);
        return { codes: r.codes.filter((c) => !stored.includes(c)), error: r.busy };
      } catch (e) {
        dead = /^pas de réponse/.test(e && e.message || '');
        return { codes: [], error: !(e && (e.unsupported || e.nodata)) };
      }
    };
    const pend = await optional('07', 0x47);
    const perm = await optional('0A', 0x4A);
    return { stored, partial: main.refused || main.busy, pending: pend.codes, permanent: perm.codes, pendingError: pend.error, permanentError: perm.error };
  }

  /* Renvoie true si l'effacement est confirmé, false si le véhicule n'a pas répondu clairement
     (l'app relit alors les codes pour savoir). Lève une erreur si le véhicule refuse. */
  async function clearDTC() {
    if (state !== 'on') throw new Error('adaptateur non connecté');
    const res = await patient(() => query('04', 8000));
    const done = res.msgs.some((b) => b[0] === 0x44);
    // 7F 04 78 n'est pas un refus : « effacement en cours, réponse à venir ».
    // 7F 04 11 / 12 à côté d'une confirmation : un calculateur secondaire qui n'a pas ce mode.
    const refused = res.msgs.find((b) => b[0] === 0x7F && b[1] === 0x04 && b[2] !== 0x78 && !(done && (b[2] === 0x11 || b[2] === 0x12)));
    if (refused) throw new Error(refused[2] === 0x22 ? 'le véhicule refuse pour l\'instant. Contact mis, moteur arrêté, puis réessaie' : 'le véhicule a refusé la demande');
    if (done) return true;
    await sleep(2000);                                 // laisse le temps à l'effacement de se terminer avant la relecture
    return false;
  }

  return {
    get available() { return typeof navigator !== 'undefined' && 'bluetooth' in navigator; },
    get state() { return state; },
    get values() { return { ...values }; },
    get log() { return log.slice(); },
    supports, on, connect, disconnect, readDTC, clearDTC,
    _parse: parse,                // exposé pour les tests
  };
})();
