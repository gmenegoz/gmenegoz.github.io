/*!
 * stats.js - statistiche d'uso per le app della Mostra Marconi (MIRS)
 * Samsung QB24C-T, Tizen 7.0, Chromium 94. Nessuna dipendenza, tutto offline.
 *
 * Cosa misura (solo dati aggregati, nessun dato personale):
 *   sessioni (inizio al primo tocco, fine quando l'app chiama Stats.endSession()),
 *   durata delle sessioni, tocchi, tempo e visite per pagina, lingua usata,
 *   eventi (es. gallery aperta), avvii dello schermo e primo/ultimo segno di vita del giorno.
 *
 * Dove salva: file JSON nella radice "documents" di tizen.filesystem (sopravvive a spegnimenti,
 * stacco della corrente e reinstallazioni), in DUE file alternati per non perdere tutto se
 * la corrente salta durante una scrittura. Fuori da Tizen ripiega su localStorage.
 *
 * Come invia: POST di un JSON (come testo semplice) a una web app di Apps Script, una riga per
 * "schermo|giorno"; l'invio e' idempotente, ripeterlo non raddoppia nulla.
 *
 * Uso minimo:
 *   <script src="stats-config.js"></script>   (definisce window.STATS_CONFIG; puo' mancare)
 *   <script src="stats.js"></script>
 *   Stats.init(window.STATS_CONFIG);
 *   Stats.endSession();        // dal timer che riporta alla home dopo 120 s
 *   <button data-stats="gallery_open:foto-03">   // evento al tocco
 */
