/* ==========================================================================
   Faux adaptateur ELM327 Bluetooth LE pour les tests.
   Injecté dans la page avant tout script (page.addInitScript) : il remplace
   navigator.bluetooth par un simulateur qui se comporte comme un vrai
   ELM327 branché sur un bus CAN (ISO 15765-4), avec ses pièges :
   écho, « SEARCHING... », réponses de plusieurs calculateurs, réponses
   multi-trames, « NO DATA », notifications découpées en paquets de 20 octets.

   Pilotage depuis les tests : window.__elm (état de la voiture et options).
   ========================================================================== */
(() => {
  'use strict';

  const elm = {
    /* --- état simulé du véhicule --- */
    car: { rpm: 1850, speed: 62, coolant: 88, load: 41, throttle: 23, intake: 27,
           maf: 9.4, fuel: 57, volt: 14.2, fuelRate: null },
    dtcs: ['P0133', 'P0301'],          // codes défaut mémorisés
    pendingDtcs: [],                   // codes en attente de confirmation (mode 07)
    permanentDtcs: [],                 // codes permanents (mode 0A) : l'effacement ne les supprime pas
    truncate: false,                   // la dernière trame d'une réponse longue se perd
    supported: [0x04, 0x05, 0x0C, 0x0D, 0x0F, 0x10, 0x11, 0x2F, 0x42],
    /* --- options de comportement --- */
    profile: { s: '0000fff0-0000-1000-8000-00805f9b34fb',
               w: '0000fff2-0000-1000-8000-00805f9b34fb',
               n: '0000fff1-0000-1000-8000-00805f9b34fb' },
    writeProps: { write: true, writeWithoutResponse: true },
    multiEcu: true,                    // un second calculateur répond aussi (hybride)
    ignitionOff: false,                // contact coupé : le véhicule ne répond plus
    flipEcu: false,                    // le second calculateur répond avant le calculateur moteur
    refuseClear: false,                // le calculateur moteur refuse l'effacement (7F 04 22)
    noHeaders: false,                  // adaptateur qui ignore ATH1
    canProtocol: true,                 // false = ancien protocole (pas d'octet de comptage en mode 03)
    delayMs: 12,                       // latence de réponse
    dropNext: 0,                       // nombre de commandes laissées sans réponse (test d'expiration)
    lateMs: 0,                         // si > 0 : la prochaine réponse arrive avec ce retard, une seule fois
    failConnect: false,
    connectMs: 0,                      // durée de l'établissement de la liaison Bluetooth
    dropOnDiscovery: false,            // la liaison retombe juste après la connexion, pendant la recherche des services
    ignoreE0: false,                   // clone qui refuse ATE0 : l'écho reste actif
    clearReply: '',                    // '78+44' : « en cours » puis confirmation ; '78' : « en cours » seulement
    busy03: 0,                         // nombre de fois où le calculateur moteur répond « occupé » (7F 03 78) au mode 03
    mode07: '',                        // 'canerror' | 'truncated' | 'unsupported' : réponse au mode 07
    interleave: false,                 // sans en-têtes : le second calculateur répond au milieu d'une réponse longue
    rawFor: {},                        // réponse brute imposée pour une commande, ex. { '03': '7E8 03 7F 03 21' }
    /* --- journal --- */
    log: [],                           // commandes reçues
    writes: 0,
    maxInFlight: 0,                    // > 1 = deux commandes envoyées sans attendre l'invite
    cleared: false,
    connected: false,
    /* --- réglages AT internes --- */
    _echo: true, _spaces: true, _headers: false, _lf: true, _searched: false, _inFlight: 0,
  };
  window.__elm = elm;

  const hex = (n, w = 2) => n.toString(16).toUpperCase().padStart(w, '0');
  const clamp255 = (v) => Math.max(0, Math.min(255, Math.round(v)));

  function pidData(pid) {
    const c = elm.car;
    switch (pid) {
      case 0x04: return [clamp255(c.load * 255 / 100)];
      case 0x05: return [clamp255(c.coolant + 40)];
      case 0x0C: { const v = Math.round(c.rpm * 4); return [(v >> 8) & 255, v & 255]; }
      case 0x0D: return [clamp255(c.speed)];
      case 0x0F: return [clamp255(c.intake + 40)];
      case 0x10: { const v = Math.round(c.maf * 100); return [(v >> 8) & 255, v & 255]; }
      case 0x11: return [clamp255(c.throttle * 255 / 100)];
      case 0x2F: return [clamp255(c.fuel * 255 / 100)];
      case 0x42: { const v = Math.round(c.volt * 1000); return [(v >> 8) & 255, v & 255]; }
      case 0x5E: { const v = Math.round((c.fuelRate || 0) * 20); return [(v >> 8) & 255, v & 255]; }
      default: return null;
    }
  }

  // masque des PID pris en charge pour 0100 / 0120 / 0140
  function supportMask(base) {
    const b = [0, 0, 0, 0];
    for (const p of elm.supported) {
      const i = p - base - 1;
      if (i >= 0 && i < 32) b[i >> 3] |= (0x80 >> (i & 7));
    }
    const next = elm.supported.some((p) => p > base + 0x20);
    if (next) b[3] |= 0x01;
    return b;
  }

  function dtcBytes(code) {
    const sys = { P: 0, C: 1, B: 2, U: 3 }[code[0]];
    const a = (sys << 6) | (parseInt(code[1], 16) << 4) | parseInt(code[2], 16);
    const b = (parseInt(code[3], 16) << 4) | parseInt(code[4], 16);
    return [a, b];
  }

  const fmt = (bytes) => bytes.map((x) => hex(x)).join(elm._spaces ? ' ' : '');

  // Met en forme une réponse d'un calculateur (ligne simple ou multi-trames ISO-TP)
  function frame(header, payload) {
    const h = elm._headers ? header + (elm._spaces ? ' ' : '') : '';
    if (!elm.canProtocol || payload.length <= 7) {
      const len = elm._headers && elm.canProtocol ? hex(payload.length) + (elm._spaces ? ' ' : '') : '';
      return [h + len + fmt(payload)];
    }
    if (elm._headers) {                     // trames CAN brutes
      const lines = [h + fmt([0x10, payload.length, ...payload.slice(0, 6)])];
      let seq = 1;
      for (let i = 6; i < payload.length; i += 7, seq++) {
        lines.push(h + fmt([0x20 | (seq & 15), ...payload.slice(i, i + 7)]));
      }
      if (elm.truncate) lines.pop();
      return lines;
    }
    const lines = [hex(payload.length, 3), '0: ' + fmt(payload.slice(0, 6))];
    let seq = 1;
    for (let i = 6; i < payload.length; i += 7, seq++) {
      const part = payload.slice(i, i + 7);
      while (part.length < 7) part.push(0);
      lines.push(seq.toString(16).toUpperCase() + ': ' + fmt(part));
    }
    return lines;
  }

  function answer(cmdRaw) {
    const cmd = cmdRaw.replace(/\s+/g, '').toUpperCase();
    elm.log.push(cmd);
    if (cmd === '') return 'OK';
    if (cmd.startsWith('AT')) {
      const a = cmd.slice(2);
      if (a === 'Z' || a === 'WS') {
        elm._echo = true; elm._spaces = true; elm._headers = false; elm._lf = true; elm._searched = false;
        return '\rELM327 v1.5';
      }
      if (a === 'D') { elm._echo = true; elm._spaces = true; elm._headers = false; return 'OK'; }
      if (a === 'I') return 'ELM327 v1.5';
      if (a === 'E0') { if (elm.ignoreE0) return '?'; elm._echo = false; return 'OK'; }
      if (a === 'E1') { elm._echo = true; return 'OK'; }
      if (a === 'L0') { elm._lf = false; return 'OK'; }
      if (a === 'L1') { elm._lf = true; return 'OK'; }
      if (a === 'S0') { elm._spaces = false; return 'OK'; }
      if (a === 'S1') { elm._spaces = true; return 'OK'; }
      if (a === 'H0') { elm._headers = false; return 'OK'; }
      if (a === 'H1') { if (elm.noHeaders) return '?'; elm._headers = true; return 'OK'; }
      if (a.startsWith('SP') || a.startsWith('TP') || a.startsWith('AT') || a.startsWith('ST') || a.startsWith('AL')) return 'OK';
      if (a === 'DPN') return elm.canProtocol ? 'A6' : 'A3';
      if (a === 'DP') return elm.canProtocol ? 'AUTO, ISO 15765-4 (CAN 11/500)' : 'AUTO, ISO 9141-2';
      if (a === 'RV') return elm.car.volt.toFixed(1) + 'V';
      return '?';
    }
    if (!/^[0-9A-F]+$/.test(cmd)) return '?';
    if (elm.rawFor[cmd] != null) return elm.rawFor[cmd];
    const mode = parseInt(cmd.slice(0, 2), 16);
    const prefix = elm._searched ? '' : 'SEARCHING...\r';
    elm._searched = true;

    if (elm.ignitionOff) return prefix + 'UNABLE TO CONNECT';
    if (mode === 0x01 && cmd.length >= 4) {
      const pid = parseInt(cmd.slice(2, 4), 16);
      let data;
      if (pid === 0x00 || pid === 0x20 || pid === 0x40) data = supportMask(pid);
      else data = elm.supported.includes(pid) ? pidData(pid) : null;
      if (!data) return prefix + 'NO DATA';
      const lines = frame('7E8', [0x41, pid, ...data]);
      // second calculateur (ex. système hybride) : ne répond qu'à quelques PID
      if (elm.multiEcu && (pid === 0x00 || pid === 0x0C || pid === 0x0D)) {
        const d2 = pid === 0x00 ? [0x80, 0x18, 0x00, 0x00] : pid === 0x0C ? [0x00, 0x00] : data;
        const second = frame('7EA', [0x41, pid, ...d2]);
        if (elm.flipEcu) lines.unshift(...second); else lines.push(...second);
      }
      return prefix + lines.join('\r');
    }
    if (mode === 0x07 && elm.mode07 === 'canerror') return prefix + 'CAN ERROR';
    if (mode === 0x07 && elm.mode07 === 'unsupported') return prefix + frame('7E8', [0x7F, 0x07, 0x11]).join('\r');
    if (mode === 0x03 && elm.busy03 > 0) {
      elm.busy03--;
      return prefix + [...frame('7E8', [0x7F, 0x03, 0x78]), ...(elm.multiEcu ? frame('7EA', [0x43, 0x00]) : [])].join('\r');
    }
    if (mode === 0x03 || mode === 0x07 || mode === 0x0A) {
      const sid = mode + 0x40;
      const codes = mode === 0x0A ? elm.permanentDtcs : elm.cleared ? [] : mode === 0x07 ? elm.pendingDtcs : elm.dtcs;
      if (mode === 0x0A && !elm.canProtocol) return prefix + 'NO DATA';
      const bytes = codes.flatMap(dtcBytes);
      const payload = elm.canProtocol ? [sid, codes.length, ...bytes] : [sid, ...bytes, ...Array(Math.max(0, 6 - bytes.length)).fill(0)];
      const lines = frame('7E8', payload);
      if (mode === 0x07 && elm.mode07 === 'truncated' && lines.length > 1) lines.length = 1;
      if (elm.multiEcu) {
        const second = frame('7EA', elm.canProtocol ? [sid, 0x00] : [sid, 0, 0, 0, 0, 0, 0]);
        if (elm.interleave && lines.length > 2) lines.splice(2, 0, ...second); else lines.push(...second);
      }
      return prefix + lines.join('\r');
    }
    if (mode === 0x04) {
      if (elm.clearReply) {
        elm.cleared = true;
        return prefix + [...frame('7E8', [0x7F, 0x04, 0x78]), ...(elm.clearReply === '78+44' ? frame('7E8', [0x44]) : [])].join('\r');
      }
      if (elm.refuseClear) return prefix + [...frame('7E8', [0x7F, 0x04, 0x22]), ...(elm.multiEcu ? frame('7EA', [0x44]) : [])].join('\r');
      elm.cleared = true;
      return prefix + frame('7E8', [0x44]).join('\r');
    }
    return prefix + 'NO DATA';
  }

  /* ----------------------------------------------------------------------
     Faux objets Web Bluetooth
     ---------------------------------------------------------------------- */
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const notifListeners = new Set();
  let rxLine = '';

  function notify(text) {
    const bytes = enc.encode(text);
    let i = 0;
    const push = () => {
      if (!elm.connected) return;
      const chunk = bytes.slice(i, i + 20);
      i += 20;
      const ev = { target: { value: new DataView(chunk.buffer) } };
      notifListeners.forEach((fn) => fn(ev));
      if (i < bytes.length) setTimeout(push, 2);
    };
    push();
  }

  function onWrite(buf) {
    elm.writes++;
    const u8 = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    rxLine += dec.decode(u8);
    let idx;
    while ((idx = rxLine.indexOf('\r')) >= 0) {
      const cmd = rxLine.slice(0, idx);
      rxLine = rxLine.slice(idx + 1);
      elm._inFlight++;
      elm.maxInFlight = Math.max(elm.maxInFlight, elm._inFlight);
      if (elm.dropNext > 0) { elm.dropNext--; elm.log.push('(sans réponse) ' + cmd); elm._inFlight--; continue; }
      const body = answer(cmd);
      const nl = elm._lf ? '\r\n' : '\r';
      const text = (elm._echo ? cmd + '\r' : '') + body.split('\r').join(nl) + nl + nl + '>';
      const delay = elm.lateMs > 0 ? elm.lateMs : elm.delayMs;
      elm.lateMs = 0;
      setTimeout(() => { elm._inFlight--; notify(text); }, delay);
    }
  }

  const notFound = (what) => { const e = new Error('No ' + what + ' found'); e.name = 'NotFoundError'; return e; };

  function makeChar(uuid, isWrite, isNotify) {
    const props = {
      write: isWrite && !!elm.writeProps.write,
      writeWithoutResponse: isWrite && !!elm.writeProps.writeWithoutResponse,
      notify: isNotify, indicate: false, read: false,
    };
    return {
      uuid, properties: props,
      async startNotifications() { return this; },
      async stopNotifications() { return this; },
      addEventListener(type, fn) { if (type === 'characteristicvaluechanged') notifListeners.add(fn); },
      removeEventListener(type, fn) { notifListeners.delete(fn); },
      async writeValue(v) { if (!props.write && !props.writeWithoutResponse) throw new Error('NotSupportedError'); onWrite(v); },
      async writeValueWithResponse(v) { if (!props.write) { const e = new Error('GATT operation not permitted'); e.name = 'NotSupportedError'; throw e; } onWrite(v); },
      async writeValueWithoutResponse(v) { if (!props.writeWithoutResponse) { const e = new Error('GATT operation not permitted'); e.name = 'NotSupportedError'; throw e; } onWrite(v); },
    };
  }

  function makeService() {
    const p = elm.profile;
    const chars = p.w === p.n
      ? [makeChar(p.w, true, true)]
      : [makeChar(p.n, false, true), makeChar(p.w, true, false)];
    return {
      uuid: p.s,
      async getCharacteristic(u) { const c = chars.find((x) => x.uuid === u); if (!c) throw notFound('Characteristic'); return c; },
      async getCharacteristics() { return chars; },
    };
  }

  const devListeners = new Set();
  const device = {
    id: 'fake-elm', name: 'OBDII (simulé)',
    addEventListener(type, fn) { if (type === 'gattserverdisconnected') devListeners.add(fn); },
    removeEventListener(type, fn) { devListeners.delete(fn); },
    gatt: {
      connected: false,
      async connect() {
        if (elm.failConnect) throw new Error('Connection attempt failed.');
        if (elm.connectMs > 0) {
          // Comme le vrai Web Bluetooth : disconnect() annule une connexion en cours.
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this._abort = null; resolve(); }, elm.connectMs);
            this._abort = () => { clearTimeout(timer); this._abort = null; const e = new Error('Connection aborted.'); e.name = 'AbortError'; reject(e); };
          });
        }
        this.connected = true; elm.connected = true;
        if (elm.dropOnDiscovery) setTimeout(() => this.disconnect(), 5);
        // Comme le vrai Web Bluetooth : seuls les services déclarés à requestDevice sont accessibles.
        const o = elm.requestOptions || {};
        const allowed = new Set([...(o.optionalServices || []), ...((o.filters || []).flatMap((f) => f.services || []))]);
        return {
          connected: true,
          async getPrimaryService(u) {
            if (elm.dropOnDiscovery) await new Promise((r) => setTimeout(r, 10));
            if (!device.gatt.connected) { const e = new Error('GATT Server is disconnected.'); e.name = 'NetworkError'; throw e; }
            if (!allowed.has(u)) { const e = new Error('Origin is not allowed to access the service.'); e.name = 'SecurityError'; throw e; }
            if (u !== elm.profile.s) throw notFound('Service');
            return makeService();
          },
          async getPrimaryServices() {
            if (!device.gatt.connected) { const e = new Error('GATT Server is disconnected.'); e.name = 'NetworkError'; throw e; }
            if (!allowed.has(elm.profile.s)) throw notFound('Services');
            return [makeService()];
          },
        };
      },
      disconnect() {
        if (this._abort) this._abort();
        if (!this.connected) return;
        this.connected = false; elm.connected = false;
        devListeners.forEach((fn) => fn({ target: device }));
      },
    },
  };
  elm.unplug = () => device.gatt.disconnect();   // simule la perte de liaison
  /* L'adaptateur se réinitialise tout seul (tension basse) : il oublie ses réglages, la liaison reste ouverte. */
  elm.selfReset = () => { elm._echo = true; elm._spaces = true; elm._headers = false; elm._lf = true; };

  Object.defineProperty(navigator, 'bluetooth', {
    configurable: true,
    value: {
      async getAvailability() { return true; },
      async requestDevice(opts) { elm.requestOptions = opts; return device; },
    },
  });
})();