(function (global) {
  'use strict';

  var MODULE_VERSION = 1;

  var DEFAULTS = {
    screen: 'dev',            // nome dello schermo (obbligatorio in produzione)
    endpoint: '',             // URL /exec della web app di Apps Script; vuoto = nessun invio
    token: '',                // uguale a TOKEN in Code.gs
    getLang: null,            // function() -> 'it' | 'en'; default: <html lang>
    getPage: null,            // function() -> nome pagina; default: dall'hash (#/nome)
    idleMs: 150000,           // rete di sicurezza: chiude la sessione se endSession() non arriva
    staleMs: 60000,           // un cambio pagina/evento dopo tanto silenzio chiude prima la sessione
    saveDebounceMs: 3000,     // ritardo di scrittura dopo una modifica
    heartbeatMs: 300000,      // "segno di vita" scritto ogni 5 minuti
    firstUploadMs: 30000,     // primo tentativo di invio dopo l'avvio
    uploadEveryMs: 600000,    // poi ogni 10 minuti (solo a schermo inattivo)
    uploadMaxBackoffMs: 1800000, // dopo tentativi falliti l'attesa cresce fino a 30 minuti
    maxDaysPerCycle: 40,      // giorni inviati in un solo giro (utile dopo un mese senza rete)
    offlineRetryMs: 3600000,  // se il browser dice "offline" si riprova comunque solo ogni ora
    keepDays: 120,            // giorni conservati sullo schermo
    adminCorner: { corner: 'br', size: 160, taps: 5, windowMs: 4000 },
    panelAutoCloseMs: 120000,
    debug: false
  };

  var cfg = null;
  var store = null;           // dati persistenti
  var backend = null;         // { name, read(slot), write(slot, text) }
  var sess = null;            // sessione in corso
  var forcedLang = null;
  var inited = false, initStarted = false;

  // stato di servizio (non persistente)
  var saveTimer = null, saving = false, saveAgain = false, dirty = false;
  var lastSave = { t: null, ok: null, msg: '', slot: '' };
  var lastUpload = { t: null, ok: null, msg: '' };
  var uploading = false, nextUploadAt = 0, lastBeat = 0, lastTry = 0, fails = 0;
  var uploadCtrl = null, visitorAbort = false;
  var tapTimes = [];
  var panelEl = null, panelOpenedAt = 0, resetHold = null;

  // ---------- utilita' ----------
  function log() {
    if (cfg && cfg.debug && global.console) console.log.apply(console, ['[stats]'].concat([].slice.call(arguments)));
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function localDay(t) {
    var d = new Date(t === undefined ? Date.now() : t);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function hms(t) {
    var d = new Date(t === undefined ? Date.now() : t);
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function r1(x) { return Math.round(x * 10) / 10; }
  function clean(s, max) {
    s = String(s === undefined || s === null ? '' : s).toLowerCase().replace(/[^a-z0-9_.:|-]+/g, '-');
    s = s.replace(/^-+|-+$/g, '');
    return s.slice(0, max || 60);
  }
  function errText(e) { return (e && ((e.name ? e.name + ': ' : '') + (e.message || e))) || 'errore'; }
  function merge(base, over) {
    var o = {}, k;
    for (k in base) o[k] = base[k];
    if (over) for (k in over) o[k] = over[k];
    return o;
  }

  // ---------- struttura dati ----------
  function dayRec(day) {
    var d = store.days[day];
    if (!d) {
      d = store.days[day] = {
        rev: 0, boots: 0, bootTimes: [], firstAlive: null, lastAlive: null,
        touches: 0, sessions: 0, sessionSec: 0, bounces: 0,
        dur: {}, hours: {}, lang: {}, langSwitches: 0, pages: {}, events: {}
      };
    }
    return d;
  }
  function bump(d) { d.rev++; markDirty(); }
  function incr(obj, key, by) { obj[key] = (obj[key] || 0) + (by === undefined ? 1 : by); }

  function langRec(d, l) {
    if (!d.lang[l]) d.lang[l] = { start: 0, used: 0, chosen: 0, sec: 0 };
    return d.lang[l];
  }
  function pageRec(d, page, l) {
    var keys = Object.keys(d.pages);
    if (!d.pages[page] && keys.length >= 100) page = 'altro';
    if (!d.pages[page]) d.pages[page] = {};
    if (!d.pages[page][l]) d.pages[page][l] = { v: 0, s: 0 };
    return d.pages[page][l];
  }

  // ---------- lingua e pagina correnti ----------
  function normLang(l) {
    l = String(l || '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 2);
    return l || 'nd';
  }
  function curLang() {
    if (forcedLang) return forcedLang;
    try {
      var v = cfg.getLang ? cfg.getLang() : (global.document && global.document.documentElement.lang);
      return normLang(v);
    } catch (e) { return 'nd'; }
  }
  function hashPage() {
    var h = String((global.location && global.location.hash) || '').replace(/^#\/?/, '');
    h = h.split('?')[0].split('#')[0];
    return clean(h, 40) || 'home';
  }
  function curPage() {
    try {
      if (cfg.getPage) return clean(cfg.getPage(), 40) || 'home';
    } catch (e) { /* ripiega sull'hash */ }
    return hashPage();
  }

  // ---------- sessione ----------
  function openSegment(page, lang, t) { sess.seg = { page: page, lang: lang, start: t }; }

  function closeSegment(t) {
    var seg = sess && sess.seg;
    if (!seg) return;
    var secs = Math.max(0, (t - seg.start) / 1000);
    if (secs > 0) {
      var d = dayRec(sess.day);
      var p = pageRec(d, seg.page, seg.lang);
      p.s = r1(p.s + secs);
      var L = langRec(d, seg.lang);
      L.sec = r1(L.sec + secs);
      bump(d);
    }
    sess.seg = null;
  }

  function noteLangUsed(lang) {
    if (sess.langsSeen[lang]) return;
    sess.langsSeen[lang] = true;
    langRec(dayRec(sess.day), lang).used++;
  }

  function startSession(t) {
    var day = localDay(t);
    var d = dayRec(day);
    var lang = curLang();
    var page = curPage();
    abortUpload();                                // un visitatore ha la precedenza su qualsiasi invio
    sess = { start: t, last: t, day: day, touches: 0, pagesSeen: {}, langsSeen: {}, langsChosen: {}, seg: null };
    d.sessions++;
    incr(d.hours, String(new Date(t).getHours()));
    langRec(d, lang).start++;
    noteLangUsed(lang);
    sess.pagesSeen[page] = true;
    pageRec(d, page, lang).v++;
    openSegment(page, lang, t);
    bump(d);
    log('sessione iniziata', page, lang);
  }

  function bucket(sec) {
    if (sec < 10) return '0-10';
    if (sec < 30) return '10-30';
    if (sec < 60) return '30-60';
    if (sec < 120) return '60-120';
    return '120+';
  }

  function endSession(reason) {
    if (!sess) return;
    var s = sess;
    closeSegment(s.last);                       // il tempo di inattivita' non conta
    var d = dayRec(s.day);
    var dur = Math.max(0, (s.last - s.start) / 1000);
    d.sessionSec = r1(d.sessionSec + dur);
    incr(d.dur, bucket(dur));
    if (Object.keys(s.pagesSeen).length <= 1) d.bounces++;
    sess = null;
    bump(d);
    log('sessione chiusa', reason || '', dur + ' s');
    saveNow();
  }

  function onPageChange(name) {
    if (!inited) return;
    if (sess && Date.now() - sess.last > cfg.staleMs) endSession('stale');
    if (!sess) return;                          // cambio pagina senza visitatore (es. timer): non conta
    name = clean(name, 40) || 'home';
    if (sess.seg && sess.seg.page === name) return;
    var t = Date.now();
    var lang = curLang();
    closeSegment(t);
    var d = dayRec(sess.day);
    sess.pagesSeen[name] = true;
    pageRec(d, name, lang).v++;
    openSegment(name, lang, t);
    bump(d);
  }

  function sampleLang() {
    if (!sess || !sess.seg) return;
    var l = curLang();
    if (l === sess.seg.lang) return;
    var t = Date.now();
    var page = sess.seg.page;
    closeSegment(t);
    var d = dayRec(sess.day);
    d.langSwitches++;
    noteLangUsed(l);
    if (!sess.langsChosen[l]) { sess.langsChosen[l] = true; langRec(d, l).chosen++; }   // scelta attiva del visitatore
    openSegment(page, l, t);
    bump(d);
  }

  function recordEvent(name, label) {
    if (!inited) return;
    var t = Date.now();
    if (sess && t - sess.last > cfg.staleMs) endSession('stale');
    if (!sess) startSession(t);
    sampleLang();
    var key = clean(name, 40);
    if (!key) return;
    if (label !== undefined && label !== null && label !== '') key += '|' + clean(label, 40);
    var d = dayRec(sess.day);
    if (!d.events[key] && Object.keys(d.events).length >= 300) key = 'altro';
    if (!d.events[key]) d.events[key] = {};
    incr(d.events[key], sess.seg ? sess.seg.lang : curLang());
    bump(d);
  }

  // ---------- eventi dell'interfaccia ----------
  function inCorner(e) {
    var c = cfg.adminCorner;
    if (!c) return false;
    var w = global.innerWidth, h = global.innerHeight, s = c.size;
    var x = e.clientX, y = e.clientY;
    var right = c.corner.indexOf('r') >= 0, bottom = c.corner.indexOf('b') >= 0;
    return (right ? x >= w - s : x <= s) && (bottom ? y >= h - s : y <= s);
  }

  function onPointerDown(e) {
    if (!inited) return;
    if (panelEl && panelEl.contains(e.target)) return;
    if (inCorner(e)) {                          // gesto amministratore: non e' un visitatore
      var t0 = Date.now();
      tapTimes.push(t0);
      tapTimes = tapTimes.filter(function (x) { return t0 - x <= cfg.adminCorner.windowMs; });
      if (tapTimes.length >= cfg.adminCorner.taps) { tapTimes = []; openPanel(); }
      return;
    }
    var t = Date.now();
    if (sess && t - sess.last > cfg.staleMs) endSession('stale');
    if (!sess) startSession(t);
    sess.last = t;
    sess.touches++;
    var d = dayRec(sess.day);
    d.touches++;
    bump(d);
  }

  function onPointerUp(e) {
    if (!inited || !sess) return;
    if (panelEl && panelEl.contains(e.target)) return;
    sess.last = Date.now();
    setTimeout(sampleLang, 0);
  }

  function onClick(e) {
    if (!inited) return;
    if (panelEl && panelEl.contains(e.target)) return;
    var el = e.target && e.target.closest ? e.target.closest('[data-stats]') : null;
    if (el) {
      var v = el.getAttribute('data-stats') || '';
      var i = v.indexOf(':');
      recordEvent(i < 0 ? v : v.slice(0, i), i < 0 ? '' : v.slice(i + 1));
    }
    if (sess) sess.last = Date.now();
    setTimeout(sampleLang, 0);
  }

  // ---------- archiviazione ----------
  function fsResolve(root) {
    return new Promise(function (res, rej) {
      if (!global.tizen || !global.tizen.filesystem) return rej(new Error('tizen.filesystem assente'));
      try {
        global.tizen.filesystem.resolve(root, res, function (e) { rej(new Error((e && e.message) || 'resolve fallita')); }, 'rw');
      } catch (e) { rej(e); }
    });
  }
  function fsBackend(fileBase) {
    function fname(slot) { return fileBase + '.' + slot + '.json'; }
    return {
      name: 'documents',
      read: function (slot) {
        return fsResolve('documents').then(function (dir) {
          return new Promise(function (res, rej) {
            var f;
            try { f = dir.resolve(fname(slot)); } catch (e) { return res(null); }
            f.readAsText(res, function (e) { rej(new Error((e && e.message) || 'readAsText fallita')); }, 'UTF-8');
          });
        });
      },
      write: function (slot, text) {
        return fsResolve('documents').then(function (dir) {
          return new Promise(function (res, rej) {
            var f;
            try { f = dir.resolve(fname(slot)); } catch (e) {
              try { f = dir.createFile(fname(slot)); } catch (e2) { return rej(e2); }
            }
            f.openStream('w', function (s) {
              try { s.write(text); s.close(); res(); } catch (e3) { rej(e3); }
            }, function (e) { rej(new Error((e && e.message) || 'openStream fallita')); }, 'UTF-8');
          });
        });
      }
    };
  }
  function lsBackend(fileBase) {
    return {
      name: 'localStorage',
      read: function (slot) {
        return new Promise(function (res, rej) {
          try { res(global.localStorage.getItem(fileBase + '.' + slot)); } catch (e) { rej(e); }
        });
      },
      write: function (slot, text) {
        return new Promise(function (res, rej) {
          try { global.localStorage.setItem(fileBase + '.' + slot, text); res(); } catch (e) { rej(e); }
        });
      }
    };
  }

  function parseSlot(text, screen) {
    if (!text) return null;
    try {
      var o = JSON.parse(text);
      if (o && o.v === 1 && o.screen === screen && typeof o.seq === 'number' && o.days) return o;
    } catch (e) { /* slot illeggibile */ }
    return null;
  }

  function loadStore() {
    var fileBase = 'stats-' + clean(cfg.screen, 30);
    var b = global.tizen && global.tizen.filesystem ? fsBackend(fileBase) : lsBackend(fileBase);
    return b.read('a').then(function () { return b; }, function (e) {
      log('documents non utilizzabile, uso localStorage:', errText(e));
      return lsBackend(fileBase);
    }).then(function (chosen) {
      backend = chosen;
      return Promise.all([
        backend.read('a').catch(function () { return null; }),
        backend.read('b').catch(function () { return null; })
      ]);
    }).then(function (texts) {
      var a = parseSlot(texts[0], cfg.screen), b = parseSlot(texts[1], cfg.screen);
      var best = a && b ? (a.seq >= b.seq ? a : b) : (a || b);
      if ((texts[0] && !a) || (texts[1] && !b)) log('uno dei due file era danneggiato o di un altro schermo');
      return best || { v: 1, screen: cfg.screen, seq: 0, created: new Date().toISOString(), days: {}, sentRev: {} };
    });
  }

  function markDirty() { dirty = true; scheduleSave(); }

  function scheduleSave() {
    if (saveTimer || !store) return;
    saveTimer = setTimeout(function () { saveTimer = null; saveNow(); }, cfg.saveDebounceMs);
  }

  function saveNow() {
    if (!store || !backend) return Promise.resolve();
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (saving) { saveAgain = true; return Promise.resolve(); }
    saving = true; dirty = false;
    store.seq++;
    var slot = store.seq % 2 ? 'b' : 'a';
    var text;
    try { text = JSON.stringify(store); } catch (e) { saving = false; return Promise.resolve(); }
    return backend.write(slot, text).then(function () {
      lastSave = { t: Date.now(), ok: true, msg: '', slot: slot };
    }, function (e) {
      lastSave = { t: Date.now(), ok: false, msg: errText(e), slot: slot };
      dirty = true;
      log('scrittura fallita', errText(e));
    }).then(function () {
      saving = false;
      if (saveAgain || dirty) { saveAgain = false; scheduleSave(); }
    });
  }

  function prune() {
    var limit = localDay(Date.now() - cfg.keepDays * 86400000);
    Object.keys(store.days).forEach(function (k) {
      if (k < limit) { delete store.days[k]; delete store.sentRev[k]; delete store.rejectedRev[k]; }
    });
  }

  // ---------- segno di vita ----------
  function heartbeat() {
    var t = Date.now();
    var d = dayRec(localDay(t));
    if (!d.firstAlive) d.firstAlive = hms(t);
    d.lastAlive = hms(t);
    lastBeat = t;
    markDirty();
  }

  // ---------- invio ----------
  function pendingDays() {
    return Object.keys(store.days).sort().filter(function (day) {
      var rev = store.days[day].rev;
      return rev !== store.sentRev[day] && rev !== store.rejectedRev[day];
    });
  }

  function postDay(day) {
    var rec = store.days[day];
    var rev = rec.rev;
    var body = JSON.stringify({
      token: cfg.token, screen: cfg.screen, day: day, key: cfg.screen + '|' + day, rev: rev,
      clientTime: new Date().toISOString(), tzMin: -new Date().getTimezoneOffset(),
      moduleVersion: MODULE_VERSION, data: rec
    });
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    uploadCtrl = ctrl;
    var to = setTimeout(function () { if (ctrl) ctrl.abort(); }, 15000);
    return fetch(cfg.endpoint, { method: 'POST', body: body, redirect: 'follow', signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) { clearTimeout(to); return r.text(); }, function (e) { clearTimeout(to); throw e; })
      .then(function (text) {
        var j; try { j = JSON.parse(text); } catch (e) { j = null; }
        if (j && j.ok === true) {
          store.sentRev[day] = rev;
          markDirty();
          return { ok: true };
        }
        return { ok: false, msg: j && j.error ? String(j.error) : 'risposta non valida', rev: rev };
      });
  }

  function abortUpload() {
    if (uploading && uploadCtrl) {
      visitorAbort = true;
      try { uploadCtrl.abort(); } catch (e) { /* niente */ }
    }
  }

  function uploadCycle(force) {
    if (!inited || !cfg.endpoint || uploading || !store) return Promise.resolve();
    if (sess && !force) return Promise.resolve();               // mai durante una visita
    var t0 = Date.now();
    // Browser offline: si evita di tentare (niente attese in timeout), ma si riprova comunque ogni ora
    if (!force && global.navigator && global.navigator.onLine === false && t0 - lastTry < cfg.offlineRetryMs) return Promise.resolve();
    if (force) store.rejectedRev = {};                          // "Invia ora" riprova anche i giorni rifiutati
    var days = pendingDays().slice(0, cfg.maxDaysPerCycle);
    if (!days.length) return Promise.resolve();
    uploading = true; lastTry = t0; visitorAbort = false;
    var sent = 0, rejected = 0, netFail = false, interrupted = false, msg = '';
    return days.reduce(function (p, day) {
      return p.then(function () {
        if (netFail || interrupted) return;
        if (sess && !force) { interrupted = true; return; }     // e' arrivato un visitatore: ci si ferma
        return postDay(day).then(function (r) {
          if (r.ok) { sent++; return; }
          rejected++; msg = day + ': ' + r.msg;
          store.rejectedRev[day] = r.rev;                       // rifiutato dal server: non blocca gli altri giorni
          markDirty();
        });
      });
    }, Promise.resolve()).catch(function (e) {
      if (visitorAbort) interrupted = true; else { netFail = true; msg = errText(e); }
    }).then(function () {
      var t = Date.now();
      uploading = false; uploadCtrl = null;
      if (interrupted) { nextUploadAt = t + 5000; return; }      // nessun segnale: si riprova a fine visita
      if (netFail) {
        fails++;
        nextUploadAt = t + Math.min(cfg.uploadEveryMs * Math.pow(2, fails - 1), cfg.uploadMaxBackoffMs);
      } else {
        fails = 0;
        nextUploadAt = t + (sent > 0 && pendingDays().length ? 5000 : cfg.uploadEveryMs);
      }
      lastUpload = {
        t: t, ok: !netFail && !rejected,
        msg: netFail ? msg : sent + ' giorno/i inviato/i' + (rejected ? ', ' + rejected + ' rifiutato/i (' + msg + ')' : '')
      };
      log('invio:', lastUpload.msg);
    });
  }

  // ---------- ciclo di servizio (1 volta al secondo) ----------
  function tick() {
    if (!inited) return;
    var t = Date.now();
    if (sess) {
      sampleLang();
      if (t - sess.last > cfg.idleMs) endSession('idle');
    }
    if (t - lastBeat >= cfg.heartbeatMs) heartbeat();
    if (t >= nextUploadAt && !sess && !uploading) {   // se c'e' un visitatore si aspetta la fine della visita
      nextUploadAt = t + cfg.uploadEveryMs;
      uploadCycle(false);
    }
    if (panelEl) {
      if (t - panelOpenedAt > cfg.panelAutoCloseMs) closePanel(); else renderPanel();
    }
  }

  // ---------- pannello amministratore ----------
  function el(tag, text, style) {
    var e = document.createElement(tag);
    if (text !== undefined) e.textContent = text;
    if (style) e.style.cssText = style;
    return e;
  }
  function openPanel() {
    if (panelEl) return;
    panelEl = el('div', undefined,
      'position:fixed;left:0;top:0;width:100%;height:100%;box-sizing:border-box;padding:28px 40px;' +
      'background:rgba(8,10,16,.97);color:#f2efe6;font:22px/1.4 sans-serif;z-index:2147483647;overflow:hidden');
    document.body.appendChild(panelEl);
    panelOpenedAt = Date.now();
    renderPanel();
  }
  function closePanel() {
    if (panelEl && panelEl.parentNode) panelEl.parentNode.removeChild(panelEl);
    panelEl = null;
    if (resetHold) { clearTimeout(resetHold); resetHold = null; }
  }
  function btn(label, bg, onClick) {
    var b = el('button', label, 'font-size:26px;padding:16px 26px;margin:0 14px 0 0;border:0;border-radius:12px;color:#fff;background:' + bg);
    b.addEventListener('click', onClick);
    return b;
  }
  function renderPanel() {
    if (!panelEl) return;
    var holding = resetHold !== null;
    var day = localDay();
    var d = store.days[day] || dayRec(day);
    var avg = d.sessions ? Math.round(d.sessionSec / d.sessions) : 0;
    var langs = Object.keys(d.lang).map(function (l) {
      var x = d.lang[l];
      return l + ': ' + x.used + ' sessioni in cui compare (' + x.start + ' iniziate, ' + (x.chosen || 0) + ' scelte dal visitatore), ' + Math.round(x.sec) + ' s';
    }).join('  |  ') || '-';
    var durs = ['0-10', '10-30', '30-60', '60-120', '120+'].map(function (k) { return k + ' s: ' + (d.dur[k] || 0); }).join('  |  ');
    var pages = Object.keys(d.pages).map(function (p) {
      var t = Object.keys(d.pages[p]).map(function (l) {
        var x = d.pages[p][l]; return l + ' ' + x.v + ' viste/' + Math.round(x.s) + ' s';
      }).join(', ');
      return p + ' → ' + t;
    });
    var events = Object.keys(d.events).sort(function (a, b) {
      var s = function (k) { var o = d.events[k], n = 0; for (var l in o) n += o[l]; return n; };
      return s(b) - s(a);
    }).slice(0, 12).map(function (k) {
      var o = d.events[k]; return k + ' → ' + Object.keys(o).map(function (l) { return l + ' ' + o[l]; }).join(', ');
    });
    var pend = pendingDays().length;
    var lines = [
      ['Schermo ' + cfg.screen + '  ·  modulo v' + MODULE_VERSION + '  ·  archivio: ' + (backend ? backend.name : '?'), 'font-size:32px;color:#e3b341;margin-bottom:10px'],
      ['Ora dello schermo: ' + day + ' ' + hms() + '   ·   sessione in corso: ' + (sess ? 'sì' : 'no'), ''],
      ['OGGI  avvii ' + d.boots + '  ·  sessioni ' + d.sessions + '  ·  media ' + avg + ' s  ·  tocchi ' + d.touches +
        '  ·  senza navigazione ' + d.bounces + '  ·  cambi lingua ' + d.langSwitches, 'margin-top:8px'],
      ['Primo/ultimo segno di vita: ' + (d.firstAlive || '-') + ' / ' + (d.lastAlive || '-') + '   ·   avvii alle: ' + (d.bootTimes.join(', ') || '-'), ''],
      ['Lingua → ' + langs, ''],
      ['Durata sessioni → ' + durs, ''],
      ['Pagine', 'margin-top:8px;color:#a0aec0'],
      [pages.join('\n') || '-', 'font-size:19px;white-space:pre'],
      ['Eventi', 'margin-top:8px;color:#a0aec0'],
      [events.join('\n') || '-', 'font-size:19px;white-space:pre'],
      ['Ultimo salvataggio: ' + (lastSave.t ? hms(lastSave.t) + (lastSave.ok ? ' ok (file ' + lastSave.slot + ', n. ' + store.seq + ')' : ' ERRORE ' + lastSave.msg) : 'nessuno') +
        '   ·   Ultimo invio: ' + (lastUpload.t ? hms(lastUpload.t) + ' ' + (lastUpload.ok ? 'ok' : 'ERRORE') + ' (' + lastUpload.msg + ')' : 'mai') +
        '   ·   giorni da inviare: ' + pend + (Object.keys(store.rejectedRev).length ? ' (rifiutati dal server: ' + Object.keys(store.rejectedRev).length + ')' : '') +
        '   ·   prossimo tentativo: ' + hms(nextUploadAt) + (cfg.endpoint ? '' : '   ·   ENDPOINT NON IMPOSTATO'), 'margin-top:10px;font-size:19px']
    ];
    // ricostruzione completa: il pannello e' piccolo e si aggiorna 1 volta al secondo
    panelEl.textContent = '';
    lines.forEach(function (l) { panelEl.appendChild(el('div', l[0], l[1])); });
    var bar = el('div', undefined, 'position:absolute;left:40px;bottom:28px');
    bar.setAttribute('data-bar', '1');
    bar.appendChild(btn('Invia ora', '#2b6cb0', function () {
      lastUpload = { t: Date.now(), ok: null, msg: 'invio in corso...' };
      uploadCycle(true);
    }));
    bar.appendChild(btn('Chiudi', '#4a5568', closePanel));
    var wipe = btn(holding ? 'Continua a tenere premuto...' : 'Azzera dati (tieni premuto 3 s)', '#9b2c2c', function () {});
    function start() {
      if (resetHold) return;
      resetHold = setTimeout(function () {
        resetHold = null;
        store.days = {}; store.sentRev = {}; store.rejectedRev = {};
        dayRec(localDay());
        saveNow();
        renderPanel();
      }, 3000);
    }
    function stop() { if (resetHold) { clearTimeout(resetHold); resetHold = null; } }
    wipe.addEventListener('pointerdown', start);
    wipe.addEventListener('pointerup', stop);
    wipe.addEventListener('pointerleave', stop);
    bar.appendChild(wipe);
    panelEl.appendChild(bar);
  }

  // ---------- API pubblica ----------
  var Stats = {
    init: function (options) {
      if (initStarted) return Promise.resolve();
      initStarted = true;
      cfg = merge(DEFAULTS, options || {});
      cfg.adminCorner = options && options.adminCorner === null ? null : merge(DEFAULTS.adminCorner, options && options.adminCorner);
      cfg.screen = clean(cfg.screen, 30) || 'dev';
      // finche' lo store non e' caricato (asincrono) inited resta false e gli eventi si ignorano
      return loadStore().then(function (loaded) {
        store = loaded;
        if (!store.sentRev) store.sentRev = {};
        if (!store.rejectedRev) store.rejectedRev = {};
        prune();
        inited = true;
        var t = Date.now();
        var d = dayRec(localDay(t));
        d.boots++;
        if (d.bootTimes.length < 20) d.bootTimes.push(hms(t));
        bump(d);
        heartbeat();
        nextUploadAt = t + cfg.firstUploadMs;
        lastTry = t;
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('pointerup', onPointerUp, true);
        document.addEventListener('click', onClick, true);
        global.addEventListener('hashchange', function () { onPageChange(curPage()); });
        global.addEventListener('popstate', function () { onPageChange(curPage()); });
        global.addEventListener('online', function () {   // e' tornata la rete: si prova presto (a schermo libero)
          fails = 0; if (!sess) nextUploadAt = Date.now() + 3000;
        });
        setInterval(tick, 1000);
        saveNow();
        log('avviato', cfg.screen, backend.name, 'seq', store.seq);
      }).catch(function (e) {
        log('avvio fallito', errText(e));
      });
    },
    endSession: function () { endSession('app'); },
    page: function (name) { onPageChange(name); },
    event: function (name, label) { recordEvent(name, label); },
    lang: function (l) { forcedLang = l ? normLang(l) : null; sampleLang(); },
    sendNow: function () { return uploadCycle(true); },
    openPanel: openPanel,
    snapshot: function () { return store ? JSON.parse(JSON.stringify(store)) : null; },
    _state: function () {
      return { sess: sess ? { start: sess.start, last: sess.last, seg: sess.seg } : null, lastSave: lastSave, lastUpload: lastUpload, backend: backend && backend.name, uploading: uploading, fails: fails, nextUploadAt: nextUploadAt };
    },
    version: MODULE_VERSION
  };

  global.Stats = Stats;
})(window);
