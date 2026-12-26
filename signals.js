// ============================================================
//  NexTrade — Signal Feed (Mode A)
//  Clean signals board for signal-only users:
//    - Big signal cards: symbol, direction, entry/stop/TP, R:R, status
//    - "My Trades" tab: open / closed / live P&L
//    - "History" tab: closed-trade log for tracking
//  Shares the scanner engine; this is presentation only.
// ============================================================
(function () {
  'use strict';

  // Styles for market headers / "already in portfolio" marking live here (not in
  // index.html) so they always load together with this script, even if a cached
  // index.html is stale.
  (function injectCss() {
    if (document.getElementById('ntSigCss')) return;
    var st = document.createElement('style');
    st.id = 'ntSigCss';
    st.textContent =
      '.sig-market-nav{display:flex;justify-content:center;flex-wrap:wrap;gap:.8rem;max-width:1100px;margin:1rem auto .6rem;}' +
      '.sig-market-btn,.sig-market{display:flex;align-items:center;justify-content:center;gap:.6rem;text-align:center;font-family:inherit;font-size:1.3rem;font-weight:900;' +
        'color:#fff;background:linear-gradient(135deg,#2962ff,#5b8bff);border:2px solid #fff;border-radius:12px;box-shadow:0 2px 12px rgba(41,98,255,.45);}' +
      '.sig-market-btn{min-width:220px;padding:.75rem 1.4rem;cursor:pointer;}' +
      '.sig-market-btn:hover{filter:brightness(1.1);}' +
      '.sig-market{width:fit-content;min-width:220px;max-width:100%;margin:1.8rem auto .8rem;padding:.75rem 1.4rem;}' +
      '.sig-market b,.sig-market-btn b{background:rgba(255,255,255,.22);color:#fff;border:1px solid rgba(255,255,255,.5);border-radius:999px;padding:0 .7rem;font-size:.9rem;}' +
      '.sig-market em{font-style:normal;font-size:.8rem;font-weight:800;color:#fff;background:rgba(255,255,255,.22);border-radius:999px;padding:.05rem .6rem;}' +
      '.sr-inport{display:inline-block;margin-inline-start:.4rem;padding:.05rem .5rem;border-radius:999px;font-size:.68rem;font-weight:900;color:#06240f;background:#22c55e;vertical-align:middle;white-space:nowrap;}' +
      '.sig-row.in-port,.sig-card.in-port{opacity:.55;border-color:rgba(34,197,94,.55) !important;box-shadow:inset 3px 0 0 #22c55e;filter:saturate(.7);}' +
      '.sig-row.in-port:hover,.sig-card.in-port:hover{opacity:.85;}' +
      '.sig-btn.in-port,.sig-btn.in-port:hover{background:rgba(34,197,94,.15);color:#22c55e;border:1px solid rgba(34,197,94,.5);cursor:not-allowed;opacity:1;}';
    (document.head || document.documentElement).appendChild(st);
  })();

  var TRADES_KEY = 'nt_trades';          // open + closed trades
  var MODE_KEY   = 'nt_user_mode';       // 'signals' | 'analysis' (current view)
  var PLAN_KEY   = 'nt_user_plan';       // 'signals' | 'analysis' (stable onboarding choice)
  var ALERTS_KEY = 'ib_alerts2';         // scanner signals (written by main.js, local fallback)
  var SERVER_KEY = 'nt_server_signals';  // authoritative signals fetched from the server
  var FAVS_KEY   = 'nt_sig_favs';        // symbols the user wants alerts for
  var EARN_KEY   = 'nt_earnings';        // optional { SYM: 'YYYY-MM-DD' } earnings dates

  // When the server feed is in use, this holds its plan/total metadata so the
  // upsell banner can show the REAL hidden-count (enforced server-side).
  var _serverInfo = null;
  var _lastSync = 0;

  // The logged-in user's role (admins get full access to both modes).
  function userRole() {
    try { return (JSON.parse(localStorage.getItem('nt_user') || '{}') || {}).role || null; } catch (e) { return null; }
  }
  function isAdmin() { return userRole() === 'admin'; }

  // Signals-only users are LOCKED to the feed (no switching to analysis).
  // Admins are NEVER locked — they can move freely between the feed and the site.
  function isSignalsLocked() {
    if (isAdmin()) return false;
    var plan = localStorage.getItem(PLAN_KEY) || localStorage.getItem(MODE_KEY);
    return plan === 'signals';
  }

  var activeTab = 'signals';
  var refreshTimer = null;
  // Signals-tab view state
  var VIEW_KEY = 'nt_sig_view';
  var viewMode = 'list';      // 'list' (compact rows) | 'cards'
  try { if (localStorage.getItem(VIEW_KEY) === 'cards') viewMode = 'cards'; } catch (e) {}
  var filterKey = 'all';      // all | long | short | ready | fav
  var sortBy = 'newest';      // newest | entry | rr
  var marketFilter = 'all';   // all | tase | us | cmd
  var textFilter = '';
  var _expanded = {};         // row key -> true (expanded details)

  // ---------- plan helpers (thin wrappers over window.NTPlan) ----------
  function isPremium() { try { return !window.NTPlan || window.NTPlan.isPremium(); } catch (e) { return true; } }
  function favCap()    { try { return window.NTPlan ? window.NTPlan.favLimit() : Infinity; } catch (e) { return Infinity; } }
  function sigCap()    { try { return window.NTPlan ? window.NTPlan.signalLimit() : Infinity; } catch (e) { return Infinity; } }
  function canUse(f)   { try { return !window.NTPlan || window.NTPlan.canUse(f); } catch (e) { return true; } }
  function openUpgrade(ctx) { try { if (window.NTPlan) window.NTPlan.openUpgrade(ctx); } catch (e) {} }
  function tierId()    { try { return window.NTPlan ? window.NTPlan.tier() : 'free'; } catch (e) { return 'free'; } }
  function tierLabel() { try { return window.NTPlan ? window.NTPlan.tierName() : ''; } catch (e) { return ''; } }
  function favLimitMsg() {
    var cap = favCap();
    return 'במסלול שלך (' + tierLabel() + ') אפשר לעקוב אחרי עד ' + cap + ' מניות. שדרג למעקב אחרי יותר.';
  }

  // ---------- favorites (alert watch) ----------
  function loadFavs() {
    try { return JSON.parse(localStorage.getItem(FAVS_KEY) || '[]') || []; } catch (e) { return []; }
  }
  function saveFavs(a) { try { localStorage.setItem(FAVS_KEY, JSON.stringify(a)); } catch (e) {} usTouch('favs'); }
  function isFav(sym) { return loadFavs().indexOf(sym) !== -1; }
  function toggleFav(sym) {
    var f = loadFavs();
    var i = f.indexOf(sym);
    if (i === -1) {
      // Free users are capped on how many symbols they can watch.
      if (f.length >= favCap()) {
        openUpgrade(favLimitMsg());
        return;
      }
      f.push(sym);
    } else { f.splice(i, 1); }
    saveFavs(f);
    render();
  }

  // ---------- earnings ----------
  // Reads an optional local map of upcoming earnings dates. Degrades gracefully
  // when unknown. Rule: exit ONE DAY BEFORE the report.
  function loadEarnings() {
    try { return JSON.parse(localStorage.getItem(EARN_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function earningsInfo(sym, serverDate) {
    var map = loadEarnings();
    var d = serverDate || map[sym] || map[(sym || '').replace('.TA', '')];
    if (!d) return null;
    var when = new Date(d + 'T00:00:00');
    if (isNaN(when.getTime())) return null;
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var days = Math.round((when - today) / 86400000);
    return { date: d, days: days, exitToday: days <= 1 };
  }

  // ---------- helpers ----------
  function fmt(n, curr) {
    if (n == null || isNaN(n)) return '--';
    var s = (Math.abs(n) >= 100 ? n.toFixed(2) : n.toFixed(2));
    return (curr || '') + s;
  }
  function pct(n) { return (n >= 0 ? '+' : '') + n.toFixed(2) + '%'; }
  // Compact money / volume: 1.2K, 3.4M, 5.6B (curr prefix optional)
  function fmtBig(n, curr) {
    if (n == null || isNaN(n)) return '--';
    var a = Math.abs(n), s;
    if (a >= 1e9) s = (n / 1e9).toFixed(2) + 'B';
    else if (a >= 1e6) s = (n / 1e6).toFixed(a >= 1e7 ? 1 : 2) + 'M';
    else if (a >= 1e3) s = (n / 1e3).toFixed(0) + 'K';
    else s = String(Math.round(n));
    return (curr || '') + s;
  }

  // Last price per symbol as reported by the server's 60-second tracker (for symbols the client does not quote).
  var _srvPx = {};
  function indexServerPx(arr) {
    (arr || []).forEach(function (a) {
      if (!a || a.lastPrice == null) return;
      var old = _srvPx[a.sym], ts = a.lastPriceTs || 0;
      if (!old || ts >= old.ts) _srvPx[a.sym] = { price: a.lastPrice, ts: ts };
    });
  }
  function livePrice(sym) {
    try {
      if (window.priceCache && window.priceCache[sym] && window.priceCache[sym].price) {
        return window.priceCache[sym].price;
      }
    } catch (e) {}
    return _srvPx[sym] ? _srvPx[sym].price : null;
  }

  function loadTrades() {
    try { return JSON.parse(localStorage.getItem(TRADES_KEY) || '[]'); } catch (e) { return []; }
  }
  function saveTrades(t) { localStorage.setItem(TRADES_KEY, JSON.stringify(t)); usTouch('trades'); }

  // Open trades in the user's portfolio, keyed by symbol and by symbol|direction.
  function portfolioSet() {
    var m = {};
    loadTrades().forEach(function (t) { if (t.status === 'open') { m[t.sym] = true; m[t.sym + '|' + t.dir] = true; } });
    return m;
  }
  var _portSet = {};
  function inPort(sym) { return !!_portSet[sym]; }
  function addBtn(sym, extraEvt) {
    if (inPort(sym)) return '<button class="sig-btn in-port" disabled title="המניה כבר בתיק שלך">✔ כבר בתיק</button>';
    return '<button class="sig-btn" onclick="' + (extraEvt ? 'event.stopPropagation();' : '') + 'NTSignals.openTradeModal(\'' + sym + '\')">הוסף לתיק</button>';
  }
  function portTag(sym) { return inPort(sym) ? ' <span class="sr-inport">✔ בתיק</span>' : ''; }

  // Live quotes for open trades: the watchlist price cache only holds watchlist symbols, so
  // every open trade symbol is fetched explicitly and pushed into the shared price cache.
  var _tradePxTs = 0, _tradePxBusy = false;
  function refreshTradePrices(force) {
    if (_tradePxBusy || typeof window.fetchQuote !== 'function') return;
    if (!force && Date.now() - _tradePxTs < 8000) return;
    var syms = [];
    loadTrades().forEach(function (t) {
      if (t.status === 'open' && syms.indexOf(t.sym) === -1) syms.push(t.sym);
    });
    if (!syms.length) return;
    _tradePxBusy = true;
    Promise.all(syms.map(function (sym) {
      return Promise.resolve(window.fetchQuote(sym)).then(function (d) {
        if (d && d.price != null && window.priceCache) window.priceCache[sym] = d;
      }).catch(function () {});
    })).then(function () {
      _tradePxBusy = false;
      _tradePxTs = Date.now();
      try { checkExits(); } catch (e) {}
      if (activeTab === 'trades') render();
    }, function () { _tradePxBusy = false; });
  }

  // ---------- server signal feed (authoritative, plan-enforced) ----------
  function apiBase() {
    var v = '';
    try { v = (typeof window.API_BASE === 'string' && window.API_BASE) || localStorage.getItem('nt_api_base') || ''; } catch (e) {}
    // only our own server (or localhost for development) - a tampered setting must never redirect logins or data elsewhere
    return (/^https:\/\/(nextrade-lending\.onrender\.com|([a-z0-9-]+\.)?getnexttrade\.com)\/?$/i.test(v) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/i.test(v))
      ? v.replace(/\/$/, '') : 'https://nextrade-lending.onrender.com';
  }
  function authToken() { try { return localStorage.getItem('nt_token'); } catch (e) { return null; } }
  function loadServerCache() {
    try { return JSON.parse(localStorage.getItem(SERVER_KEY) || 'null'); } catch (e) { return null; }
  }

  // ---- CLOUD SYNC: trades, favorites, alerts and seen-exits are stored per user on the server so the signals
  // site and the installed app (and every device) show the same data. Newest write wins per key; the first
  // sync of a device merges what it already holds with the server copy, so nothing is lost.
  var US_KEYS = { trades: 'nt_trades', favs: 'nt_sig_favs', alerts: 'nt_sig_alerts', exitseen: 'nt_exit_seen' };
  var US_META = 'nt_us_meta';            // { owner, t: {key: ts}, dirty: {key: 1} }
  var _usTimer = null, _usLastPull = 0, _usPulling = false;
  function usScope() {
    try { var u = JSON.parse(localStorage.getItem('nt_user') || 'null'); return u && u.username ? String(u.username).toLowerCase() : ''; } catch (e) { return ''; }
  }
  function usMeta() {
    var m = null;
    try { m = JSON.parse(localStorage.getItem(US_META) || 'null'); } catch (e) {}
    if (!m || typeof m !== 'object') m = {};
    m.t = m.t || {}; m.dirty = m.dirty || {}; m.n = m.n || {};
    return m;
  }
  function usSaveMeta(m) { try { localStorage.setItem(US_META, JSON.stringify(m)); } catch (e) {} }
  // Data on this device belongs to one account — never carry it over to a different login.
  function usEnsureOwner() {
    var scope = usScope(); if (!scope) return null;
    var m = usMeta();
    if (m.owner && m.owner !== scope) {
      Object.keys(US_KEYS).forEach(function (k) { try { localStorage.removeItem(US_KEYS[k]); } catch (e) {} });
      m = { owner: scope, t: {}, dirty: {}, n: {} };
      usSaveMeta(m);
    } else if (!m.owner) { m.owner = scope; usSaveMeta(m); }
    return m;
  }
  function usDefault(k) { return (k === 'trades' || k === 'favs') ? [] : {}; }
  function usLocal(k) {
    try { var v = JSON.parse(localStorage.getItem(US_KEYS[k])); if (v != null) return v; } catch (e) {}
    return usDefault(k);
  }
  function usTouch(k) {
    if (!authToken()) return;
    var m = usMeta();
    if (!m.owner) { m.owner = usScope(); }
    if (!m.owner || m.owner !== usScope()) return;
    m.t[k] = Math.max(Date.now(), (m.t[k] || 0) + 1); m.dirty[k] = 1; usSaveMeta(m);
    clearTimeout(_usTimer); _usTimer = setTimeout(usPush, 700);
  }
  function usMerge(k, srv, loc) {
    if (k === 'trades') {
      var by = {}, out = [];
      (Array.isArray(srv) ? srv : []).forEach(function (t) { if (t && t.id) by[t.id] = t; });
      (Array.isArray(loc) ? loc : []).forEach(function (t) {
        if (!t || !t.id) return;
        if (!by[t.id] || (t.status === 'closed' && by[t.id].status !== 'closed')) by[t.id] = t;
      });
      Object.keys(by).forEach(function (id) { out.push(by[id]); });
      return out.sort(function (a, b) { return (b.openTs || 0) - (a.openTs || 0); });
    }
    if (k === 'favs') {
      var f = Array.isArray(srv) ? srv.slice() : [];
      (Array.isArray(loc) ? loc : []).forEach(function (s) { if (f.indexOf(s) === -1) f.push(s); });
      return f;
    }
    return Object.assign({}, loc && typeof loc === 'object' ? loc : {}, srv && typeof srv === 'object' ? srv : {});
  }
  // Sync runs silently in the background and retries by itself. The status line is shown ONLY for a real, lasting
  // problem: the session expired, or the server has not answered for 2+ minutes in a row.
  var US_BUILD = '20261203c';
  var US_SHOW_AFTER_MS = 120000;
  var _usSt = { state: 'idle', t: 0, msg: '', fails: 0, since: 0, hard: false };
  var _usRetry = null, _usShowT = null;
  function usLine() {
    var s = _usSt;
    if (!authToken()) return '<div id="usSyncLine" class="us-sync err" title="גרסה ' + US_BUILD + '">⚠️ לא מחובר לחשבון — הנתונים נשמרים רק במכשיר הזה</div>';
    if (s.state === 'err' && (s.hard || (s.fails >= 2 && Date.now() - s.since >= US_SHOW_AFTER_MS))) {
      return '<div id="usSyncLine" class="us-sync err" title="גרסה ' + US_BUILD + '" onclick="NTSignals.syncNow()">⚠️ ' + (s.hard ? s.msg : 'בעיית חיבור לשרת (' + s.msg + ') · הנתונים שמורים במכשיר ויסונכרנו אוטומטית') + ' · לחץ לנסות שוב</div>';
    }
    return '<div id="usSyncLine" class="us-sync" hidden></div>';
  }
  function usSetSt(state, msg, hard) {
    if (state === 'busy' && _usSt.state === 'err') return;   // keep the problem state steady while it retries
    var prev = _usSt;
    if (state === 'err') {
      _usSt = { state: 'err', t: Date.now(), msg: msg || '', fails: (prev.fails || 0) + 1, since: prev.state === 'err' && prev.since ? prev.since : Date.now(), hard: !!hard };
      clearTimeout(_usRetry); _usRetry = setTimeout(function () { try { _usPulling = false; usPull(true); } catch (e) {} }, 20000);
      clearTimeout(_usShowT); _usShowT = setTimeout(function () { var el = document.getElementById('usSyncLine'); if (el) el.outerHTML = usLine(); }, US_SHOW_AFTER_MS + 500);
    } else {
      _usSt = { state: state, t: Date.now(), msg: '', fails: state === 'ok' ? 0 : (prev.fails || 0), since: state === 'ok' ? 0 : (prev.since || 0), hard: false };
      if (state === 'ok') { clearTimeout(_usRetry); clearTimeout(_usShowT); }
    }
    var el = document.getElementById('usSyncLine');
    if (el) el.outerHTML = usLine();
  }
  // fetch with a timeout (a stalled request must never block the next sync); resolves { status, data }
  function usFetch(url, opts) {
    opts = opts || {};
    var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
    if (ctl) opts.signal = ctl.signal;
    var timer = setTimeout(function () { try { if (ctl) ctl.abort(); } catch (e) {} }, 25000);
    return fetch(url, opts).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) { clearTimeout(timer); return { status: r.status, data: d }; });
    }, function () { clearTimeout(timer); return { status: 0, data: null }; });
  }
  // the service worker answers failed requests with a fake 200 "{}", so success requires the server's {ok:true}
  function usErr(res) {
    if (res.status === 401 || res.status === 403) return 'ההתחברות פגה — התנתק והתחבר מחדש';
    if (res.status === 503) return 'השרת לא זמין כרגע, קוד 503';
    if (res.status === 0) return 'אין תגובה מהשרת';
    if (!res.data || !res.data.ok) return res.status > 200 ? 'שגיאת שרת, קוד ' + res.status : 'תשובה לא תקינה מהשרת';
    return '';
  }
  function usPush() {
    clearTimeout(_usTimer); _usTimer = null;
    var tok = authToken(); if (!tok) return Promise.resolve();
    var m = usMeta(), items = {}, keys = [], sent = {};
    Object.keys(m.dirty).forEach(function (k) {
      if (!US_KEYS[k]) return;
      items[k] = { v: usLocal(k) };
      sent[k] = m.t[k] || 0;
      keys.push(k);
    });
    if (!keys.length) return Promise.resolve();
    usSetSt('busy');
    return usFetch(apiBase() + '/api/userstate', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + tok },
      body: JSON.stringify({ items: items })
    }).then(function (res) {
      var e = usErr(res);
      if (e) { usSetSt('err', e, res.status === 401 || res.status === 403); return; }
      var m2 = usMeta(), changed = false, srvItems = res.data.items || {};
      keys.forEach(function (k) {
        var srv = srvItems[k]; if (!srv) return;
        if ((m2.t[k] || 0) === sent[k]) {
          // untouched since the push: take the server's merged copy (it may hold trades from another device)
          delete m2.dirty[k];
          if (JSON.stringify(srv.v) !== JSON.stringify(usLocal(k))) { try { localStorage.setItem(US_KEYS[k], JSON.stringify(srv.v)); changed = true; } catch (er) {} }
        }
        m2.n[k] = srv.n;
      });
      usSaveMeta(m2);
      usSetSt('ok');
      if (changed) { try { if (feedVisible()) render(); } catch (er) {} }
      usApply(srvItems);
    });
  }
  // Compare the server's versions with the ones this device has seen; adopt whatever changed elsewhere.
  function usApply(items) {
    var m = usMeta(), changed = false, up = false;
    items = items || {};
    Object.keys(US_KEYS).forEach(function (k) {
      var srv = items[k], lsKey = US_KEYS[k];
      if (m.dirty[k]) { up = true; return; }
      var hasLocal = localStorage.getItem(lsKey) != null;
      if (!srv) {
        if (hasLocal && m.n[k] === undefined) { m.t[k] = Date.now(); m.dirty[k] = 1; up = true; }   // first upload from this device
        return;
      }
      if (m.n[k] === undefined) {   // first sync of this device: merge what it holds with the account copy
        if (!hasLocal) { localStorage.setItem(lsKey, JSON.stringify(srv.v)); }
        else { localStorage.setItem(lsKey, JSON.stringify(usMerge(k, srv.v, usLocal(k)))); m.t[k] = Date.now(); m.dirty[k] = 1; up = true; }
        m.n[k] = srv.n; changed = true;
        return;
      }
      if (srv.n !== m.n[k]) { localStorage.setItem(lsKey, JSON.stringify(srv.v)); m.n[k] = srv.n; changed = true; }
    });
    usSaveMeta(m);
    if (up) { clearTimeout(_usTimer); _usTimer = setTimeout(usPush, 300); }
    if (changed) { try { if (feedVisible()) render(); } catch (e) {} }
  }
  function usPull(force) {
    var tok = authToken();
    if (!tok || _usPulling) return;
    if (!force && Date.now() - _usLastPull < 10000) return;
    if (!usEnsureOwner()) return;
    if (_usTimer) return;                        // a push is about to run and will bring the merged copy back
    _usPulling = true; _usLastPull = Date.now();
    if (_usSt.state !== 'ok') usSetSt('busy');
    usFetch(apiBase() + '/api/userstate', { headers: { 'Authorization': 'Bearer ' + tok }, cache: 'no-store' })
      .then(function (res) {
        _usPulling = false;
        var e = usErr(res);
        if (e) { usSetSt('err', e, res.status === 401 || res.status === 403); return; }
        usSetSt('ok');
        usApply(res.data.items);
      });
  }
  function syncNow() {
    if (!authToken()) { render(); return; }
    usSetSt('busy');
    Promise.resolve(usPush()).then(function () {
      _usPulling = false; _usLastPull = 0;
      usPull(true);
      syncServerSignals(true);
    });
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') { usPull(true); try { syncServerSignals(true); } catch (e) {} } });
  window.addEventListener('focus', function () { usPull(); try { syncServerSignals(); } catch (e) {} });

  // ---- SIGNAL ALERTS ("קבע התראה"): the user arms an alert on a signal card; when the scanner confirms the
  // entry (every condition met) the card shows a green ✔ trigger box with the stock, direction and entry price.
  // The trigger stays on the card until the card itself disappears. Nothing pops up anywhere else.
  var ALERTS_STORE = 'nt_sig_alerts';
  function loadSigAlerts() { try { return JSON.parse(localStorage.getItem(ALERTS_STORE) || '{}') || {}; } catch (e) { return {}; } }
  function saveSigAlerts(m) { try { localStorage.setItem(ALERTS_STORE, JSON.stringify(m)); } catch (e) {} usTouch('alerts'); }
  function alertKey(sym, dir) { return sym + '|' + dir; }
  function feedVisible() { var f = document.getElementById('signalFeed'); return !!(f && f.getClientRects().length > 0); }

  // Arm triggers, and drop alerts whose card is gone (signal expired / moved to the portfolio).
  function checkAlertTriggers(allSigs, haveFeed) {
    var m = loadSigAlerts(), changed = false;
    Object.keys(m).forEach(function (k) {
      var a = m[k];
      var s = null;
      for (var i = 0; i < allSigs.length; i++) { if (alertKey(allSigs[i].sym, allSigs[i].dir) === k && !allSigs[i].planOnly) { s = allSigs[i]; break; } }
      if (!s) {
        // the plan card is replaced by the entry card under a new key — only forget once the feed itself is loaded
        var anyForm = allSigs.some(function (x) { return alertKey(x.sym, x.dir) === k; });
        if (!anyForm && haveFeed) { delete m[k]; changed = true; }
        return;
      }
      if (!a.trig && s.scanStatus === 'entry' && s.entry != null) {
        a.trig = { price: s.entry, ts: Date.now() }; changed = true;
      }
    });
    if (changed) saveSigAlerts(m);
  }

  // ---- EXIT ALERTS: tell the user to get OUT when a stop breaks (or a target is reached) ----
  // Two sources, polled every minute while the app is open:
  //  1) the user's own open trades (portfolio) vs live price, and
  //  2) the server's 60-second tracker (signal.exit) for every entry it published.
  var EXIT_SEEN_KEY = 'nt_exit_seen';
  function loadExitSeen() { try { return JSON.parse(localStorage.getItem(EXIT_SEEN_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function saveExitSeen(m) {
    var cut = Date.now() - 14 * 24 * 3600e3;
    Object.keys(m).forEach(function (k) { if (m[k] < cut) delete m[k]; });
    try { localStorage.setItem(EXIT_SEEN_KEY, JSON.stringify(m)); } catch (e) {}
    usTouch('exitseen');
  }
  function checkExits() {
    // Alerts live ONLY on the signals site: nothing pops up over the technical-analysis site. Events are not
    // marked "seen" while the feed is closed, so they appear the moment the user opens the signals site.
    if (!feedVisible()) return;
    var seen = loadExitSeen(), fresh = [], changed = false, now = Date.now();
    function once(a, uniq) {
      if (seen[uniq]) return;
      var sd = 'sd_' + a.sym + '_' + a.dir + '_' + a.type;
      seen[uniq] = now; changed = true;
      if (seen[sd] && now - seen[sd] < 12 * 3600e3) return;   // same event already announced via the other source
      seen[sd] = now;
      fresh.push(a);
    }
    loadTrades().forEach(function (t) {
      if (t.status !== 'open' || t.stop == null) return;
      var live = livePrice(t.sym);
      if (live == null) return;
      var long = t.dir === 'long';
      var type = (long ? live <= t.stop : live >= t.stop) ? 'stop' : ((t.tp != null && (long ? live >= t.tp : live <= t.tp)) ? 'target' : null);
      if (type) once({ sym: t.sym, dir: t.dir, curr: t.curr, type: type, entry: t.entry, stop: t.stop, tp: t.tp, price: live }, 'tr_' + t.id + '_' + type);
    });
    var sc = loadServerCache();
    ((sc && sc.data) || []).forEach(function (a) {
      if (!a || !a.tracked || !a.exit || now - a.exit.ts > 24 * 3600e3) return;
      var dir = a.direction === 'short' ? 'short' : 'long';
      once({ sym: a.sym, dir: dir, curr: (a.sym && (a.sym.charAt(0) === '^' || a.sym === 'TA35.TA')) ? '' : (a.curr || ''), type: a.exit.type === 'stop' ? 'stop' : 'target',
             entry: a.entry, stop: a.stop, tp: a.target, price: a.exit.price }, 'sg_' + (a.key || a.sym) + '_' + a.exit.ts);
    });
    if (changed) saveExitSeen(seen);
    if (!fresh.length) return;
    showExitModal(fresh);
  }
  var _exitQueue = [];
  function showExitModal(list) {
    _exitQueue = _exitQueue.concat(list);
    var ov = document.getElementById('ntExitOv');
    if (!ov) { ov = document.createElement('div'); ov.id = 'ntExitOv'; document.body.appendChild(ov); }
    var hasStop = _exitQueue.some(function (a) { return a.type === 'stop'; });
    var items = _exitQueue.map(function (a) {
      var sign = a.dir === 'long' ? 1 : -1;
      var pnl = (a.entry && a.price != null) ? ((a.price - a.entry) / a.entry * 100 * sign) : null;
      var pnlTxt = pnl == null ? '' : ' · <span class="' + (pnl >= 0 ? 'pos' : 'neg') + '" dir="ltr">' + (pnl >= 0 ? '+' : '') + pnl.toFixed(1) + '%</span>';
      return '<div class="nt-exit-item ' + a.type + '">' +
        '<div class="nt-exit-sym">' + esc(dispSym(a.sym)) + ' <small>' + (a.dir === 'long' ? 'לונג' : 'שורט') + '</small></div>' +
        '<div class="nt-exit-msg">' + (a.type === 'stop' ? '🛑 <b>הסטופ נשבר — צא מהעסקה עכשיו</b>' : '🎯 <b>הגעת ליעד — שקול לממש רווח</b>') + '</div>' +
        '<div class="nt-exit-det">מחיר ' + fmt(a.price, a.curr) + ' · סטופ ' + fmt(a.stop, a.curr) + (a.tp != null ? ' · יעד ' + fmt(a.tp, a.curr) : '') + ' · כניסה ' + fmt(a.entry, a.curr) + pnlTxt + '</div>' +
      '</div>';
    }).join('');
    ov.innerHTML = '<div class="nt-exit-box ' + (hasStop ? 'stop' : 'hit') + '" dir="rtl" role="alertdialog">' +
      '<div class="nt-exit-title">' + (hasStop ? '🛑 התראת יציאה' : '🎯 יעד הושג') + '</div>' + items +
      '<div class="nt-exit-foot"><button class="nt-exit-go" onclick="NTSignals.exitGo()">פתח את העסקאות שלי</button>' +
      '<button class="nt-exit-ok" onclick="NTSignals.exitDismiss()">הבנתי</button></div></div>';
    ov.style.display = 'flex';
  }
  function exitDismiss() {
    _exitQueue = [];
    var ov = document.getElementById('ntExitOv');
    if (ov) ov.style.display = 'none';
  }
  function exitGo() { exitDismiss(); try { show(); switchTab('trades'); } catch (e) {} }

  // Pull the plan-gated signal feed from the server and cache it. The server
  // decides WHICH signals this user is entitled to — the client cannot unlock more.
  function syncServerSignals(force) {
    var token = authToken();
    if (!token) return; // demo / offline — fall back to the local scanner feed
    if (!force && Date.now() - _lastSync < 45000) return;
    _lastSync = Date.now();
    fetch(apiBase() + '/api/signals', {
      headers: { 'Authorization': 'Bearer ' + token },
      cache: 'no-cache'   // conditional request (ETag): an unchanged feed costs a 304, not the whole list
    }).then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !Array.isArray(d.signals)) return;
        setTimeout(function () { try { if (window.NTPlanOverlay) window.NTPlanOverlay.refresh(); } catch (e) {} }, 50);
        try {
          localStorage.setItem(SERVER_KEY, JSON.stringify({
            ts: Date.now(), data: d.signals, total: d.total,
            isPremium: d.isPremium, tier: d.tier, delayedMs: d.delayedMs, lastScan: d.lastScan, resting: !!d.scannerResting
          }));
        } catch (e) {}
        indexServerPx(d.signals);
        try { checkExits(); } catch (e) {}
        // keep the plan badge/UI + limits honest with the server's authoritative answer
        try {
          if (window.NTPlan) window.NTPlan.applyServerPlan({
            plan: d.plan || (d.isPremium ? 'premium' : 'free'), tier: d.tier, limits: d.limits
          });
        } catch (e) {}
        render();
      })
      .catch(function () {});
  }

  // ---------- red badge on the "signals" tab: how many entry signals are live right now ----------
  var _badgeN = null;
  function updateSigBadge() {
    var el = document.getElementById('sfSigBadge');
    if (!el) return;
    var n = 0;
    try {
      dedupedSignals().forEach(function (s) { var k = signalStatus(s).key; if (k === 'now' || k === 'active') n++; });
    } catch (e) { return; }
    el.hidden = n === 0;
    el.textContent = n > 99 ? '99+' : String(n);
    if (_badgeN != null && n > _badgeN) { el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop'); }
    _badgeN = n;
    try { if (navigator.setAppBadge) { if (n) navigator.setAppBadge(n); else navigator.clearAppBadge(); } } catch (e) {}
  }

  // ---------- phone push notifications (Web Push) for every new entry signal ----------
  var PUSH_OK = !!(window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);
  var _push = { on: false, srv: false, busy: false, syncing: false, msg: '' };
  var PUSH_FLAG = 'nt_push_on';
  function pushFlag() { try { return localStorage.getItem(PUSH_FLAG) === '1'; } catch (e) { return false; } }
  function setPushFlag(v) { try { if (v) localStorage.setItem(PUSH_FLAG, '1'); else localStorage.removeItem(PUSH_FLAG); } catch (e) {} }
  // the bell must look "on" from the first paint after a reload — it must not wait for (or depend on) a server round-trip
  try { _push.on = pushFlag() && !(localStorage.getItem('nt_push_off') === '1') && typeof Notification !== 'undefined' && Notification.permission === 'granted'; } catch (e) {}
  function u8ToB64Url(buf) {
    var u = new Uint8Array(buf), s = '';
    for (var i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64ToU8(b64) {
    var pad = '='.repeat((4 - b64.length % 4) % 4), s = (b64 + pad).replace(/-/g, '+').replace(/_/g, '/'), raw = atob(s), out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function pushApi(path, method, body) {
    var tok = authToken();
    return fetch(apiBase() + path, {
      method: method || 'GET',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + tok },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) { return r.json().catch(function () { return null; }).then(function (d) { return { status: r.status, data: d }; }); });
  }
  function pushRegistration() { return navigator.serviceWorker.ready; }
  function pushOff() { try { return localStorage.getItem('nt_push_off') === '1'; } catch (e) { return false; } }
  function setPushOff(v) { try { if (v) localStorage.setItem('nt_push_off', '1'); else localStorage.removeItem('nt_push_off'); } catch (e) {} }
  // Make sure this browser's subscription is known to the server for the logged-in account (idempotent).
  // The bell reflects THIS DEVICE (permission + a live browser subscription); the server round-trip only runs in the
  // background and is retried when it fails, so a cold or restarting server never switches the bell off.
  var _pushRetry = { n: 0, t: null };
  function pushRetryLater() {
    if (_pushRetry.n >= 5 || !authToken()) return;
    var d = [5, 15, 45, 120, 300][_pushRetry.n++] * 1000;
    clearTimeout(_pushRetry.t);
    _pushRetry.t = setTimeout(function () { pushSync(!pushOff()).then(function () { try { render(); } catch (e) {} }); }, d);
  }
  function pushSubscribeFresh(reg, key) { return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(key) }); }
  function pushSync(createIfGranted) {
    if (!PUSH_OK || !authToken() || Notification.permission !== 'granted' || _push.syncing) return Promise.resolve();
    _push.syncing = true;
    var failed = false;
    return pushRegistration().then(function (reg) {
      return reg.pushManager.getSubscription().then(function (sub) {
        if (!sub && !createIfGranted) return null;
        return pushApi('/api/push/key').then(function (k) {
          if (!k.data || !k.data.key) { failed = true; return sub; }   // server not ready — keep what the device has, retry later
          if (!sub) return pushSubscribeFresh(reg, k.data.key);
          var cur = sub.options && sub.options.applicationServerKey;
          // the server's key changed (e.g. regenerated): the old subscription can never receive anything → renew it
          if (cur && u8ToB64Url(cur) !== k.data.key) return sub.unsubscribe().then(function () { return pushSubscribeFresh(reg, k.data.key); });
          return sub;
        });
      });
    }).then(function (sub) {
      if (!sub) { _push.on = false; _push.srv = false; setPushFlag(false); return; }
      if (!pushOff()) { _push.on = true; setPushFlag(true); }
      return pushApi('/api/push/subscribe', 'POST', { subscription: sub.toJSON() }).then(function (r) {
        _push.srv = !!(r.data && r.data.ok);
        if (_push.srv) _pushRetry.n = 0; else if (r.status !== 401) failed = true;
      });
    }).catch(function () { failed = true; }).then(function () {
      _push.syncing = false;
      if (failed) pushRetryLater();
    });
  }
  function pushEnable() {
    if (!PUSH_OK || _push.busy) return;
    _push.busy = true; setPushOff(false); _pushRetry.n = 0;
    Notification.requestPermission().then(function (perm) {
      if (perm !== 'granted') { pushToast('ההתראות נחסמו בדפדפן — אפשר לאפשר אותן בהגדרות האתר'); return; }
      return pushSync(true).then(function () { pushToast(_push.srv ? '🔔 התראות פוש הופעלו' : (_push.on ? '🔔 התראות הופעלו — מסנכרן מול השרת ברקע' : 'לא הצלחנו להפעיל התראות כרגע — נסה שוב בעוד רגע')); });
    }).catch(function () { pushToast('לא הצלחנו להפעיל התראות כרגע'); }).then(function () { _push.busy = false; try { render(); } catch (e) {} });
  }
  function pushDisable() {
    if (!PUSH_OK) return;
    setPushOff(true); setPushFlag(false); _push.menu = false;
    pushRegistration().then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) {
      if (!sub) return;
      var ep = sub.endpoint;
      return sub.unsubscribe().then(function () { return pushApi('/api/push/unsubscribe', 'POST', { endpoint: ep }); });
    }).catch(function () {}).then(function () { _push.on = false; _push.srv = false; try { render(); } catch (e) {} });
  }
  // coming back to the app/tab: if the server never acknowledged this device, try again right away
  document.addEventListener('visibilitychange', function () {
    if (document.hidden || !PUSH_OK || !authToken() || Notification.permission !== 'granted' || pushOff()) return;
    if (!_push.srv) { _pushRetry.n = Math.min(_pushRetry.n, 3); pushSync(true).then(function () { try { render(); } catch (e) {} }); }
  });
  // tiny toast for push feedback (no permanent banner)
  function pushToast(msg) {
    var el = document.getElementById('ntPushToast');
    if (!el) { el = document.createElement('div'); el.id = 'ntPushToast'; document.body.appendChild(el); }
    el.textContent = msg; el.className = 'show';
    clearTimeout(pushToast._t); pushToast._t = setTimeout(function () { el.className = ''; }, 3500);
  }
  function pushTest() {
    _push.menu = false;
    pushApi('/api/push/test', 'POST').then(function (r) {
      pushToast(r.data && r.data.ok ? '🔔 נשלחה הודעת בדיקה לטלפון' : ((r.data && r.data.error) || 'השליחה נכשלה'));
      try { render(); } catch (e) {}
    }).catch(function () { pushToast('השליחה נכשלה'); });
  }
  // One small bell in the signals toolbar: grey = off (tap to turn on), green = on (tap for test / turn off).
  function pushBell() {
    if (!authToken() || !PUSH_OK) return '';
    var on = _push.on && Notification.permission === 'granted', denied = Notification.permission === 'denied';
    var html = '<span class="sf-bell-wrap"><button type="button" class="sf-bell' + (on ? ' on' : '') + (denied ? ' denied' : '') + '"' +
      ' title="' + (on ? 'התראות פוש לטלפון פעילות' : (denied ? 'ההתראות חסומות בהגדרות הדפדפן' : 'הפעל התראות פוש לטלפון על איתותי כניסה')) + '"' +
      (_push.busy ? ' disabled' : '') + ' onclick="NTSignals.pushBellClick()">' + (on ? '🔔' : '🔕') + '</button>';
    if (on && _push.menu) {
      html += '<span class="sf-bell-menu"><button type="button" onclick="NTSignals.pushTest()">שלח בדיקה</button><button type="button" onclick="NTSignals.pushDisable()">כבה התראות</button></span>';
    }
    return html + '</span>';
  }
  function pushBellClick() {
    if (Notification.permission === 'denied') { pushToast('ההתראות חסומות — אפשר לאפשר אותן בהגדרות האתר בדפדפן'); return; }
    if (_push.on && Notification.permission === 'granted') { _push.menu = !_push.menu; try { render(); } catch (e) {} return; }
    pushEnable();
  }  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', function (e) {
      if (e.data && e.data.type === 'nt-open-signals') { try { show(); switchTab(e.data.tab === 'trades' ? 'trades' : 'signals'); } catch (er) {} }
    });
  }

  // Index / commodity / forex tickers are shown with readable names (e.g. ^GSPC → S&P 500).
  var SPECIAL_SYM = {
    '^GSPC': { disp: 'S&P 500', name: 'מדד S&P 500' },
    'TA35.TA': { disp: 'ת״א 35', name: 'מדד תל אביב 35' },
    'GC=F': { disp: 'GOLD', name: 'זהב (חוזה עתידי)' },
    'SI=F': { disp: 'SILVER', name: 'כסף (חוזה עתידי)' },
    'CL=F': { disp: 'OIL', name: 'נפט WTI (חוזה עתידי)' },
    'EURUSD=X': { disp: 'EUR/USD', name: 'אירו/דולר' }
  };
  function dispSym(sym) {
    var sp = SPECIAL_SYM[sym];
    return sp ? sp.disp : (sym || '').replace('.TA', '');
  }
  function friendlyName(sym, name) {
    var sp = SPECIAL_SYM[sym];
    return sp ? sp.name : (name || (sym || '').replace('.TA', ''));
  }
  // Small "Tel Aviv listing" tag so a TASE line (prices in ₪) is never mistaken for the US listing.
  function mktTag(sym) {
    return (/\.TA$/i.test(sym || '') && !SPECIAL_SYM[sym])
      ? ' <span style="font-size:10px;font-weight:700;padding:1px 6px;border-radius:6px;background:rgba(255,255,255,.1);color:#9fb3c8;vertical-align:middle">ת״א · ₪</span>'
      : '';
  }

  // Read scanner signals and normalize into a rich signal object. Prefers the
  // server feed (authoritative) and falls back to the local scanner (ib_alerts2).
  function loadSignals() {
    var raw;
    var sc = loadServerCache();
    if (sc && Array.isArray(sc.data)) {
      raw = sc.data;
      _serverInfo = { total: sc.total, isPremium: sc.isPremium, tier: sc.tier || (sc.isPremium ? 'premium' : 'free'), delayedMs: sc.delayedMs, lastScan: sc.lastScan, resting: !!sc.resting };
    } else {
      _serverInfo = null;
      try { raw = JSON.parse(localStorage.getItem(ALERTS_KEY) || '[]'); } catch (e) { raw = []; }
    }
    var out = [];
    indexServerPx(raw);
    raw.forEach(function (a) {
      var cond = a.condition || '';
      var isBuy  = cond === 'buy_signal'  || a.direction === 'long'  || a.direction === 'bullish';
      var isSell = cond === 'sell_signal' || a.direction === 'short' || a.direction === 'bearish';
      if (!isBuy && !isSell) return;
      // Hard rule: no short above SMA30, no long below it (drops stale/cached signals too).
      // A TRACKED (already published) entry is exempt: it must stay visible to deliver its exit message.
      if (!a.tracked && a.sma30 != null && a.price != null && ((isSell && !isBuy && a.price >= a.sma30) || (isBuy && !isSell && a.price < a.sma30))) return;
      if (/=[FX]$|-USD$/i.test(a.sym || '')) return;   // only stocks + the two indices
      // No shorts in Tel Aviv (stocks and the TA-35 index); a forming breakout/breakdown plan is shown only from the
      // 5th weekly candle on (4 completed closes) — pullback plans have no candle count.
      if (!a.tracked && isSell && !isBuy && /\.TA$/i.test(a.sym || '')) return;
      if (!a.tracked && a.planOnly && a.plan && a.plan.kind !== 'pullback' &&
          !(a.plan.stage === 'await_retest' || a.plan.stage === 'entry' || (a.plan.stage === 'holding' && (a.plan.closes || 0) >= (a.plan.needed || 5) - 1))) return;
      // Liquidity floor (also applied by the server): US stocks need >= $10M average daily turnover, TASE >= 1M.
      // Drops stale cached signals of thin stocks at once, before the server has re-scanned.
      if (!(a.sym && (a.sym.charAt(0) === '^' || a.sym === 'TA35.TA')) && a.avgTurnover != null &&
          a.avgTurnover < (/\.TA$/i.test(a.sym || '') ? 1000000 : 10000000)) return;
      var dir = isBuy ? 'long' : 'short';
      var levels = computeLevels(a, dir);
      out.push({
        sym: a.sym, name: friendlyName(a.sym, a.name),
        key: a.key || (a.sym + '_' + dir),
        dir: dir, curr: (a.sym && (a.sym.charAt(0) === '^' || a.sym === 'TA35.TA')) ? '' : (a.curr || ''),
        price: a.price,
        entry: levels.entry, stop: levels.stop, tp: levels.tp, rr: levels.rr,
        ts: a.ts || 0, date: a.date || '', time: a.time || '',
        trendType: a.trendType || '',
        setup: a.setup || '',
        reasons: Array.isArray(a.reasons) ? a.reasons : [],
        alertLevel: (a.alertLevel != null ? a.alertLevel : null),
        alertSide: a.alertSide || '',
        avgTurnover: (a.avgTurnover != null ? a.avgTurnover : null),
        earnDate: a.earnDate || '',
        earnEst: !!a.earnEst,
        avgVolume: (a.avgVolume != null ? a.avgVolume : null),
        lastWeekTurnover: (a.lastWeekTurnover != null ? a.lastWeekTurnover : null),
        scanStatus: a.status || '',
        plan: a.plan || null,
        planOnly: !!a.planOnly,
        aggr: a.aggr || null,
        tracked: !!a.tracked,
        exit: a.exit || null,
        lastPrice: a.lastPrice != null ? a.lastPrice : null
      });
    });
    return out;
  }

  // Entry / Stop / TP — prefer the scanner's own levels (SMA30 method), else
  // fall back to the legacy 1:2 computation from price + 5-week structure.
  function computeLevels(a, dir) {
    if (a.entry != null && a.stop != null && a.target != null) {
      return { entry: a.entry, stop: a.stop, tp: a.target, rr: '1:' + (a.rr || 2) };
    }
    var entry = a.price;
    var stop, tp, risk;
    var struct = a.support5; // long: 5-wk support low; short: 5-wk resistance high
    if (dir === 'long') {
      stop = (struct != null && struct < entry) ? struct : entry * 0.95;
      risk = entry - stop;
      tp = entry + 2 * risk;
    } else {
      stop = (struct != null && struct > entry) ? struct : entry * 1.05;
      risk = stop - entry;
      tp = entry - 2 * risk;
    }
    return { entry: entry, stop: stop, tp: tp, rr: '1:2' };
  }

  // Status of a signal relative to the live price, with distance-to-entry.
  // waiting → armed (within ~1.5% of entry) → active (past entry) → hit / stopped.
  // "now" = the scanner itself says the entry conditions are complete (break + 5 candles + retest, or a
  // confirmed reversal at support) and price is still in the entry window — the one state worth shouting about.
  function signalStatus(s) {
    var st = signalStatusBase(s);
    // "now" only while price is still inside the entry window (a signal that already ran 5%+ is just an open trade).
    if (s.scanStatus === 'entry' && !s.planOnly && (st.key === 'armed' || st.key === 'active') && (st.dist == null || Math.abs(st.dist) <= 2)) st.key = 'now';
    return st;
  }
  function signalStatusBase(s) {
    var live = livePrice(s.sym);
    if (s.exit) {
      // The server's 60-second tracker already saw the stop / target hit — final, whatever the price does later.
      return { key: s.exit.type === 'stop' ? 'stopped' : 'hit', dist: (live != null && s.entry) ? ((live - s.entry) / s.entry) * 100 : null };
    }
    if (s.planOnly) {
      // Setup still forming — never "armed/active", whatever the live price does.
      return { key: 'plan', dist: (live != null && s.entry) ? ((live - s.entry) / s.entry) * 100 : null };
    }
    if (live == null) {
      // No live price: lean on the scanner's own armed/entry status if present.
      if (s.scanStatus === 'entry') return { key: 'armed', dist: null };
      return { key: 'waiting', dist: null };
    }
    var dist = ((live - s.entry) / s.entry) * 100; // +above / -below entry
    if (s.dir === 'long') {
      if (live <= s.stop) return { key: 'stopped', dist: dist };
      if (live >= s.tp) return { key: 'hit', dist: dist };
      if (s.tracked) return { key: 'active', dist: dist };   // published entry, still between stop and target = open trade
      if (live >= s.entry) return { key: 'active', dist: dist };
      if (Math.abs(dist) <= 1.5) return { key: 'armed', dist: dist };
      return { key: 'waiting', dist: dist };
    } else {
      if (live >= s.stop) return { key: 'stopped', dist: dist };
      if (live <= s.tp) return { key: 'hit', dist: dist };
      if (s.tracked) return { key: 'active', dist: dist };
      if (live <= s.entry) return { key: 'active', dist: dist };
      if (Math.abs(dist) <= 1.5) return { key: 'armed', dist: dist };
      return { key: 'waiting', dist: dist };
    }
  }
  var STATUS_TXT = {
    now: '🔥 כניסה עכשיו',
    waiting: 'ממתין לכניסה',
    armed: '⚡ קרוב לכניסה',
    active: '📍 אות כניסה פעיל',
    hit: '🎯 הגיע ליעד',
    stopped: '🛑 הסטופ נשבר — צא',
    plan: '⏳ לא להיכנס עדיין'
  };

  // ---------- "plan" stepper: break → 5 candles → retest → entry ----------
  function planStageText(p) {
    if (!p) return '';
    var bd = p.kind === 'breakdown';
    if (p.kind === 'pullback') return p.stage === 'entry' ? 'אפשר להיכנס' : (p.stage === 'approach' ? 'ממתין לחזרה לתמיכה' : 'ממתין לנר היפוך + מחזור');
    if (p.stage === 'approach') return bd ? 'מתקרב לתמיכה — טרם נשברה' : 'מתקרב להתנגדות — טרם נפרצה';
    if (p.stage === 'holding') return p.closes >= p.needed - 1 ? 'נר ' + p.needed + ' מתוך ' + p.needed + ' מתהווה' : 'נר ' + Math.min(p.closes, p.needed) + ' מתוך ' + p.needed;
    if (p.stage === 'await_retest') return p.pumpWait ? 'ממתין לעצירה במחיר' : 'ממתין לריטסט';
    if (p.stage === 'await_reversal') return 'ממתין לעצירה + נר אישור';
    if (p.stage === 'entry') return 'אפשר להיכנס';
    return '';
  }
  function planBanner(s) {
    var p = s.plan;
    if (!p) return '';
    var bd = p.kind === 'breakdown';
    var lvl = fmt(p.level, s.curr);
    var word = bd ? 'התמיכה' : 'ההתנגדות';
    var msg, cls = 'wait';
    if (p.pumpWait) {
      var pw = p.pumpWait, kindHe = { red: 'נר שבועי אדום', doji: 'נר שבועי דוג׳י', sma30: 'דחייה מ-SMA30', green: 'נר שבועי ירוק' };
      if (pw.down) {
        msg = '🚫 אל תיכנס ללונג — המחיר ירד ' + pw.rallyPct + '% ' + (pw.sharp ? 'בשני נרות שבועיים חזקים ברצף בדרך לתמיכה' : 'ב-' + pw.weeks + ' שבועות בנרות חזקים ובמחזורים מתרחבים') + ', וסביר שימשיך דרך התמיכה ' + lvl + '. ' +
          (pw.stall
            ? 'זוהתה עצירה (' + kindHe[pw.stall.kind] + ' · ' + pw.stall.time + ') — ממתינים לשבוע אישור נוסף בלי שפל חדש מתחת ' + fmt(pw.peakHigh, s.curr) + '. רק אז אישור כניסה.'
            : 'ממתינים לעצירה: נר שבועי דוג׳י / ירוק. רק שבוע אחרי העצירה יינתן אישור כניסה.');
      } else
      msg = '🚫 אל תיכנס לשורט — המחיר עלה ' + pw.rallyPct + '% ב-' + (pw.weeks + 1) + ' נרות שבועיים לעבר ההתנגדות ' + lvl + ', במחזורי מסחר גבוהים מהממוצע של 3 החודשים האחרונים. ' +
        (pw.stall
          ? 'נר דוג׳י נוצר (' + pw.stall.time + ') — ממתינים לנר שבועי נוסף שיושלם בלי שיא חדש מעל ' + fmt(pw.peakHigh, s.curr) + '. רק אז אישור לשורט.'
          : 'ממתינים שהמחיר ייעצר על ההתנגדות עם נר שבועי דוג׳י. רק אחריו, ועם נר נוסף שהושלם, יינתן אישור לשורט.');
    } else if (p.supplyZone && p.stage === 'await_retest') {
      msg = '⏳ אל תיכנס עדיין — ההתנגדות ' + fmt(p.zoneLo, s.curr) + ' נפרצה, ואזור הקונים ' + fmt(p.zoneLo, s.curr) + '–' + fmt(p.zoneHi, s.curr) + ' הפך לתמיכה. כניסה מעט מעל האזור ב-' + fmt(p.entry, s.curr) +
        ' בחזרת המחיר אליו · סטופ ' + fmt(p.stop, s.curr) + ' · יעד ' + fmt(p.target, s.curr) + ' (השיא השבועי האחרון).';
    } else if (p.kind === 'pullback' && p.aggrEntry && p.stage !== 'entry') {
      cls = 'near';
      msg = '⚡ המחיר נוגע ב' + (p.sma ? '-SMA30 ' : 'תמיכה ') + lvl + (p.sma ? '' : ' (' + p.touches + ' נגיעות' + (p.body ? ', גופי נרות' : '') + ')') + ' — כניסה אגרסיבית אפשרית מיד על הרמה ' + fmt(p.entry, s.curr) +
        ' (סטופ ' + fmt(p.stop, s.curr) + ' · יעד ' + fmt(p.target, s.curr) + '), בלי להמתין לנר אישור. ' +
        (p.solid ? 'סולידית: כניסה ' + fmt(p.solid.entry, s.curr) + ' אחרי נר אישור או עלייה מעל SMA30 (סטופ ' + fmt(p.solid.stop, s.curr) + ' · יעד ' + fmt(p.solid.target, s.curr) + ' · 1:' + p.solid.rr + ').'
                   : 'סולידית: להמתין לנר היפוך ירוק ומחזור מעל הממוצע.') +
        (p.dumpWarn ? ' ⚠️ המחיר ירד ' + p.dumpWarn.rallyPct + '% ב-' + p.dumpWarn.weeks + ' שבועות במחזורים מתרחבים — כניסה אגרסיבית כאן מסוכנת במיוחד.' : '');
    } else if (p.kind === 'pullback' && p.stage === 'approach') {
      msg = '⏳ אל תיכנס עדיין — המחיר עוד לא חזר לתמיכה ' + lvl + ' (' + p.touches + ' נגיעות). כניסה רק בחזרה אליה עם נר היפוך ומחזור מעל הממוצע.';
    } else if (p.kind === 'pullback' && p.stage !== 'entry') {
      msg = '⏳ אל תיכנס עדיין — המחיר חזר לתמיכה ' + lvl + ' (' + p.touches + ' נגיעות)' +
        (p.volContracting ? ' במחזורי מסחר מתכווצים' : '') + '. כניסה רק כשהוא עולה ממנה עם נר היפוך ומחזור מעל הממוצע.';
    } else if (p.stage === 'approach') {
      msg = '⏳ אל תיכנס עדיין — ' + word + ' ' + lvl + ' (' + p.touches + ' נגיעות) עוד לא ' + (bd ? 'נשברה' : 'נפרצה') +
        '. כניסה רק אחרי ' + (bd ? 'שבירה + 5 נרות שבועיים מתחתיה + ריטסט מלמטה' : 'פריצה + 5 נרות שבועיים מעליה + ריטסט מלמעלה') + '.';
    } else if (p.stage === 'holding') {
      msg = '⏳ אל תיכנס עדיין — ' + (p.closes >= p.needed - 1 ? 'נר ' + p.needed + ' מתוך ' + p.needed + ' מתהווה ' : 'נר ' + Math.min(p.closes, p.needed) + ' מתוך ' + p.needed + ' ') + (bd ? 'מתחת ל-' : 'מעל ') + lvl + '. ממתינים להשלמת 5 הנרות ולריטסט.';
    } else if (p.stage === 'await_retest') {
      msg = '⏳ 5 הנרות הושלמו — ממתינים לריטסט ' + (bd ? 'מלמטה' : 'מלמעלה') + ' ל-' + lvl + '. אל תיכנס לפני הריטסט.';
    } else if (s.scanStatus !== 'entry') {
      cls = 'near';
      msg = p.kind === 'pullback'
        ? '⚡ המחיר בתמיכה ' + lvl + ' — היכון לכניסה ' + fmt(p.entry, s.curr) + ' בנר היפוך ומחזור מעל הממוצע.'
        : '⚡ השבירה ו-5 הנרות הושלמו — המחיר מתקרב לרמת הכניסה ' + fmt(p.entry, s.curr) + '. היכון לריטסט.';
    } else {
      return '';   // ready to enter: the entry card itself says so, no extra banner
    }
    return '<div class="plan-banner ' + cls + '">' + msg + '</div>';
  }
  // Aggressive option: a much tighter stop just beyond the last weekly candle. Always shown with a warning — it is an
  // option for experienced traders, not the recommended entry.
  function aggrBlock(s) {
    var a = s.aggr;
    if (!a || s.planOnly || a.stop == null) return '';
    var c = s.curr, riskPct = Math.abs(s.entry - a.stop) / s.entry * 100;
    return '<div class="aggr-note"><b>⚡ אופציה אגרסיבית</b> · סטופ ' + fmt(a.stop, c) + ' (' + riskPct.toFixed(1) + '%) · יעד ' + fmt(a.target, c) + ' · יחס 1:' + a.rr + '</div>';
  }
  // Same option for a forming-setup (plan) card: the aggressive-entry ruler with a shorter stop under the last weekly low.
  function planAggrBlock(s) {
    var a = s.planOnly && s.plan && s.plan.aggr;
    if (!a || a.stop == null || s.entry == null) return '';
    var c = s.curr, riskPct = Math.abs(s.entry - a.stop) / s.entry * 100;
    return '<div class="aggr-note"><b>⚡ אופציה אגרסיבית יותר — סטופ קצר</b> · כניסה ' + fmt(s.entry, c) + ' · סטופ ' + fmt(a.stop, c) + ' (' + riskPct.toFixed(1) + '%) · יעד ' + fmt(a.target, c) + ' · יחס 1:' + a.rr + '</div>';
  }
  // The levels stay on every card; the wording behind them (why wait / why enter) is shown only to the admin, behind the envelope icon.
  function planBlock(s) { return aggrBlock(s) + (s.plan ? planAggrBlock(s) : ''); }
  function explainBlock(s) {
    if (!isAdmin() || !_expl[s.key]) return '';
    var notes = [];
    if (s.aggr && !s.planOnly && s.aggr.note) notes.push(esc(s.aggr.note));
    if (s.planOnly && s.plan && s.plan.aggr && s.plan.aggr.note) notes.push(esc(s.plan.aggr.note));
    var inner = (s.plan ? planBanner(s) : '') + (s.plan ? planFib(s) : '') + notes.map(function (n) { return '<div class="plan-fib">' + n + '</div>'; }).join('');
    if (!inner) inner = '<div class="plan-fib">אין הסבר נוסף לאיתות הזה.</div>';
    return '<div class="sig-explain"><div class="sig-explain-h">✉ הסבר האיתות <i>(מנהל בלבד)</i></div>' + inner + '</div>';
  }
  var _expl = {};
  function envBtn(s) {
    if (!isAdmin()) return '';
    return '<button type="button" class="sig-env' + (_expl[s.key] ? ' on' : '') + '" title="הסבר האיתות (מנהל)" aria-label="הסבר האיתות" data-k="' + esc(s.key) +
      '" onclick="event.stopPropagation();NTSignals.toggleExplain(this.getAttribute(\'data-k\'))">✉</button>';
  }
  function toggleExplain(key) {
    _expl[key] = !_expl[key];
    if (_expl[key]) _expanded[key] = true;
    render();
  }
  // Fibonacci confluence = an extra confirmation that the support is real.
  function planFib(s) {
    var f = s.plan && s.plan.fib;
    if (!f) return '';
    return '<div class="plan-fib">📐 מתלכד עם פיבונאצי <b>' + f.ratio + '</b> (' + fmt(f.price, s.curr) + ') של הגל העולה ' + fmt(f.legLow, s.curr) + ' ← ' + fmt(f.legHigh, s.curr) + ' — אינדיקציה נוספת לתמיכה</div>';
  }

  // ---------- rendering ----------
  var STATUS_HINT = {
    now: 'כל תנאי הכניסה התמלאו והמחיר בטווח הכניסה — אפשר להיכנס עכשיו',
    waiting: 'המחיר עדיין רחוק מרמת הכניסה',
    armed: 'המחיר במרחק של עד 1.5% מרמת הכניסה — הכין התראה',
    active: 'הסורק פרסם כניסה והמחיר עדיין בין הסטופ ליעד. זה איתות בלבד — עסקה שלך נפתחת רק כשלוחצים "הוסף לתיק"',
    hit: 'המחיר הגיע ליעד — שקול לממש רווח',
    stopped: 'המחיר פגע בסטופ — צא מהעסקה',
    plan: 'הסטאפ עוד בהתהוות — אל תיכנס לפני שכל השלבים מתקיימים'
  };
  function marketOf(sym) {
    sym = sym || '';
    if (/\.TA$/i.test(sym)) return 'tase';
    if (/=F$|-USD$/i.test(sym)) return 'cmd';
    return 'us';
  }
  var MARKET_TXT = { tase: 'ת״א', us: 'ארה״ב', cmd: 'סחורות/קריפטו' };

  function ageTxt(ts) {
    if (!ts) return '';
    var m = Math.floor((Date.now() - ts) / 60000);
    if (m < 1) return 'ממש עכשיו';
    if (m < 60) return 'לפני ' + m + ' דק׳';
    var h = Math.floor(m / 60);
    if (h < 24) return 'לפני ' + h + ' שע׳';
    var d = Math.floor(h / 24);
    return 'לפני ' + d + (d === 1 ? ' יום' : ' ימים');
  }
  function isNewSig(s) { return s.ts && (Date.now() - s.ts) < 24 * 3600 * 1000; }
  function rrNum(s) { var n = parseFloat(String(s.rr || '').split(':')[1]); return isNaN(n) ? 0 : n; }

  // Geometry of a trade on a "progress" ruler: ALWAYS stop (loss) on the left → target (profit) on the right,
  // for longs AND shorts, so left=bad / right=good reads the same everywhere.
  function tradeGeom(s) {
    var vals = [s.stop, s.entry, s.tp];
    for (var i = 0; i < vals.length; i++) { if (vals[i] == null || isNaN(vals[i])) return null; }
    var long = s.dir === 'long';
    var tot = long ? (s.tp - s.stop) : (s.stop - s.tp);
    if (!(tot > 0)) return null;
    var live = livePrice(s.sym);
    var g = {
      long: long, live: live, p: null, out: null,
      r: Math.max(2, Math.min(98, (long ? (s.entry - s.stop) : (s.stop - s.entry)) / tot * 100)),
      risk: Math.abs(s.entry - s.stop) / s.entry * 100,
      rew: Math.abs(s.tp - s.entry) / s.entry * 100
    };
    if (live != null) {
      var raw = (long ? (live - s.stop) : (s.stop - live)) / tot * 100;
      g.p = Math.max(0, Math.min(100, raw));
      g.out = raw < 0 ? 'stop' : (raw > 100 ? 'tp' : null);
    }
    return g;
  }

  // Full, labelled trade ruler (cards + expanded rows): stop · entry · target with prices, the live price pin,
  // risk/reward in %, and a one-line legend. Left = loss side, right = profit side (longs and shorts alike).
  function ruler(s) {
    var g = tradeGeom(s);
    if (!g) return '';
    var c = s.curr, r = g.r.toFixed(1);
    var pin = '';
    if (g.live != null) {
      var pc = g.p < 14 ? ' l' : (g.p > 86 ? ' r' : '');
      pin = '<div class="rl-pin' + pc + '" style="left:' + g.p.toFixed(1) + '%"><span class="rl-pin-lbl">עכשיו</span><b>' + fmt(g.live, c) + '</b></div>';
    }
    var dirTxt = g.long ? 'לונג — רווח כשהמחיר עולה מ-' + fmt(s.entry, c) + ' ל-' + fmt(s.tp, c)
                        : 'שורט — רווח כשהמחיר יורד מ-' + fmt(s.entry, c) + ' ל-' + fmt(s.tp, c);
    var warn = g.out === 'stop' ? '<div class="rl-warn">המחיר מעבר לסטופ</div>' : (g.out === 'tp' ? '<div class="rl-warn ok">המחיר מעבר ליעד</div>' : '');
    return '<div class="rl' + (s.planOnly ? ' plan' : '') + '" dir="ltr">' +
      '<div class="rl-pinrow">' + pin + '</div>' +
      '<div class="rl-track">' +
        '<div class="rl-risk" style="width:' + r + '%"></div>' +
        '<div class="rl-rew" style="width:' + (100 - g.r).toFixed(1) + '%"></div>' +
        '<div class="rl-entry" style="left:' + r + '%"></div>' +
        (g.live != null ? '<div class="rl-dot" style="left:' + g.p.toFixed(1) + '%"></div>' : '') +
      '</div>' +
      '<div class="rl-ticks">' +
        '<div class="rl-t stop"><span>סטופ</span><b>' + fmt(s.stop, c) + '</b></div>' +
        '<div class="rl-t entry"><span>' + (s.planOnly ? 'כניסה מתוכננת' : 'כניסה') + '</span><b>' + fmt(s.entry, c) + '</b></div>' +
        '<div class="rl-t tp"><span>יעד</span><b>' + fmt(s.tp, c) + '</b></div>' +
      '</div>' +
      '<div class="rl-sum"><span class="neg">הפסד אפשרי −' + g.risk.toFixed(1) + '%</span><span class="rr">יחס 1:' + (g.rew / g.risk).toFixed(1) + '</span><span class="pos">רווח אפשרי +' + g.rew.toFixed(1) + '%</span></div>' +
      warn +
      '<div class="rl-legend" dir="rtl"><div class="rl-dir">' + dirTxt + '</div>' +
        '<ul class="rl-keys">' +
          '<li><i class="k w"></i>כניסה</li>' +
          '<li><i class="k o"></i>המחיר עכשיו</li>' +
          '<li><i class="k r"></i>אזור סיכון</li>' +
          '<li><i class="k g"></i>אזור רווח</li>' +
        '</ul></div>' +
    '</div>';
  }

  // Big red/green banner on a signal whose stop was hit (EXIT) or target reached.
  function exitBanner(s) {
    var k = signalStatus(s).key;
    if (k !== 'stopped' && k !== 'hit') return '';
    var px = s.exit ? s.exit.price : livePrice(s.sym);
    var when = (s.exit && s.exit.ts) ? ' (' + ageTxt(s.exit.ts) + ')' : '';
    var pxTxt = px != null ? ' · מחיר ' + fmt(px, s.curr) : '';
    if (k === 'stopped') {
      return '<div class="exit-banner stop">🛑 <b>הסטופ נשבר — צא מהעסקה עכשיו.</b> הסטופ ' + fmt(s.stop, s.curr) + pxTxt + when + '</div>';
    }
    return '<div class="exit-banner hit">🎯 <b>הגעת ליעד ' + fmt(s.tp, s.curr) + '</b> — שקול לממש רווח' + pxTxt + when + '</div>';
  }

  function adminDelBtn(s) {
    if (!isAdmin()) return '';
    return '<button class="sig-del" title="מחק איתות (מנהל)" onclick="event.stopPropagation();NTSignals.deleteSignal(\'' + s.sym + '\',\'' + s.dir + '\')">🗑</button>';
  }

  // Trend chip: red ▼ for a downtrend (same look as the short tag), green ▲ for an uptrend, grey ↔ for sideways.
  function trendChip(s) {
    if (!s.trendType) return '';
    var k = s.trendType === 'ירידה' ? 'down' : (s.trendType === 'עלייה' ? 'up' : 'flat');
    return '<span class="sig-setup trend ' + k + '">' + (k === 'down' ? '▼ ' : (k === 'up' ? '▲ ' : '↔ ')) + 'מגמת ' + esc(s.trendType) + '</span>';
  }

  // Shared detail block (ruler, plan, trend, earnings, actions) for row expansion.
  function sigDetail(s) {
    var earn = earningsInfo(s.sym, s.earnDate);
    var out = exitBanner(s) + ruler(s) + planBlock(s) + explainBlock(s);
    var chips = trendChip(s);
    if (earn && earn.days >= 0 && canUse('earnings')) chips += ' <span class="sig-setup earn' + (earn.days <= 14 ? ' soon' : '') + '">📅 דוחות בעוד ' + earn.days + ' ימים (' + esc(earn.date) + (s.earnEst ? ' · משוער' : '') + ')</span>';
    if (chips) out += '<div class="sr-chips">' + chips + '</div>';
    // the countdown is already in the chip above — only the "exit before the report" warning is added here
    if (earn && earn.exitToday && canUse('earnings')) {
      out += '<div class="sig-earn warn">📅 דוח בעוד ' + earn.days + ' ימים — מומלץ לצאת יום לפני!</div>';
    }
    out += '<div class="sig-card-foot">' +
      (s.planOnly ? '' : addBtn(s.sym, true)) +
      alertBlock(s) +
    '</div>';
    return out;
  }

  // Compact one-line row (default view). Click to expand details.
  function signalRow(s) {
    var stt = signalStatus(s);
    var st = stt.key;
    var fav = isFav(s.sym);
    var open = !!_expanded[s.key];
    var ready = (st === 'armed' || st === 'active' || st === 'now');
    var isLong = s.dir === 'long';
    return '<div class="sig-row ' + s.dir + (ready ? ' ready' : '') + (st === 'now' ? ' now' : '') + (st === 'hit' ? ' done' : '') + (st === 'stopped' ? ' exit' : '') + (open ? ' open' : '') + (inPort(s.sym) ? ' in-port' : '') + '">' +
      '<div class="sr-main" data-k="' + esc(s.key) + '" onclick="NTSignals.toggleRow(this.getAttribute(\'data-k\'))">' +
        '<div class="sr-top">' +
        '<button class="sig-fav sr-fav ' + (fav ? 'on' : '') + '" title="מעקב" onclick="event.stopPropagation();NTSignals.toggleFav(\'' + s.sym + '\')">' + (fav ? '★' : '☆') + '</button>' +
        '<div class="sr-sym" dir="auto"><b>' + esc(dispSym(s.sym)) + '</b>' + mktTag(s.sym) + portTag(s.sym) +
          (isNewSig(s) ? '<span class="sr-new">חדש</span>' : '') +
          '<small>' + esc(s.name) + '</small></div>' +
        '<span class="sr-dir ' + s.dir + '">' + (isLong ? '▲ לונג' : '▼ שורט') + '</span>' +
        '</div>' +
        '<span class="sig-status ' + st + '" title="' + STATUS_HINT[st] + '">' + STATUS_TXT[st] + (s.planOnly && s.plan ? ' · ' + esc(planStageText(s.plan)) : '') + '</span>' +
        '<div class="sr-age">' + ageTxt(s.ts) + '</div>' +
        '<div class="sr-act">' + envBtn(s) + adminDelBtn(s) + '<span class="sr-chev">' + (open ? '▴' : '▾') + '</span></div>' +
      '</div>' +
      (open ? '<div class="sr-detail">' + sigDetail(s) + '</div>' : '') +
    '</div>';
  }

  function signalCard(s) {
    var stt = signalStatus(s);
    var st = stt.key;
    var dirTxt = s.dir === 'long' ? '🟢 לונג' : '🔴 שורט';
    var fav = isFav(s.sym);
    var earn = earningsInfo(s.sym, s.earnDate);

    // earnings warning (exit 1 day before) — premium feature; the countdown itself is already in the header chip
    var earnTxt = '';
    if (earn && earn.exitToday && canUse('earnings')) {
      earnTxt = '<div class="sig-earn warn">📅 דוח בעוד ' + earn.days + ' ימים — מומלץ לצאת יום לפני!</div>';
    }

    return '<div class="sig-card ' + s.dir + ((st === 'armed' || st === 'active' || st === 'now') ? ' ready' : '') + (st === 'now' ? ' now' : '') + (st === 'stopped' ? ' exit' : '') + (inPort(s.sym) ? ' in-port' : '') + '">' +
      '<div class="sig-head">' +
        '<div><div class="sig-sym">' + esc(dispSym(s.sym)) + mktTag(s.sym) + portTag(s.sym) +
          (isNewSig(s) ? ' <span class="sr-new">חדש</span>' : '') +
          (s.trendType ? ' ' + trendChip(s) : '') +
          (earn && earn.days >= 0 && canUse('earnings') ? ' <span class="sig-setup earn' + (earn.days <= 14 ? ' soon' : '') + '">📅 דוחות בעוד ' + earn.days + ' ימים</span>' : '') + '</div>' +
        '<div class="sig-name">' + esc(s.name) + ' · ' + ageTxt(s.ts) + '</div></div>' +
        '<div class="sig-head-right">' +
          envBtn(s) +
          adminDelBtn(s) +
          '<button class="sig-fav ' + (fav ? 'on' : '') + '" title="קבל התראה על מניה זו" onclick="NTSignals.toggleFav(\'' + s.sym + '\')">' + (fav ? '★' : '☆') + '</button>' +
          '<span class="sig-dir ' + s.dir + '">' + dirTxt + '</span>' +
        '</div>' +
      '</div>' +
      exitBanner(s) +
      ruler(s) +
      planBlock(s) +
      explainBlock(s) +
      earnTxt +
      '<div class="sig-meta">' +
        '<span class="sig-status ' + st + '">' + STATUS_TXT[st] + '</span>' +
      '</div>' +
      '<div class="sig-card-foot">' +
        (s.planOnly ? '' : addBtn(s.sym, false)) +
        alertBlock(s) +
      '</div>' +
    '</div>';
  }

  // ---------- "my trades" dashboard: winners / losers / success rate + two donut charts ----------
  // A position is counted ONCE however many times it was sold: every sale of the same position (same stock + direction,
  // same opening) is a partial close of one trade, and the win/lose verdict is the position's total realized P&L.
  // Selling out and buying again opens a new position (new openTs) that counts again.
  function posOutcome(closedList) {
    var by = {}, o = { n: 0, win: 0, lose: 0 };
    closedList.forEach(function (t) {
      var k = t.sym + '|' + t.dir + '|' + (t.openTs || t.id);
      by[k] = (by[k] || 0) + tClosedPnl(t);
    });
    Object.keys(by).forEach(function (k) { o.n++; if (by[k] >= 0) o.win++; else o.lose++; });
    return o;
  }
  // Winners / losers count REALIZED (closed) positions only, so closing a trade moves these numbers immediately.
  function tradeStats() {
    var trades = loadTrades(), s = { win: 0, lose: 0, openUs: 0, openIl: 0, open: 0 }, closed = [];
    trades.forEach(function (t) {
      if (t.status === 'open') {
        s.open++;
        if (tGroup(t) === 'il') s.openIl++; else s.openUs++;
        return;
      }
      closed.push(t);
    });
    var po = posOutcome(closed);
    s.win = po.win; s.lose = po.lose;
    s.rate = (s.win + s.lose) ? Math.round(s.win / (s.win + s.lose) * 100) : null;
    return s;
  }
  function donut(title, parts, centerTxt) {
    var total = parts.reduce(function (a, p) { return a + p.n; }, 0), acc = 0, stops = [];
    parts.forEach(function (p) {
      if (!p.n) return;
      var from = acc / total * 100; acc += p.n; var to = acc / total * 100;
      stops.push(p.c + ' ' + from.toFixed(2) + '% ' + to.toFixed(2) + '%');
    });
    var ring = total ? 'conic-gradient(' + stops.join(',') + ')' : 'rgba(255,255,255,.08)';
    return '<div class="td-card"><div class="td-title">' + title + '</div>' +
      '<div class="td-ring" style="background:' + ring + '"><div class="td-hole"><b>' + (total ? centerTxt : '--') + '</b></div></div>' +
      '<div class="td-legend">' + parts.map(function (p) {
        return '<div><i style="background:' + p.c + '"></i>' + p.t + '<b>' + p.n + '</b></div>';
      }).join('') + '</div></div>';
  }
  function tradeSideLeft() {
    var s = tradeStats();
    return donut('עסקאות בתהליך לפי שוק', [
      { t: 'ארצות הברית', n: s.openUs, c: '#3d7fff' },
      { t: 'ישראל', n: s.openIl, c: '#f5a623' }
    ], s.open) +
    donut('עסקאות סגורות: מרוויחות מול מפסידות', [
      { t: 'מרוויחות', n: s.win, c: '#26a69a' },
      { t: 'מפסידות', n: s.lose, c: '#ef5350' }
    ], s.win + s.lose);
  }
  function tradeSideRight() {
    var s = tradeStats();
    return '<div class="ts-box win"><div class="ts-l">עסקאות מרוויחות</div><div class="ts-v">' + s.win + '</div></div>' +
      '<div class="ts-box lose"><div class="ts-l">עסקאות מפסידות</div><div class="ts-v">' + s.lose + '</div></div>' +
      '<div class="ts-box rate"><div class="ts-l">אחוזי הצלחה</div><div class="ts-v">' + (s.rate == null ? '--' : s.rate + '%') + '</div></div>';
  }


  // De-duped (symbol+direction, newest wins) normalized signals. A signal whose position is already open in
  // the user's portfolio is NOT listed here any more — it lives only in "העסקאות שלי". _portHidden counts them
  // so the plan-upsell arithmetic (server total vs. shown) stays right.
  // A signal is worth showing only while it can still be ACTED on: not about to report earnings (7 days),
  // not already stopped / at target, not a stale entry, and price not already far from the entry zone.
  var REL_EARN_DAYS = 7, REL_MAX_AGE_DAYS = 21, REL_ACTIVE_PCT = 3, REL_WAIT_PCT = 4;
  function isRelevantSig(s) {
    var earn = earningsInfo(s.sym, s.earnDate);
    if (earn && earn.days >= 0 && earn.days <= REL_EARN_DAYS) return false;
    var st = signalStatus(s), k = st.key;
    if (k === 'stopped' || k === 'hit') return false;
    if (s.planOnly) return true;
    if (s.ts && Date.now() - s.ts > REL_MAX_AGE_DAYS * 86400000) return false;
    if (k === 'now' || k === 'armed') return true;
    if (st.dist == null) return true;
    return Math.abs(st.dist) <= (k === 'active' ? REL_ACTIVE_PCT : REL_WAIT_PCT);
  }

  var _portHidden = 0;
  function dedupedSignals() {
    var sigs = loadSignals();
    try { checkAlertTriggers(sigs, !!loadServerCache()); } catch (e) {}
    _portSet = portfolioSet();
    var seen = {}, uniq = [];
    _portHidden = 0;
    sigs.sort(function (a, b) { return b.ts - a.ts; });
    sigs.forEach(function (s) {
      var k = s.sym + '_' + s.dir;
      if (seen[k]) return; seen[k] = true;
      if (_portSet[s.sym + '|' + s.dir]) { _portHidden++; return; }
      if (!isRelevantSig(s)) { _portHidden++; return; }
      uniq.push(s);
    });
    return uniq;
  }

  function isReadySig(s) { var k = signalStatus(s).key; return k === 'armed' || k === 'active' || k === 'now'; }

  // Chips + (grouped) list + upsell. Re-rendered on its own when filtering/typing.
  function renderSigDyn() {
    _portSet = portfolioSet();
    var uniq = dedupedSignals();
    var tf = (textFilter || '').trim().toLowerCase();
    var base = uniq.filter(function (s) {
      if (marketFilter !== 'all' && marketOf(s.sym) !== marketFilter) return false;
      if (tf && (s.sym || '').toLowerCase().indexOf(tf) === -1 && (s.name || '').toLowerCase().indexOf(tf) === -1) return false;
      return true;
    });
    var cnt = { all: base.length, long: 0, short: 0, ready: 0, fav: 0 };
    base.forEach(function (s) {
      if (s.dir === 'long') cnt.long++; else cnt.short++;
      if (isReadySig(s)) cnt.ready++;
      if (isFav(s.sym)) cnt.fav++;
    });
    function chip(k, label) {
      return '<button class="sf-chip ' + k + (filterKey === k ? ' active' : '') + '" onclick="NTSignals.setFilter(\'' + k + '\')">' +
        label + ' <b>' + cnt[k] + '</b></button>';
    }
    var filterBar = '<div class="sf-chips">' +
      chip('all', 'הכל') + chip('long', '▲ לונג') + chip('short', '▼ שורט') + chip('ready', '⚡ קרובות לכניסה') + chip('fav', '★ מועדפים') +
    '</div>';

    var list = base.filter(function (s) {
      if (filterKey === 'long') return s.dir === 'long';
      if (filterKey === 'short') return s.dir === 'short';
      if (filterKey === 'ready') return isReadySig(s);
      if (filterKey === 'fav') return isFav(s.sym);
      return true;
    });
    if (sortBy === 'entry') {
      list.sort(function (a, b) {
        var da = signalStatus(a).dist, db = signalStatus(b).dist;
        da = da == null ? 1e9 : Math.abs(da); db = db == null ? 1e9 : Math.abs(db);
        return da - db || b.ts - a.ts;
      });
    } else if (sortBy === 'rr') {
      list.sort(function (a, b) { return rrNum(b) - rrNum(a) || b.ts - a.ts; });
    } else {
      list.sort(function (a, b) { return b.ts - a.ts; });
    }

    if (!list.length) {
      var emptyMsg;
      if (!uniq.length) {
        emptyMsg = 'אין איתותים פעילים כרגע.<br>הסורק רץ ברקע ומעדכן אוטומטית — איתותים חדשים יופיעו כאן.';
      } else if (filterKey === 'fav') {
        emptyMsg = 'אין איתותים במניות המועדפות שלך כרגע.<br>סמן מניות בכוכב כדי לקבל עליהן התראות.';
      } else {
        emptyMsg = 'אין איתותים שמתאימים לסינון.<br><button class="sf-filter-btn" onclick="NTSignals.resetFilters()">נקה סינון</button>';
      }
      return filterBar + '<div class="sf-empty">' + emptyMsg + '</div>';
    }

    // Free-tier cap + upsell. When the SERVER feed is active, enforcement already
    // happened server-side (delayed + capped), so we tease using the real total it
    // reported. Otherwise (local fallback) we cap client-side.
    var upsell = '';
    if (_serverInfo) {
      if (!_serverInfo.isPremium && _serverInfo.total > uniq.length + _portHidden && filterKey !== 'fav') {
        var hiddenS = _serverInfo.total - uniq.length - _portHidden;
        var goldTier = _serverInfo.tier === 'gold';
        upsell = '<div class="sf-upsell">' +
          '<div class="sf-upsell-txt">' +
            '<div class="sf-upsell-title">🔒 יש עוד ' + hiddenS + ' איתותים</div>' +
            '<div class="sf-upsell-sub">' + (goldTier
              ? 'במסלול גולד מוצגים עד ' + (uniq.length + _portHidden) + ' איתותים בזמן אמת. שדרג לפרימיום לקבל את הכל ללא הגבלה.'
              : 'במסלול הבסיסי האיתותים מוצגים בעיכוב ובכמות מוגבלת. שדרג כדי לקבל את הכל בזמן אמת.') + '</div>' +
          '</div>' +
          '<button class="sf-upsell-btn" onclick="NTSignals.openUpgrade()">⭐ שדרג</button>' +
        '</div>';
      }
    } else {
      var cap = sigCap();
      if (cap !== Infinity && list.length > cap) {
        var hidden = list.length - cap;
        list = list.slice(0, cap);
        upsell = '<div class="sf-upsell">' +
          '<div class="sf-upsell-txt">' +
            '<div class="sf-upsell-title">🔒 יש עוד ' + hidden + ' איתותים חדשים</div>' +
            '<div class="sf-upsell-sub">במסלול שלך (' + tierLabel() + ') מוצגים ' + cap + ' איתותים. שדרג כדי לראות את כולם בזמן אמת.</div>' +
          '</div>' +
          '<button class="sf-upsell-btn" onclick="NTSignals.openUpgrade()">⭐ שדרג</button>' +
        '</div>';
      }
    }

    // Group: ready to enter → waiting → finished (hit / stopped)
    function renderGroups(items) {
      var gExit = [], gNow = [], gReady = [], gWait = [], gPlan = [], gDone = [];
      items.forEach(function (s) {
        var k = signalStatus(s).key;
        if (k === 'stopped') gExit.push(s);
        else if (k === 'now') gNow.push(s);
        else if (k === 'armed' || k === 'active') gReady.push(s);
        else if (k === 'hit') gDone.push(s);
        else if (k === 'plan') gPlan.push(s);
        else gWait.push(s);
      });
      var groups = [
        { t: '🛑 הסטופ נשבר — צא מהעסקה', cls: 'exit', items: gExit },
        { t: '🔥 כניסה עכשיו', cls: 'now', items: gNow },
        { t: '⚡ קרובות לכניסה / אות כניסה פעיל', cls: 'ready', items: gReady },
        { t: '👀 ממתינות לכניסה', cls: 'wait', items: gWait },
        { t: '⏳ בהתהוות — לא להיכנס עדיין', cls: 'plan', items: gPlan },
        { t: '✓ הגיעו ליעד', cls: 'done', items: gDone }
      ].filter(function (g) { return g.items.length; });
      var showHeads = groups.length > 1 || (groups.length === 1 && (groups[0].cls === 'now' || groups[0].cls === 'exit'));
      return groups.map(function (g) {
        var inner = viewMode === 'cards'
          ? '<div class="sf-grid">' + g.items.map(signalCard).join('') + '</div>'
          : '<div class="sig-rows">' + g.items.map(signalRow).join('') + '</div>';
        return (showHeads ? '<div class="sig-group ' + g.cls + '"><span>' + g.t + '</span><b>' + g.items.length + '</b></div>' : '') + inner;
      }).join('');
    }

    // Split by market: Tel Aviv first, then US (everything else goes with US)
    var mTase = [], mUs = [];
    list.forEach(function (s) { (marketOf(s.sym) === 'tase' ? mTase : mUs).push(s); });
    var sections = [
      { t: '🇮🇱 מניות תל אביב', cls: 'tase', items: mTase },
      { t: '🇺🇸 מניות ארה״ב', cls: 'us', items: mUs }
    ].filter(function (m) { return m.items.length; });
    var body = sections.map(function (m) {
      var nPort = m.items.filter(function (s) { return inPort(s.sym); }).length;
      return '<div class="sig-market ' + m.cls + '" id="sigm-' + m.cls + '"><span>' + m.t + '</span><b>' + m.items.length + '</b>' +
        (nPort ? '<em>' + nPort + ' כבר בתיק</em>' : '') + '</div>' + renderGroups(m.items);
    }).join('');
    return filterBar + body + upsell;
  }

  function renderSignals() {
    _portSet = portfolioSet();
    var uniq = dedupedSignals();   // also refreshes _serverInfo

    // (status strip removed; keep only the admin clear-all button)
    var live = (isAdmin() && uniq.length)
      ? '<div class="sf-live-bar"><button class="sf-clearall" onclick="NTSignals.clearAllSignals()">🗑 מחק הכל (מנהל)</button></div>'
      : '';

    // toolbar: search, sort, market, view toggle
    var mk = {}, mkN = 0;
    uniq.forEach(function (s) { var m = marketOf(s.sym); if (!mk[m]) { mk[m] = 1; mkN++; } });
    var marketSel = '';
    if (mkN > 1) {
      marketSel = '<select class="sf-sel" onchange="NTSignals.setMarket(this.value)">' +
        '<option value="all"' + (marketFilter === 'all' ? ' selected' : '') + '>כל השווקים</option>' +
        Object.keys(mk).map(function (m) { return '<option value="' + m + '"' + (marketFilter === m ? ' selected' : '') + '>' + MARKET_TXT[m] + '</option>'; }).join('') +
      '</select>';
    }
    var toolbar = '<div class="sf-toolbar">' +
      '<input id="sigTextFilter" class="sf-search" type="search" placeholder="🔍 חפש מניה…" value="' + esc(textFilter) + '" oninput="NTSignals.onFilterText(this.value)" autocomplete="off">' +
      '<select class="sf-sel" onchange="NTSignals.setSort(this.value)">' +
        '<option value="newest"' + (sortBy === 'newest' ? ' selected' : '') + '>מיון: החדשים ביותר</option>' +
        '<option value="entry"' + (sortBy === 'entry' ? ' selected' : '') + '>מיון: הקרובים לכניסה</option>' +
        '<option value="rr"' + (sortBy === 'rr' ? ' selected' : '') + '>מיון: יחס סיכוי/סיכון</option>' +
      '</select>' +
      marketSel +
      '<div class="sf-viewtog">' +
        '<button class="' + (viewMode === 'list' ? 'active' : '') + '" title="רשימה" onclick="NTSignals.setView(\'list\')">☰</button>' +
        '<button class="' + (viewMode === 'cards' ? 'active' : '') + '" title="כרטיסים" onclick="NTSignals.setView(\'cards\')">▦</button>' +
      '</div>' + pushBell() +
    '</div>';

    var riskBanner = '<button class="rk-banner" onclick="NTSignals.switchTab(\'risk\')">' +
      '<span class="rk-banner-ic">🛡️</span>' +
      '<span class="rk-banner-txt"><b>לפני שנכנסים לעסקה - נהל סיכונים</b><small>כלל ה-1%, סטופ לוס ויחס סיכוי/סיכון · לחץ לקריאה</small></span>' +
      '<span class="rk-banner-go">←</span></button>';
    return trialStripHtml() + earnBannerHtml() + riskBanner + usLine() + live + toolbar + '<div id="sigDyn">' + renderSigDyn() + '</div>';
  }

  // TASE stocks are quoted in agorot by Yahoo: show/compute everything in shekels (÷100).
  function tDiv(t) { return (/\.TA$/i.test(t.sym) && t.curr === '₪') ? 100 : 1; }
  function tGroup(t) { return /\.TA$/i.test(t.sym) ? 'il' : 'us'; }
  function tClosedPnl(t) { return t.pnl == null ? 0 : (t.pnlV2 ? t.pnl : t.pnl / tDiv(t)); }
  // Signed money, e.g. -$5.96 / +₪562.50 (forced LTR so the sign stays attached to the amount).
  function fmtM(n, cur, plus) {
    if (n == null || isNaN(n)) return '--';
    return '<span dir="ltr">' + (n < 0 ? '-' : (plus ? '+' : '')) + (cur || '') + Math.abs(n).toFixed(2) + '</span>';
  }
  function fmtP(n, t) { return n == null ? '--' : fmt(n / tDiv(t), t.curr); }

  function tradePnl(t, live) {
    if (live == null) return { abs: null, pct: null };
    var sign = t.dir === 'long' ? 1 : -1;
    var shares = t.shares || 1;
    var abs = (live - t.entry) * sign * shares / tDiv(t);
    var p = ((live - t.entry) / t.entry) * 100 * sign;
    return { abs: abs, pct: p };
  }

  var _trChartOpen = {};
  function toggleTradeChart(id) { _trChartOpen[id] = !_trChartOpen[id]; render(); }

  function tradeRow(t, isOpen) {
    var live = isOpen ? livePrice(t.sym) : t.closePrice;
    var pnl = isOpen ? tradePnl(t, live) : { abs: t.pnl == null ? null : tClosedPnl(t), pct: t.pnlPct };
    var cls = (pnl.abs == null) ? '' : (pnl.abs >= 0 ? 'pos' : 'neg');
    var dirTxt = t.dir === 'long' ? 'לונג' : 'שורט';
    var pnlTxt = (pnl.abs == null) ? '--' : (fmtM(pnl.abs, t.curr, true) + ' (' + pct(pnl.pct) + ')');
    var exitSt = null;
    if (isOpen && live != null) {
      var hitStop = t.dir === 'long' ? live <= t.stop : live >= t.stop;
      var hitTp = t.dir === 'long' ? live >= t.tp : live <= t.tp;
      exitSt = hitStop ? 'stop' : (hitTp ? 'tp' : null);
    }
    return '<div class="trade-row' + (exitSt === 'stop' ? ' exit' : '') + '">' +
      '<div><span class="tr-sym">' + esc(dispSym(t.sym)) + '</span>' +
        '<br><span class="tr-dir ' + t.dir + '">' + dirTxt + '</span>' +
        '<div class="tr-sub">' + (t.shares || 1) + ' מניות · שווי ' + fmtM((t.shares || 1) * t.entry / tDiv(t), t.curr) + '</div></div>' +
      '<div><div class="tr-cell-label">כניסה</div>' + fmtP(t.entry, t) + '</div>' +
      '<div><div class="tr-cell-label">' + (isOpen ? 'מחיר נוכחי' : 'מחיר סגירה') + '</div>' + fmtP(live, t) + '</div>' +
      '<div><div class="tr-cell-label">סטופ / יעד</div>' + fmtP(t.stop, t) + ' / ' + fmtP(t.tp, t) + '</div>' +
      '<div><div class="tr-cell-label">רווח/הפסד</div><span class="tr-pnl ' + cls + '">' + pnlTxt + '</span></div>' +
      '<div class="tr-actions">' + (isOpen
          ? '<button class="tr-close-btn" onclick="NTSignals.closeTrade(\'' + t.id + '\')">סגור עסקה</button>' +
            '<button class="tr-edit-btn" onclick="NTSignals.openEditModal(\'' + t.id + '\')">✏️ ערוך כמות</button>' +
            '<button class="tr-chart-btn' + (_trChartOpen[t.id] ? ' on' : '') + '" onclick="NTSignals.toggleTradeChart(\'' + t.id + '\')">📊 גרף עסקה</button>'
          : '<span class="tr-cell-label">' + (t.closeDate || '') + '</span>') +
      '</div>' +
      (isOpen && _trChartOpen[t.id] ? '<div class="tr-chart">' + (ruler(t) || '<div class="tr-cell-label">אין מספיק נתונים להצגת הגרף</div>') + '</div>' : '') +
      (exitSt === 'stop' ? '<div class="tr-exit stop">🛑 <b>הסטופ נשבר — צא מהעסקה עכשיו.</b> סטופ ' + fmtP(t.stop, t) + ' · מחיר ' + fmtP(live, t) + '</div>' : '') +
      (exitSt === 'tp' ? '<div class="tr-exit hit">🎯 <b>הגעת ליעד ' + fmtP(t.tp, t) + '</b> — שקול לממש רווח.</div>' : '') +
    '</div>';
  }

  var T_GROUPS = [
    { k: 'us', cur: '$', title: 'מניות ארה״ב ($ דולר)' },
    { k: 'il', cur: '₪', title: 'מניות ישראל (₪ שקל)' }
  ];
  function statBox(label, val, cls) {
    return '<div class="sf-stat"><div class="sf-stat-label">' + label + '</div><div class="sf-stat-val ' + (cls || '') + '">' + val + '</div></div>';
  }

  // ---------- stock filter (combo box) shared by "my trades" and "history" ----------
  // Empty selection = all stocks. In "my trades" it narrows the open trades (and each market's summary boxes), in
  // "history" the closed ones; the portfolio overview (donuts and win/lose boxes) always covers every trade.
  var _tfT = { sel: {}, open: false }, _tfH = { sel: {}, open: false };
  // paper / shadow keep their own filter, so picking stocks in one mode does not touch the others
  var _tfA = { paper: { sel: {}, open: false }, shadow: { sel: {}, open: false } };
  function autoMode() { return (activeTab === 'trades' && isAdmin() && amSel() !== 'manual') ? amSel() : null; }
  function tfState() { var m = autoMode(); return m ? _tfA[m] : (activeTab === 'history' ? _tfH : _tfT); }
  function tfSymbols() {
    var am = autoMode();
    if (am) {
      var d = _auto.data && _auto.data.modes && _auto.data.modes[am], seenA = {}, outA = [];
      if (!d) return [];
      d.open.concat(d.closed).forEach(function (t) { if (!seenA[t.sym]) { seenA[t.sym] = true; outA.push(t); } });
      outA.sort(function (a, b) { return dispSym(a.sym) < dispSym(b.sym) ? -1 : 1; });
      return outA;
    }
    var seen = {}, out = [], want = activeTab === 'history' ? 'closed' : 'open';
    loadTrades().forEach(function (t) {
      if (t.status !== want || seen[t.sym]) return;
      seen[t.sym] = true; out.push(t);
    });
    out.sort(function (a, b) { return dispSym(a.sym) < dispSym(b.sym) ? -1 : 1; });
    return out;
  }
  // selected symbols that still have a trade in this view; null = no filter (nothing selected, or everything selected)
  function tfActiveSet() {
    var syms = tfSymbols(), set = {}, n = 0, st = tfState();
    syms.forEach(function (t) { if (st.sel[t.sym]) { set[t.sym] = true; n++; } });
    return (n === 0 || n === syms.length) ? null : set;
  }
  function tfRerender() { if (activeTab === 'trades' || activeTab === 'history') render(); }
  function tfToggleOpen() { var st = tfState(); st.open = !st.open; tfRerender(); }
  function tfToggle(sym) { var st = tfState(); if (st.sel[sym]) delete st.sel[sym]; else st.sel[sym] = true; tfRerender(); }
  function tfAll() { var st = tfState(); tfSymbols().forEach(function (t) { st.sel[t.sym] = true; }); tfRerender(); }
  function tfClear() { tfState().sel = {}; tfRerender(); }
  document.addEventListener('click', function (e) {
    var st = tfState();
    if (!st.open || !e.target || !e.target.closest) return;
    if (!e.target.closest('.tsf-wrap')) { st.open = false; tfRerender(); }
  });
  document.addEventListener('keydown', function (e) { var st = tfState(); if (e.key === 'Escape' && st.open) { st.open = false; tfRerender(); } });

  function tfBar() {
    var syms = tfSymbols(), st = tfState();
    if (syms.length < 2) return '';
    var set = tfActiveSet(), picked = set ? syms.filter(function (t) { return set[t.sym]; }) : [];
    var label = !set ? 'כל המניות (' + syms.length + ')'
      : (picked.length === 1 ? esc(dispSym(picked[0].sym)) : picked.length + ' מניות נבחרו');
    var html = '<div class="tsf-wrap">' +
      '<button type="button" class="tsf-btn' + (set ? ' on' : '') + '" aria-haspopup="listbox" aria-expanded="' + st.open + '" onclick="NTSignals.tfToggleOpen()">' +
        '<span class="tsf-ic">🔎</span><span class="tsf-lbl">סנן מניות: ' + label + '</span><span class="tsf-caret">' + (st.open ? '▴' : '▾') + '</span></button>';
    if (st.open) {
      html += '<div class="tsf-panel" role="listbox" aria-multiselectable="true">' +
        '<div class="tsf-acts"><button type="button" onclick="NTSignals.tfAll()">בחר הכל</button><button type="button" onclick="NTSignals.tfClear()">נקה סינון</button></div>' +
        '<div class="tsf-list">' + syms.map(function (t) {
          var on = !!st.sel[t.sym];
          return '<label class="tsf-item' + (on ? ' on' : '') + '"><input type="checkbox"' + (on ? ' checked' : '') + ' data-s="' + esc(t.sym) + '" onchange="NTSignals.tfToggle(this.getAttribute(\'data-s\'))">' +
            '<span class="tsf-sym">' + esc(dispSym(t.sym)) + '</span><span class="tr-dir ' + t.dir + '">' + (t.dir === 'long' ? '▲ לונג' : '▼ שורט') + '</span></label>';
        }).join('') + '</div></div>';
    }
    return html + '</div>';
  }

  // ---------- admin only: three trading modes (manual · paper · shadow) ----------
  // Paper and shadow are simulated 100,000$ portfolios run by the server (never real orders). The tiles of all three modes
  // are always visible; the selected one fills the panel below (manual = the regular "my trades" view, unchanged).
  var AM_KEY = 'nt_am_sel';
  var AM_NAMES = { manual: 'ידני', paper: 'Paper', shadow: 'Shadow' };
  var AM_DESC = {
    paper: 'כל איתות כניסה מאושר של הסורק נפתח אוטומטית ונסגר בסטופ או ביעד שלו. הפסד קבוע של 1,000$ לעסקה.',
    shadow: 'יד חופשית: המערכת מחליטה לבד לפי RSI, MACD, ADX, חוזק יחסי מול S&P 500, בדיקה היסטורית על המניה והתוצאות של עצמה. כניסה רק בציון גבוה ויחס סיכוי-סיכון של 1:2 לפחות.'
  };
  var _auto = { data: null, ts: 0, busy: false, err: '', more: {} };
  function amSel() {
    var v = 'manual';
    try { v = localStorage.getItem(AM_KEY) || 'manual'; } catch (e) {}
    return AM_NAMES[v] ? v : 'manual';
  }
  function amSelect(m) {
    if (!AM_NAMES[m]) return;
    try { localStorage.setItem(AM_KEY, m); } catch (e) {}
    render();
    if (m !== 'manual') autoLoad(true);
  }
  function autoLoad(force) {
    if (!isAdmin() || !authToken() || _auto.busy) return;
    if (!force && Date.now() - _auto.ts < 20000) return;
    _auto.busy = true; _auto.tried = Date.now();
    pushApi('/api/auto/state').then(function (r) {
      if (r.data && r.data.ok) { _auto.data = r.data; _auto.market = !!r.data.marketOpen; _auto.err = ''; _auto.ts = Date.now(); }
      else _auto.err = (r.data && r.data.error) || 'לא ניתן לטעון את נתוני המסחר האוטומטי';
    }).catch(function () { _auto.err = 'אין חיבור לשרת'; }).then(function () {
      _auto.busy = false;
      if (activeTab === 'trades') { try { render(); } catch (e) {} }
    });
  }
  function autoPoll() { if (isAdmin() && activeTab === 'trades' && !document.hidden) autoLoad(false); }
  function autoFreeze(mode) {
    var cur = _auto.data && _auto.data.modes[mode] && _auto.data.modes[mode].summary.frozen;
    pushApi('/api/auto/freeze', 'POST', { mode: mode, frozen: !cur }).then(function (r) {
      pushToast(r.data && r.data.ok ? (r.data.frozen ? '⏸️ ' + AM_NAMES[mode] + ' הוקפא — לא ייפתחו עסקאות חדשות' : '▶️ ' + AM_NAMES[mode] + ' חזר לפעול') : ((r.data && r.data.error) || 'הפעולה נכשלה'));
      autoLoad(true);
    }).catch(function () { pushToast('הפעולה נכשלה'); });
  }
  function autoReset(mode) {
    if (!window.confirm('לאפס את מצב ' + AM_NAMES[mode] + '? כל העסקאות וההיסטוריה שלו יימחקו והתיק יחזור ל-100,000$.')) return;
    pushApi('/api/auto/reset', 'POST', { mode: mode, confirm: true }).then(function (r) {
      pushToast(r.data && r.data.ok ? 'המצב אופס' : ((r.data && r.data.error) || 'האיפוס נכשל'));
      autoLoad(true);
    }).catch(function () { pushToast('האיפוס נכשל'); });
  }
  function autoSummaryTest() {
    pushApi('/api/auto/summary-test', 'POST').then(function (r) {
      pushToast(r.data && r.data.ok ? (r.data.sent ? '🔔 סיכום נשלח לטלפון' : 'אין מכשיר רשום להתראות (לחץ על הפעמון באיתותים)') : 'השליחה נכשלה');
    }).catch(function () { pushToast('השליחה נכשלה'); });
  }
  function autoMore(mode) { _auto.more[mode] = (_auto.more[mode] || 40) + 60; render(); }

  function aMoney(n, plus) {
    if (n == null || isNaN(n)) return '--';
    var s = Math.abs(Math.round(n)).toLocaleString('en-US');
    return (n < 0 ? '−' : (plus ? '+' : '')) + '$' + s;
  }
  function aCls(n) { return n == null || n === 0 ? '' : (n > 0 ? 'pos' : 'neg'); }
  function aDur(ms) {
    if (ms == null || ms < 0) return '--';
    var m = Math.round(ms / 60000);
    if (m < 60) return m + ' דק׳';
    var h = Math.round(m / 60);
    if (h < 48) return h + ' שע׳';
    return Math.round(h / 24) + ' ימים';
  }
  function aDate(ts) {
    if (!ts) return '--';
    try { return new Date(ts).toLocaleString('he-IL', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }); } catch (e) { return '--'; }
  }
  function aNum(n, d) { return n == null || isNaN(n) ? '--' : Number(n).toFixed(d == null ? 2 : d); }

  // Profit summary of the MANUAL trades: realized (closed positions) + floating (open ones at the live price), and today's
  // realized result. Dollars and shekels are never added together: US trades are $, Israeli trades are ₪.
  function manualSummary() {
    var g = { us: { total: 0, today: 0, any: false }, il: { total: 0, today: 0, any: false } };
    var todayStr = new Date().toDateString(), todayHe = new Date().toLocaleDateString('he-IL'), open = 0;
    loadTrades().forEach(function (t) {
      var b = g[tGroup(t) === 'il' ? 'il' : 'us'];
      b.any = true;
      if (t.status === 'open') {
        open++;
        var lp = tradePnl(t, livePrice(t.sym));
        if (lp.abs != null) b.total += lp.abs;
        return;
      }
      var p = tClosedPnl(t);
      b.total += p;
      if (t.closeTs ? new Date(t.closeTs).toDateString() === todayStr : t.closeDate === todayHe) b.today += p;
    });
    var st = tradeStats();
    return { us: g.us, il: g.il, open: open, rate: st.rate };
  }
  function amTile(mode) {
    var sel = amSel() === mode, cls = 'am-tile' + (sel ? ' on' : '') + ' m-' + mode;
    var inner;
    if (mode === 'manual') {
      var ms = manualSummary();
      inner = '<div class="am-name">ידני</div>' +
        '<div class="am-big ' + aCls(ms.us.total) + '">' + aMoney(ms.us.total, true) + '</div>' +
        '<div class="am-sub">היום <b class="' + aCls(ms.us.today) + '">' + aMoney(ms.us.today, true) + '</b></div>' +
        (ms.il.any ? '<div class="am-sub2">₪ סה״כ <b class="' + aCls(ms.il.total) + '">' + aMoney(ms.il.total, true).replace('$', '₪') + '</b> · היום <b class="' + aCls(ms.il.today) + '">' + aMoney(ms.il.today, true).replace('$', '₪') + '</b></div>' : '') +
        '<div class="am-sub2">' + ms.open + ' פתוחות · ' + (ms.rate != null ? ms.rate + '% הצלחה' : 'אין סגורות') + '</div>';
    } else {
      var d = _auto.data && _auto.data.modes && _auto.data.modes[mode], s = d && d.summary;
      if (!s) inner = '<div class="am-name">' + AM_NAMES[mode] + '</div><div class="am-big">--</div><div class="am-sub">' + (_auto.err ? 'שגיאת טעינה' : 'טוען…') + '</div>';
      else {
        var tot = s.equity - s.startEquity;
        inner = '<div class="am-name">' + AM_NAMES[mode] + (s.frozen ? ' <span class="am-frz">⏸</span>' : '') + '</div>' +
          '<div class="am-big ' + aCls(tot) + '">' + aMoney(tot, true) + '</div>' +
          '<div class="am-sub">היום <b class="' + aCls(s.todayPnl) + '">' + aMoney(s.todayPnl, true) + '</b></div>' +
          '<div class="am-sub2">' + s.openCount + ' פתוחות · ' + (s.winRate != null ? s.winRate + '% הצלחה' : 'אין סגורות') + '</div>';
      }
    }
    return '<button type="button" class="' + cls + '" onclick="NTSignals.amSelect(\'' + mode + '\')">' + inner + '</button>';
  }
  function amTiles() {
    return '<div class="am-tiles" role="tablist" aria-label="מצבי מסחר">' + amTile('manual') + amTile('paper') + amTile('shadow') + '</div>';
  }

  function aStat(label, val, cls) { return '<div class="am-st"><span>' + label + '</span><b class="' + (cls || '') + '">' + val + '</b></div>'; }
  // One simulated position, drawn exactly like a card of the manual "my trades" list (same grid, same size, same colours),
  // without the manual action buttons, plus a details line: opened (time + price), duration, ratio, method.
  function aTradeRow(mode, t) {
    var open = t.status === 'open', long = t.dir === 'long';
    var px = open ? t.lastPrice : t.closePrice;
    var abs = open ? (long ? px - t.entry : t.entry - px) * t.shares : t.pnl;
    var pc = px != null ? (long ? px - t.entry : t.entry - px) / t.entry * 100 : null;
    var cls = abs == null ? '' : (abs >= 0 ? 'pos' : 'neg');
    var dur = (open ? Date.now() : t.closeTs) - t.openTs;
    var exitTxt = open ? '' : (t.exitType === 'target' ? '🎯 הגיעה ליעד' : '🛑 נעצרה בסטופ');
    var why = (t.why && t.why.length) ? '<ul class="am-why">' + t.why.map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('') + '</ul>' : '';
    return '<div class="trade-row am' + (open ? '' : ' closed') + '">' +
      '<div><span class="tr-sym">' + esc(dispSym(t.sym)) + '</span>' +
        '<br><span class="tr-dir ' + t.dir + '">' + (long ? 'לונג' : 'שורט') + '</span>' +
        '<div class="tr-sub">' + t.shares.toLocaleString('en-US') + ' מניות · שווי ' + fmtM(t.shares * t.entry, '$') + '</div></div>' +
      '<div><div class="tr-cell-label">כניסה</div>' + fmt(t.entry, '$') + '</div>' +
      '<div><div class="tr-cell-label">' + (open ? 'מחיר נוכחי' : 'מחיר סגירה') + '</div>' + fmt(px, '$') + '</div>' +
      '<div><div class="tr-cell-label">סטופ / יעד</div>' + fmt(t.stop, '$') + ' / ' + fmt(t.target, '$') + '</div>' +
      '<div><div class="tr-cell-label">רווח/הפסד' + (exitTxt ? ' · ' + exitTxt : '') + '</div><span class="tr-pnl ' + cls + '">' + (abs == null ? '--' : fmtM(abs, '$', true) + (pc == null ? '' : ' (' + pct(pc) + ')')) + '</span></div>' +
      '<div class="am-xtra">' +
        '<div><span class="tr-cell-label">נפתחה</span><b>' + aDate(t.openTs) + '</b><em>במחיר ' + fmt(t.entry, '$') + '</em></div>' +
        (open ? '' : '<div><span class="tr-cell-label">נסגרה</span><b>' + aDate(t.closeTs) + '</b><em>במחיר ' + fmt(t.closePrice, '$') + '</em></div>') +
        '<div><span class="tr-cell-label">משך העסקה</span><b>' + aDur(dur) + '</b></div>' +
        '<div><span class="tr-cell-label">יחס</span><b>1:' + aNum(t.rr, 1) + '</b><em>סיכון ' + aMoney(t.risk) + '</em></div>' +
        '<div><span class="tr-cell-label">שיטה</span><b>' + esc(t.setupHe || t.setup || '--') + '</b>' + (t.score != null ? '<em>ציון ' + t.score + '/100</em>' : '') + '</div>' +
        why +
      '</div>' +
    '</div>';
  }
  function autoPanel(mode) {
    var d = _auto.data && _auto.data.modes && _auto.data.modes[mode];
    if (!d) return '<div class="sf-empty">' + (_auto.err ? esc(_auto.err) : 'טוען נתונים…') + '</div>';
    var s = d.summary, frozen = s.frozen;
    var html = '<div class="am-panel m-' + mode + '">' +
      '<div class="am-mkt ' + (_auto.market ? 'open' : 'closed') + '">' + (_auto.market
        ? '🟢 שוק ארה״ב פתוח — עסקאות נפתחות ומנוהלות כעת'
        : '🔴 שוק ארה״ב סגור — לא נפתחות עסקאות חדשות והמחירים הם סגירה אחרונה. המסחר נפתח בימים א׳–ה׳ ב-16:30 שעון ישראל') + '</div>' +
      '<div class="am-ph"><div><h3>' + AM_NAMES[mode] + (frozen ? ' <span class="am-frz">⏸ מוקפא</span>' : '') + '</h3><p>' + esc(AM_DESC[mode]) + '</p></div>' +
        '<div class="am-acts">' +
          '<button type="button" class="am-btn' + (frozen ? ' on' : '') + '" onclick="NTSignals.autoFreeze(\'' + mode + '\')">' + (frozen ? '▶️ המשך' : '⏸️ הקפא') + '</button>' +
          '<button type="button" class="am-btn" onclick="NTSignals.autoSummaryTest()" title="שלח עכשיו את הסיכום היומי לטלפון">🔔 סיכום לטלפון</button>' +
          '<button type="button" class="am-btn danger" onclick="NTSignals.autoReset(\'' + mode + '\')">איפוס</button>' +
        '</div></div>' +
      '<div class="am-stats">' +
        aStat('שווי תיק', aMoney(s.equity), '') +
        aStat('רווח כולל', aMoney(s.equity - s.startEquity, true), aCls(s.equity - s.startEquity)) +
        aStat('היום', aMoney(s.todayPnl, true), aCls(s.todayPnl)) +
        aStat('עסקאות מרוויחות', String(s.wins), s.wins ? 'pos' : '') +
        aStat('עסקאות מפסידות', String(s.losses), s.losses ? 'neg' : '') +
        aStat('אחוזי הצלחה', s.winRate != null ? s.winRate + '%' : '--', '') +
        aStat('משך ממוצע', s.avgDurationDays != null ? s.avgDurationDays + ' ימים' : '--', '') +
      '</div>';
    // the stock filter (same combo box as "my trades"): narrows the open positions and the history; the figures above stay global
    var fset = tfActiveSet();
    var openL = fset ? d.open.filter(function (t) { return fset[t.sym]; }) : d.open;
    var closedL = fset ? d.closed.filter(function (t) { return fset[t.sym]; }) : d.closed;
    html += tfBar();
    html += '<div class="am-sec">פוזיציות פתוחות (' + openL.length + ')</div>';
    html += openL.length ? '<div class="am-list">' + openL.map(function (t) { return aTradeRow(mode, t); }).join('') + '</div>' : '<div class="sf-empty">אין פוזיציות פתוחות.</div>';
    var lim = _auto.more[mode] || 40, closed = closedL.slice(0, lim);
    html += '<div class="am-sec">היסטוריה (' + (fset ? closedL.length : s.closedCount) + ')</div>';
    html += closed.length ? '<div class="am-list">' + closed.map(function (t) { return aTradeRow(mode, t); }).join('') + '</div>' : '<div class="sf-empty">עדיין לא נסגרו עסקאות.</div>';
    if (closedL.length > lim) html += '<button type="button" class="am-btn more" onclick="NTSignals.autoMore(\'' + mode + '\')">הצג עוד</button>';
    if (d.bySetup && d.bySetup.length) {
      html += '<div class="am-sec">תוצאות לפי שיטה</div><div class="am-setups">' + d.bySetup.slice().sort(function (a, b) { return b.pnl - a.pnl; }).map(function (x) {
        return '<div class="am-su"><b>' + esc(x.setupHe || x.setup) + '</b><span>' + x.n + ' עסקאות · ' + Math.round(x.wins / x.n * 100) + '% הצלחה</span><em class="' + aCls(x.pnl) + '">' + aMoney(x.pnl, true) + '</em></div>';
      }).join('') + '</div>';
    }
    html += '<div class="am-note">סימולציה בלבד — אין ביצוע אמיתי: אין עמלות או החלקה, סטופ ויעד מתמלאים במחיר הרמה עצמה. מניות ארה״ב בלבד. סיכון קבוע של ' + aMoney(s.riskPerTrade) + ' לעסקה (1% מתיק של ' + aMoney(s.startEquity) + '). מצב מוקפא לא פותח עסקאות חדשות אך ממשיך לנהל את הפתוחות.</div>';
    return html + '</div>';
  }

  function renderTrades() {
    var admin = isAdmin(), sel = admin ? amSel() : 'manual';
    var head = admin ? amTiles() : '';
    if (admin && !_auto.data && Date.now() - (_auto.tried || 0) > 15000) autoLoad(true);
    if (admin && sel !== 'manual') return usLine() + head + autoPanel(sel);
    var list = renderTradesList();
    if (!loadTrades().length) return usLine() + head + list;
    return usLine() + head + '<div class="td-wrap"><div class="td-left">' + tradeSideLeft() + '</div>' +
      '<div class="td-main">' + tfBar() + list + '</div>' +
      '<div class="td-right">' + tradeSideRight() + '</div></div>';
  }

  function renderTradesList() {
    var trades = loadTrades(), fset = tfActiveSet();
    if (fset) trades = trades.filter(function (t) { return fset[t.sym]; });
    var open = trades.filter(function (t) { return t.status === 'open'; });
    var html = '<div class="sf-trades">';
    if (!open.length) html += '<div class="sf-empty">אין עסקאות פתוחות. הוסף עסקה מלוח האיתותים.</div>';
    T_GROUPS.forEach(function (g) {
      var gOpen = open.filter(function (t) { return tGroup(t) === g.k; });
      var gClosed = trades.filter(function (t) { return t.status === 'closed' && tGroup(t) === g.k; });
      if (!gOpen.length && !gClosed.length) return;
      var openPnl = 0, haveLive = false;
      gOpen.forEach(function (t) { var p = tradePnl(t, livePrice(t.sym)); if (p.abs != null) { openPnl += p.abs; haveLive = true; } });
      var realized = gClosed.reduce(function (s, t) { return s + tClosedPnl(t); }, 0);
      var po = posOutcome(gClosed), wins = po.win;
      var winRate = po.n ? Math.round(wins / po.n * 100) + '%' : '--';
      html += '<div class="sf-sec-title">' + g.title + '</div>';
      html += '<div class="sf-stats">' +
        statBox('עסקאות פתוחות', gOpen.length) +
        statBox('רווח/הפסד פתוח', haveLive ? fmtM(openPnl, g.cur, true) : '--', haveLive ? (openPnl >= 0 ? 'pos' : 'neg') : '') +
        statBox('רווח/הפסד ממומש', fmtM(realized, g.cur, true), realized >= 0 ? 'pos' : 'neg') +
        statBox('אחוז הצלחה', winRate) +
      '</div>';
      if (gOpen.length) {
        html += '<div class="sf-rows-head"><div>מניה</div><div>כניסה</div><div>מחיר נוכחי</div><div>סטופ / יעד</div><div>רווח/הפסד</div><div></div></div>';
        html += gOpen.map(function (t) { return tradeRow(t, true); }).join('');
      }
    });
    if (open.length && _tradePxTs) html += '<div class="tr-cell-label" style="text-align:center;margin-top:.6rem">🟢 מחירים בזמן אמת · עודכן ' + new Date(_tradePxTs).toLocaleTimeString('he-IL') + '</div>';
    html += '</div>';
    return html;
  }

  function renderHistory() {
    var trades = loadTrades();
    var closedAll = trades.filter(function (t) { return t.status === 'closed'; });
    if (!closedAll.length) {
      return '<div class="sf-empty">אין היסטוריית עסקאות עדיין.<br>עסקאות שתסגור יתועדו כאן למעקב.</div>';
    }
    var hset = tfActiveSet();
    var closed = closedAll.filter(function (t) { return !hset || hset[t.sym]; })
                          .sort(function (a, b) { return (b.closeTs || 0) - (a.closeTs || 0); });
    var html = (hset || tfSymbols().length > 1 ? '<div class="sf-hist-filter">' + tfBar() + '</div>' : '') + '<div class="sf-trades">';
    T_GROUPS.forEach(function (g) {
      var gc = closed.filter(function (t) { return tGroup(t) === g.k; });
      if (!gc.length) return;
      var realized = gc.reduce(function (s, t) { return s + tClosedPnl(t); }, 0);
      var po = posOutcome(gc);
      html += '<div class="sf-sec-title">' + g.title + '</div>';
      html += '<div class="sf-stats">' +
        statBox('סה״כ עסקאות', po.n) +
        statBox('מנצחות', po.win, 'pos') +
        statBox('מפסידות', po.lose, 'neg') +
        statBox('רווח/הפסד כולל', fmtM(realized, g.cur, true), realized >= 0 ? 'pos' : 'neg') +
      '</div>';
      html += '<div class="sf-rows-head"><div>מניה</div><div>כניסה</div><div>מחיר סגירה</div><div>סטופ / יעד</div><div>רווח/הפסד</div><div>תאריך</div></div>';
      html += gc.map(function (t) { return tradeRow(t, false); }).join('');
    });
    html += '</div>';
    return html;
  }

  // Alerts log (bell): chronological list of every signal the scanner fired.
  function renderAlertsLog() {
    // Full alerts log is a premium feature.
    if (!canUse('alertsLog')) {
      return '<div class="sf-locked">' +
        '<div class="sf-locked-ic">🔔</div>' +
        '<div class="sf-locked-title">יומן התראות מלא</div>' +
        '<div class="sf-locked-sub">עקוב אחרי כל איתות שהסורק שלח, בתיעוד כרונולוגי מלא.<br>הפיצ׳ר זמין במסלול פרימיום.</div>' +
        '<button class="sf-locked-btn" onclick="NTSignals.openUpgrade()">⭐ שדרג לפרימיום</button>' +
      '</div>';
    }
    var raw;
    // Prefer the authoritative server feed (premium users), else the local log.
    var sc = loadServerCache();
    if (sc && Array.isArray(sc.data) && sc.data.length) { raw = sc.data; }
    else { try { raw = JSON.parse(localStorage.getItem(ALERTS_KEY) || '[]'); } catch (e) { raw = []; } }
    if (!raw.length) {
      return '<div class="sf-empty">יומן ההתראות ריק.<br>כאן יופיע תיעוד כרונולוגי של כל איתות שהסורק שלח.</div>';
    }
    var rows = raw.slice(0, 80).map(function (a) {
      var isShort = a.direction === 'short' || a.direction === 'bearish' || a.condition === 'sell_signal';
      var icon = isShort ? '🔴' : '🟢';
      var sym = dispSym(a.sym);
      var when = (a.date || '') + (a.time ? ' · ' + a.time : '');
      var line = a.msg || (icon + ' ' + sym);
      return '<div class="sf-log-row">' +
        '<div class="sf-log-icon">' + icon + '</div>' +
        '<div class="sf-log-body">' +
          '<div class="sf-log-sym">' + sym + '</div>' +
          '<div class="sf-log-msg">' + line + '</div>' +
          '<div class="sf-log-when">' + when + '</div>' +
        '</div>' +
      '</div>';
    }).join('');
    return '<div class="sf-log">' + rows + '</div>';
  }

  // ---------- legal disclaimer + risk-management education ----------
  var DISC_ITEMS = [
    'המידע והאיתותים שיפורסמו כאן אינם מהווים ייעוץ השקעות, המלצה לקנייה או מכירה של ניירות ערך, או תחליף לייעוץ מקצועי מורשה.',
    'השירות אינו מורשה על ידי רשות ניירות ערך הישראלית כיועץ השקעות.',
    'כל החלטת השקעה היא באחריות המשתמש בלבד ואין לראות בו תחליף לבדיקה עצמאית או לייעוץ מקצועי.',
    'אני לא יועץ מוסמך וכל הנאמר משקף את דעתנו האישית בלבד.',
    'הביצועים שהוצגו בעבר אינם מבטיחים תוצאות דומות בעתיד.',
    'שוק ההון הינו שוק תנודתי ומסוכן - לא מתאים לכל אחד.',
    'הציבור מתבקש לבצע בדיקה מעמיקה והתייעצות עם גורמים מוסמכים לפני קבלת החלטת קנייה.'
  ];
  function disclaimerHtml() {
    return '<div class="rk-disc"><div class="rk-disc-h">⚖️ דיסקליימר - הסתייגות משפטית*</div><ul>' +
      DISC_ITEMS.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('') + '</ul></div>';
  }
  // Persistent one-line bar under every tab; click to expand the full text.
  function renderDiscBar() {
    var el = document.getElementById('sfDisc');
    if (!el || el.getAttribute('data-ready')) return;
    el.setAttribute('data-ready', '1');
    el.innerHTML = '<button class="sf-disc-btn" onclick="NTSignals.toggleDisc()">⚠️ אין באיתותים ייעוץ השקעות · הסתייגות משפטית מלאה <span id="sfDiscArrow">▲</span></button>' +
      '<div class="sf-disc-full" id="sfDiscFull">' + disclaimerHtml() + '</div>';
  }
  function toggleDisc() {
    var f = document.getElementById('sfDiscFull');
    var a = document.getElementById('sfDiscArrow');
    if (!f) return;
    var open = !f.classList.contains('open');
    f.classList.toggle('open', open);
    if (a) a.textContent = open ? '▼' : '▲';
  }

  function riskCalc() {
    var out = document.getElementById('rkOut');
    if (!out) return;
    var g = function (id) { var e = document.getElementById(id); return e ? parseFloat(e.value) : NaN; };
    var port = g('rkPort'), pc = g('rkPct'), entry = g('rkEntry'), stop = g('rkStop');
    if (!(port > 0) || !(pc > 0) || !(entry > 0) || !(stop > 0) || entry === stop) {
      out.innerHTML = '<div class="rk-out-empty">מלא את כל השדות (מחיר כניסה וסטופ חייבים להיות שונים) כדי לחשב.</div>';
      return;
    }
    var riskAmt = port * pc / 100;
    var perShare = Math.abs(entry - stop);
    var shares = Math.floor(riskAmt / perShare);
    var posVal = shares * entry;
    var posPct = posVal / port * 100;
    var target = entry + 2 * (entry - stop);
    var nf = function (n, d) { return Number(n).toLocaleString('he-IL', { maximumFractionDigits: d == null ? 0 : d }); };
    var warn = posVal > port ? '<div class="rk-warn">⚠️ שווי הפוזיציה גדול מהתיק - נדרשת מינוף. מומלץ לצמצם או להרחיק סטופ.</div>' : '';
    out.innerHTML =
      '<div class="rk-out-grid">' +
        '<div><span>סיכון מקסימלי לעסקה</span><b>' + nf(riskAmt, 2) + '</b></div>' +
        '<div><span>סיכון למניה</span><b>' + nf(perShare, 2) + '</b></div>' +
        '<div class="big"><span>כמות מניות מקסימלית</span><b>' + nf(shares) + '</b></div>' +
        '<div><span>שווי הפוזיציה</span><b>' + nf(posVal) + ' (' + nf(posPct, 1) + '% מהתיק)</b></div>' +
        '<div><span>יעד ביחס 1:2</span><b>' + nf(target, 2) + '</b></div>' +
        '<div><span>רווח אפשרי ביעד 1:2</span><b class="pos">+' + nf(shares * perShare * 2) + '</b></div>' +
      '</div>' + warn;
  }

  function renderRisk() {
    var sp = portLoad().vals, prePort = sp['₪'] || sp['$'] || 100000;
    var tbl = [['1%', '~22'], ['2%', '~11'], ['5%', '~4'], ['10%', '~2']].map(function (r, i) {
      return '<tr' + (i === 0 ? ' class="best"' : '') + '><td>' + r[0] + '</td><td>' + r[1] + ' הפסדים רצופים</td></tr>';
    }).join('');
    return '<div class="rk" id="riskPanel">' +
      '<div class="rk-hero"><div class="rk-shield">🛡️</div>' +
        '<h2>ניהול סיכונים</h2>' +
        '<p>ניהול סיכונים הוא הבסיס של כל מסחר מוצלח לטווח ארוך. רוב הסוחרים המתחילים מתמקדים בלמצוא "עסקאות מנצחות", אבל הסוחרים המקצועיים יודעים שהשרידות בשוק תלויה קודם כל בשמירה על ההון.</p>' +
        '<div class="rk-quote">המטרה הראשונה של כל סוחר היא <b>לשמור על ההון</b>.<br>המטרה השנייה היא לצמוח אותו.</div>' +
      '</div>' +

      '<div class="rk-card rk-gold"><div class="rk-h"><span class="rk-ic">💡</span>למה ניהול סיכונים חשוב יותר מלמצוא עסקאות טובות?</div>' +
        '<p>גם הסוחר הטוב ביותר מפסיד בחלק מהעסקאות. מי שמנהל סיכון נכון יכול <b>לטעות הרבה ועדיין לרוויח</b>, ומי שלא - מספיקות כמה עסקאות רעות כדי להיעלם מהשוק.</p></div>' +

      '<div class="rk-card rk-rule"><div class="rk-bigpct">1%</div><div>' +
        '<div class="rk-h">כלל ה-1% לעסקה</div>' +
        '<p><b>בכל עסקה בודדת, לא מסכנים יותר מ-1% מסך התיק.</b></p></div></div>' +

      '<div class="rk-card"><div class="rk-h"><span class="rk-ic">🧮</span>דוגמה מספרית</div>' +
        '<ul class="rk-steps">' +
          '<li>תיק של <b>100,000 ש"ח</b></li>' +
          '<li>סיכון מקסימלי לעסקה: <b>1,000 ש"ח</b></li>' +
          '<li>קניתם מניה ב-50 ש"ח, עם סטופ לוס ב-47 ש"ח (סיכון של 3 ש"ח למניה)</li>' +
          '<li>כמות מניות מקסימלית: 1,000 ÷ 3 = <b>333 מניות</b></li>' +
        '</ul></div>' +

      '<div class="rk-card rk-calc"><div class="rk-h"><span class="rk-ic">⚙️</span>מחשבון גודל פוזיציה</div>' +
        '<div class="rk-form">' +
          '<label>גודל התיק<input id="rkPort" type="number" inputmode="decimal" value="' + prePort + '" oninput="NTSignals.riskCalc()"></label>' +
          '<label>סיכון לעסקה (%)<input id="rkPct" type="number" inputmode="decimal" step="0.1" value="1" oninput="NTSignals.riskCalc()"></label>' +
          '<label>מחיר כניסה<input id="rkEntry" type="number" inputmode="decimal" step="any" value="50" oninput="NTSignals.riskCalc()"></label>' +
          '<label>מחיר סטופ לוס<input id="rkStop" type="number" inputmode="decimal" step="any" value="47" oninput="NTSignals.riskCalc()"></label>' +
        '</div><div id="rkOut"></div></div>' +

      '<div class="rk-card"><div class="rk-h"><span class="rk-ic">📉</span>למה דווקא 1%? עמידות בפני רצף הפסדים</div>' +
        '<table class="rk-tbl"><thead><tr><th>% סיכון לעסקה</th><th>הפסדים רצופים עד אובדן 20% מהתיק</th></tr></thead><tbody>' + tbl + '</tbody></table>' +
        '<p>גם סוחר מעולה חווה רצפי הפסדים. עם כלל ה-1%, אפשר לשרוד אותם ולהישאר במשחק.</p></div>' +

      '<div class="rk-title">⚔️ עקרונות ברזל</div>' +
      '<div class="rk-iron">' +
        '<div class="rk-card rk-i"><div class="rk-num">1</div><div class="rk-h">יחס סיכוי/סיכון</div>' +
          '<p>לא כדאי להיכנס לעסקה שבה מסכנים 1,000 ש"ח כדי להרוויח 500. היחס המינימלי המומלץ הוא <b>1:2</b> (מסכנים 1, מצפים לרווח של 2).</p></div>' +
        '<div class="rk-card rk-i"><div class="rk-num">2</div><div class="rk-h">סטופ לוס - חובה, לא אופציה</div>' +
          '<p>הסטופ לוס הוא הכלי שמגדיר את ה-1%. בלי סטופ לוס, אין ניהול סיכונים - יש רק תקווה.</p></div>' +
        '<div class="rk-card rk-i"><div class="rk-num">3</div><div class="rk-h">גודל פוזיציה</div>' +
          '<p>ה-1% לא אומר להשקיע רק 1% מהתיק - אפשר לקנות הרבה מניות, כל עוד <b>ההפסד המקסימלי</b> (מחיר כניסה מינוס סטופ, כפול כמות) הוא 1%.</p></div>' +
      '</div>' +

      '<div class="rk-card rk-win"><div class="rk-h"><span class="rk-ic">🏆</span>הכוח של הניהול הנכון</div>' +
        '<p>ניהול סיכון נכון מאפשר לך <b>לטעות הרבה ועדיין לרוויח</b>. אם שיעור ההצלחה שלך הוא 50% ויחס הסיכוי/סיכון הוא 1:2 - אתה רווחי לאורך זמן, גם אם חצי מהעסקאות שלך מפסידות.</p></div>' +

      disclaimerHtml() +
    '</div>';
  }

  function render() {
    var body = document.getElementById('sfBody');
    if (!body) return;
    renderDiscBar();
    // The risk tab already shows the full disclaimer in its red box - hide the bottom bar there.
    var discEl = document.getElementById('sfDisc');
    if (discEl) discEl.style.display = (activeTab === 'risk') ? 'none' : '';
    var snEl = document.getElementById('ntScrollNav');
    if (snEl) snEl.style.display = (activeTab === 'trades') ? 'flex' : 'none';
    if (activeTab === 'signals') {
      // While typing in the search box, only refresh the list (keeps focus/caret).
      var tfEl = document.getElementById('sigTextFilter');
      var dyn = document.getElementById('sigDyn');
      if (tfEl && dyn && document.activeElement === tfEl) dyn.innerHTML = renderSigDyn();
      else body.innerHTML = renderSignals();
    }
    else if (activeTab === 'trades') body.innerHTML = renderTrades();
    else if (activeTab === 'history') body.innerHTML = renderHistory();
    else if (activeTab === 'alerts') body.innerHTML = renderAlertsLog();
    else if (activeTab === 'risk') {
      // Static content; never rebuild while the user is typing in the calculator.
      if (!document.getElementById('riskPanel')) { body.innerHTML = renderRisk(); riskCalc(); }
    }
    else if (activeTab === 'ai') {
      // Never rebuild the AI panel while the user is typing; only refresh the quota line.
      if (!document.getElementById('aiPanel')) { body.innerHTML = renderAI(); loadAiQuota(); }
      else { loadAiQuota(); updateAiQuotaUI(); }
    }
    renderHeaderChrome();
    updateSigBadge();
  }

  // Keep the header avatar, user menu, and trial banner in sync with the user/plan.
  function renderHeaderChrome() {
    var u = document.getElementById('userNameDisplay');
    var name = (u && u.textContent) ? u.textContent.trim() : 'משתמש';
    var av = document.getElementById('sfAvatar');
    if (av) av.textContent = (name.charAt(0) || '?').toUpperCase();
    var mn = document.getElementById('sfUserMenuName');
    if (mn) mn.textContent = name;

    var premium = false, trialActive = false, days = 0, paid = false, tid = 'free';
    try {
      premium = window.NTPlan ? window.NTPlan.isPremium() : false;
      paid = window.NTPlan ? window.NTPlan.isPaid() : false;
      tid = window.NTPlan ? window.NTPlan.tier() : 'free';
      trialActive = window.NTPlan ? window.NTPlan.isTrialActive() : false;
      days = window.NTPlan ? window.NTPlan.daysLeft() : 0;
    } catch (e) {}

    var mp = document.getElementById('sfUserMenuPlan');
    if (mp) {
      mp.textContent = trialActive ? ('ניסיון פרימיום · נותרו ' + days + ' ימים')
        : (premium ? 'מנוי פרימיום פעיל' : (paid ? 'מנוי גולד פעיל' : 'מסלול בסיסי'));
    }

    // Left banner: trial countdown → premium badge → upgrade CTA.
    var tb = document.getElementById('sfTrialBanner');
    var tt = document.getElementById('sfTrialTxt');
    var ic = tb ? tb.querySelector('.sf-trial-ic') : null;
    if (tb && tt) {
      if (trialActive) {
        tb.classList.remove('premium');
        var ti = trialInfo();
        tt.textContent = ti ? ti.short : ('נותרו ' + days + ' ימי ניסיון');
        tb.classList.toggle('urgent', !!(ti && ti.last));
        if (ic) ic.textContent = '🎁';
      } else if (premium) {
        tb.classList.remove('urgent');
        tb.classList.add('premium');
        tt.textContent = 'פרימיום פעיל';
        if (ic) ic.textContent = '⭐';
      } else if (tid === 'gold') {
        tb.classList.remove('urgent');
        tb.classList.add('premium');
        tt.textContent = 'גולד · שדרג לפרימיום';
        if (ic) ic.textContent = '🥇';
      } else {
        tb.classList.remove('premium', 'urgent');
        tt.textContent = '⭐ שדרג מסלול';
        if (ic) ic.textContent = '';
      }
    }
  }

  // Toggle the account dropdown (logout). Closes on outside click.
  function toggleUserMenu(ev) {
    if (ev) ev.stopPropagation();
    var menu = document.getElementById('sfUserMenu');
    if (!menu) return;
    var willOpen = !menu.classList.contains('open');
    menu.classList.toggle('open', willOpen);
    if (willOpen) {
      setTimeout(function () {
        document.addEventListener('click', function closer(e) {
          var wrap = document.getElementById('sfUserWrap');
          if (wrap && !wrap.contains(e.target)) {
            menu.classList.remove('open');
            document.removeEventListener('click', closer);
          }
        });
      }, 0);
    }
  }

  // ---------- public actions ----------
  function switchTab(tab) {
    activeTab = tab;
    var tabs = document.querySelectorAll('#signalFeed .sf-tab');
    tabs.forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-tab') === tab); });
    var sb = document.getElementById('sfBody');
    if (sb) sb.scrollTop = 0;
    render();
    if (tab === 'trades') { refreshTradePrices(true); autoPoll(); }
    if (tab === 'trades' || tab === 'signals') { usPull(); syncServerSignals(); }
  }

  // ---------- AI stock analysis (tab + popup) ----------
  // The user types a ticker/name; the SERVER runs the scanner's own SMA30 / support-
  // resistance / 5-candle logic on 5y weekly data and returns a full profile, shown in a
  // popup. The daily quota (Basic 3 / Gold 15 / Premium unlimited) is enforced server-side.
  var _aiQuota = null;   // { quota:{tier,used,limit,remaining}, symbols:[today's analysed] }
  var _aiBusy = false;
  var _aiTok = null, _aiQuotaTs = 0;
  var _aiRun = 0, _aiStepTimer = null;
  var AI_MIN_MS = 12500;  // an analysis always takes at least ~12.5s (feels like real work behind the scenes)
  var AI_STEPS = [
    'מתחבר לשרת הנתונים ומאמת את הסימול',
    'מושך 5 שנות נתונים שבועיים',
    'מחשב ממוצע נע SMA30 ושיפוע המגמה',
    'מזהה רמות תמיכה והתנגדות חזקות',
    'בודק פריצות ואישור 5 נרות',
    'בוחן מחזורי מסחר ופרסום דוחות',
    'מחשב ציון הזדמנות ורמות כניסה, סטופ ויעד',
    'מסכם מסקנות וזמן משוער לאיתות'
  ];

  // Trial countdown: exact time left of the free premium window.
  function trialInfo() {
    var P = window.NTPlan;
    if (!P || !P.isTrialActive || !P.isTrialActive() || !P.msLeft) return null;
    var ms = P.msLeft();
    if (!isFinite(ms) || ms <= 0) return null;
    var total = (P.LIMITS && P.LIMITS.TRIAL_DAYS) || 7;
    var days = Math.ceil(ms / 86400000);
    var hours = Math.ceil(ms / 3600000);
    var dayNo = Math.max(1, Math.min(total, total - days + 1));
    var elapsed = Math.max(0, Math.min(1, 1 - ms / (total * 86400000)));
    var last = days <= 1;
    var txt = days >= 2 ? ('נותרו ' + days + ' ימים לתקופת הניסיון')
      : (hours > 1 ? ('היום האחרון לתקופת הניסיון · נותרו ' + hours + ' שעות') : 'פחות משעה לסיום תקופת הניסיון');
    var short = days >= 2 ? ('נותרו ' + days + ' ימים') : (hours > 1 ? ('יום אחרון · ' + hours + ' שעות') : 'פחות משעה');
    return { days: days, hours: hours, dayNo: dayNo, total: total, pct: Math.round(elapsed * 100), last: last, txt: txt, short: short };
  }
  function trialStripHtml() {
    var t = trialInfo();
    if (!t) return '';
    return '<div class="trial-strip' + (t.last ? ' urgent' : '') + '">' +
      '<div class="ts-top"><span class="ts-l">🎁 תקופת ניסיון פרימיום · יום ' + t.dayNo + ' מתוך ' + t.total + '</span><b class="ts-r">' + esc(t.txt) + '</b></div>' +
      '<div class="ts-bar"><i style="width:' + Math.max(4, t.pct) + '%"></i></div>' +
      '<div class="ts-sub">' + (t.last ? 'הניסיון מסתיים בקרוב — שדרג כדי לא לאבד גישה לכל האיתותים והניתוחים. ' : 'כל התכונות פתוחות לך בזמן הניסיון. ') +
        '<button class="ts-up" onclick="NTSignals.openUpgrade()">⭐ שדרג</button></div>' +
    '</div>';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function heDate(iso) {
    var p = String(iso || '').split('-');
    return p.length === 3 ? (parseInt(p[2], 10) + '.' + parseInt(p[1], 10) + '.' + p[0]) : esc(iso || '');
  }

  function aiQuotaText() {
    var q = _aiQuota && _aiQuota.quota;
    if (!q) return '';
    var tn = (window.NTPlan && window.NTPlan.TIER_NAME && window.NTPlan.TIER_NAME[q.tier]) || '';
    if (q.limit == null) return '♾️ ניתוחים ללא הגבלה · מסלול ' + esc(tn);
    return '🎟️ נותרו <b>' + q.remaining + '</b> מתוך ' + q.limit + ' ניתוחים היום · מסלול ' + esc(tn);
  }
  function updateAiQuotaUI() {
    var el = document.getElementById('aiQuota');
    if (el) el.innerHTML = aiQuotaText();
    var q = _aiQuota && _aiQuota.quota;
    var up = document.getElementById('aiUpgradeBtn');
    if (up) up.style.display = (q && q.limit != null) ? '' : 'none';
  }
  function loadAiQuota() {
    var token = authToken();
    if (!token) return;
    // a different user logged in on this device -> drop the previous user's quota view
    if (_aiTok !== token) { _aiTok = token; _aiQuota = null; _aiQuotaTs = 0; updateAiQuotaUI(); }
    if (_histTok !== token) { _histTok = token; histSyncServer(token); }
    if (Date.now() - _aiQuotaTs < 30000) return;
    _aiQuotaTs = Date.now();
    fetch(apiBase() + '/api/analyze/quota', { headers: { 'Authorization': 'Bearer ' + token }, cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d && d.quota) { _aiQuota = d; updateAiQuotaUI(); } })
      .catch(function () {});
  }

  function renderAI() {
    return '<div class="ai-panel" id="aiPanel">' + trialStripHtml() + earnBannerHtml() +
      '<div class="ai-hero">' +
        '<div class="ai-hero-title">🤖 ניתוח AI למניות</div>' +
        '<div class="ai-hero-sub">הקלד סימול או שם מניה וקבל ניתוח מלא לפי שיטת הסורק: מגמה, SMA30, תמיכה והתנגדות, פריצות, דוחות וזמן משוער לאיתות.</div>' +
        '<div class="ai-input-row">' +
          '<div class="ai-input-wrap">' +
            '<input id="aiInput" type="text" inputmode="search" enterkeyhint="search" autocomplete="off" maxlength="40" placeholder="לדוגמה: AAPL, TSLA, טבע, אפל…" ' +
              'oninput="NTSignals.aiSuggest(this.value)" onfocus="NTSignals.aiSuggest(this.value)" onblur="NTSignals.aiSugHideLater()" onkeydown="NTSignals.aiKey(event)" />' +
            '<div class="ai-sug" id="aiSug" onmousedown="event.preventDefault()"></div>' +
          '</div>' +
          '<button class="ai-go" onclick="NTSignals.analyzeFromInput()">🔍 נתח</button>' +
        '</div>' +
        '<div class="ai-quota-row">' +
          '<div class="ai-quota" id="aiQuota">' + aiQuotaText() + '</div>' +
          '<button class="ai-upgrade" id="aiUpgradeBtn" onclick="NTSignals.openUpgrade()" style="display:none">⭐ שדרג</button>' +
        '</div>' +
      '</div>' +
      '<div id="aiRemWrap">' + remListInner() + '</div>' +
      '<div id="aiHistWrap">' + historyInner() + '</div>' +
      '<div class="ai-note">הניתוח מבוסס על נתוני 5 שנים בגרף שבועי. אינו מהווה ייעוץ השקעות.</div>' +
    '</div>';
  }

  function analyzeFromInput() {
    var el = document.getElementById('aiInput');
    aiSugHide();
    analyzeSymbol(el ? el.value : '');
  }

  // ---------- AI search suggestions (autocomplete) ----------
  // [symbol, English name, Hebrew name] — shown even when the full universe isn't cached yet.
  var AI_POP = [
    ['AAPL', 'Apple', 'אפל'], ['MSFT', 'Microsoft', 'מיקרוסופט'], ['NVDA', 'NVIDIA', 'אנבידיה'], ['TSLA', 'Tesla', 'טסלה'],
    ['AMZN', 'Amazon', 'אמזון'], ['GOOGL', 'Alphabet Google', 'גוגל אלפבית'], ['META', 'Meta Facebook', 'מטא פייסבוק'],
    ['NFLX', 'Netflix', 'נטפליקס'], ['AMD', 'Advanced Micro Devices', 'אמד'], ['INTC', 'Intel', 'אינטל'],
    ['AVGO', 'Broadcom', 'ברודקום'], ['ORCL', 'Oracle', 'אורקל'], ['CRM', 'Salesforce', 'סיילספורס'], ['ADBE', 'Adobe', 'אדובי'],
    ['PYPL', 'PayPal', 'פייפאל'], ['UBER', 'Uber', 'אובר'], ['DIS', 'Disney', 'דיסני'], ['NKE', 'Nike', 'נייקי'],
    ['KO', 'Coca-Cola', 'קוקה קולה'], ['PEP', 'PepsiCo', 'פפסי'], ['MCD', "McDonald's", 'מקדונלדס'], ['SBUX', 'Starbucks', 'סטארבקס'],
    ['WMT', 'Walmart', 'וולמארט'], ['COST', 'Costco', 'קוסטקו'], ['JPM', 'JPMorgan', 'ג׳יי פי מורגן'], ['BAC', 'Bank of America', 'בנק אוף אמריקה'],
    ['V', 'Visa', 'ויזה'], ['MA', 'Mastercard', 'מאסטרקארד'], ['BA', 'Boeing', 'בואינג'], ['XOM', 'Exxon Mobil', 'אקסון'],
    ['PFE', 'Pfizer', 'פייזר'], ['JNJ', 'Johnson & Johnson', 'ג׳ונסון'], ['PLTR', 'Palantir', 'פלנטיר'], ['COIN', 'Coinbase', 'קוינבייס'],
    ['SHOP', 'Shopify', 'שופיפיי'], ['SNOW', 'Snowflake', 'סנופלייק'], ['MU', 'Micron', 'מיקרון'], ['QCOM', 'Qualcomm', 'קוואלקום'],
    ['SMCI', 'Super Micro Computer', 'סופר מיקרו'], ['MSTR', 'MicroStrategy', 'מיקרוסטרטגי'],
    ['CHKP', 'Check Point', 'צ׳ק פוינט'], ['MNDY', 'Monday.com', 'מאנדיי'], ['GLBE', 'Global-E', 'גלובל אי'], ['WIX', 'Wix', 'וויקס'],
    ['CYBR', 'CyberArk', 'סייברארק'],
    ['ICL', 'ICL Group (NYSE)', 'כיל'], ['TEVA', 'Teva (NYSE)', 'טבע'], ['NICE', 'NICE (Nasdaq)', 'נייס'], ['ESLT', 'Elbit Systems (Nasdaq)', 'אלביט'],
    ['TEVA.TA', 'Teva', 'טבע'], ['ESLT.TA', 'Elbit Systems', 'אלביט'], ['LUMI.TA', 'Bank Leumi', 'לאומי'], ['POLI.TA', 'Bank Hapoalim', 'פועלים'],
    ['DSCT.TA', 'Discount Bank', 'דיסקונט'], ['BEZQ.TA', 'Bezeq', 'בזק'], ['ICL.TA', 'ICL', 'כיל'], ['NICE.TA', 'NICE', 'נייס']
  ];
  var _sugList = [], _sugIdx = -1, _sugTimer = null;

  function aiSugFind(q) {
    var ql = q.toLowerCase(), qu = q.toUpperCase();
    var out = [], seen = {};
    function add(score, sym, short, name, ex) {
      var k = sym.toUpperCase();
      if (seen[k]) { if (score < seen[k].score) seen[k].score = score; return; }
      var o = { score: score, sym: sym, short: short, name: name, ex: ex };
      seen[k] = o; out.push(o);
    }
    AI_POP.forEach(function (p) {
      var short = p[0].replace('.TA', ''), su = short.toUpperCase(), en = p[1].toLowerCase(), he = p[2];
      var score = -1;
      if (su === qu) score = 0;
      else if (su.indexOf(qu) === 0) score = 1;
      else if (en.indexOf(ql) === 0 || he.indexOf(q) === 0) score = 2;
      else if (en.indexOf(ql) !== -1 || he.indexOf(q) !== -1) score = 3;
      if (score < 0) return;
      var isTA = p[0].slice(-3) === '.TA';
      add(score, p[0], short, isTA ? p[2] : (p[1] + ' · ' + p[2]), isTA ? 'TASE' : 'US');
    });
    if (typeof TASE_UNIVERSE !== 'undefined' && TASE_UNIVERSE && TASE_UNIVERSE.length) {
      for (var i = 0; i < TASE_UNIVERSE.length; i++) {
        var it = TASE_UNIVERSE[i], su2 = String(it.short || '').toUpperCase(), nm = String(it.name || ''), nl = nm.toLowerCase();
        var sc = -1;
        if (su2 === qu) sc = 0;
        else if (su2.indexOf(qu) === 0) sc = 1;
        else if (nl.indexOf(ql) === 0) sc = 2;
        else if (nl.indexOf(ql) !== -1) sc = 3;
        if (sc >= 0) add(sc, it.sym, it.short, nm, 'TASE');
      }
    }
    if (typeof US_SYMBOLS !== 'undefined' && US_SYMBOLS && /^[A-Za-z.\-]+$/.test(q)) {
      for (var j = 0; j < US_SYMBOLS.length; j++) {
        var s = String(US_SYMBOLS[j]);
        if (s.toUpperCase().indexOf(qu) === 0) {
          add(s.toUpperCase() === qu ? 0 : 1.5, s, s, (typeof NAMES !== 'undefined' && NAMES[s]) || '', 'US');
        }
      }
    }
    out.sort(function (a, b) { return a.score - b.score || a.short.length - b.short.length; });
    return out.slice(0, 7);
  }

  function aiSugHide() {
    clearTimeout(_sugTimer);
    var box = document.getElementById('aiSug');
    if (box) { box.classList.remove('open'); box.innerHTML = ''; }
    _sugList = []; _sugIdx = -1;
  }
  function aiSugHideLater() { clearTimeout(_sugTimer); _sugTimer = setTimeout(aiSugHide, 250); }

  function aiSuggest(v) {
    var box = document.getElementById('aiSug');
    if (!box) return;
    clearTimeout(_sugTimer);
    var q = String(v == null ? '' : v).trim();
    if (!q) { aiSugHide(); return; }
    // make sure the cached TASE universe is available for the search (no network needed)
    try { if ((typeof TASE_UNIVERSE === 'undefined' || !TASE_UNIVERSE.length) && typeof buildUniverseFromCache === 'function') buildUniverseFromCache(); } catch (e) {}
    _sugList = aiSugFind(q); _sugIdx = -1;
    var rows = _sugList.map(function (o, i) {
      return '<div class="ai-sug-item" data-i="' + i + '" onclick="NTSignals.aiPick(' + i + ')">' +
        '<span class="ai-sug-sym">' + esc(o.short) + '</span>' +
        '<span class="ai-sug-name">' + esc(o.name) + '</span>' +
        '<span class="ai-sug-ex">' + esc(o.ex) + '</span>' +
      '</div>';
    }).join('');
    if (!_sugList.length) {
      rows = '<div class="ai-sug-item raw" onclick="NTSignals.analyzeFromInput()">🔍 נתח "' + esc(q.toUpperCase()) + '" כפי שהוקלד</div>';
    }
    box.innerHTML = rows;
    box.classList.add('open');
  }

  function aiSugMark() {
    var items = document.querySelectorAll('#aiSug .ai-sug-item');
    items.forEach(function (el, i) { el.classList.toggle('active', i === _sugIdx); });
    if (items[_sugIdx] && items[_sugIdx].scrollIntoView) { try { items[_sugIdx].scrollIntoView({ block: 'nearest' }); } catch (e) {} }
  }

  function aiKey(e) {
    if (e.key === 'ArrowDown' && _sugList.length) {
      e.preventDefault(); _sugIdx = Math.min(_sugIdx + 1, _sugList.length - 1); aiSugMark();
    } else if (e.key === 'ArrowUp' && _sugList.length) {
      e.preventDefault(); _sugIdx = Math.max(_sugIdx - 1, 0); aiSugMark();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (_sugIdx >= 0 && _sugList[_sugIdx]) aiPick(_sugIdx); else analyzeFromInput();
    } else if (e.key === 'Escape') {
      aiSugHide();
    }
  }

  function aiPick(i) {
    var o = _sugList[i];
    if (!o) return;
    var el = document.getElementById('aiInput');
    if (el) el.value = o.short;
    aiSugHide();
    analyzeSymbol(o.sym);
  }

  // "Search the next stock" trigger: closes the popup and jumps back to a focused, empty search box.
  function aiNext() {
    closeAiModal();
    if (activeTab !== 'ai') switchTab('ai');
    setTimeout(function () {
      var el = document.getElementById('aiInput');
      if (!el) return;
      el.value = '';
      try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
      el.focus();
    }, 60);
  }

  function aiNextHtml(q, curSym) {
    var rem = null;
    if (q && q.limit != null) rem = q.remaining != null ? q.remaining : Math.max(0, q.limit - (q.used || 0));
    if (rem === 0) {
      return '<div class="aim-next">' +
        '<div class="aim-next-t">🎟️ ניצלת את כל הניתוחים להיום</div>' +
        '<button class="sig-btn aim-up-btn" onclick="NTSignals.closeAiModal();NTSignals.openUpgrade(\'ניצלת את מכסת ניתוחי ה-AI היומית. שדרג להמשך.\')">⭐ שדרג להמשך ניתוחים</button>' +
      '</div>';
    }
    var done = ((_aiQuota && _aiQuota.symbols) || []).map(function (s) { return String(s).toUpperCase(); });
    var cur = String(curSym || '').toUpperCase();
    var pool = AI_POP.filter(function (p) {
      var u = p[0].toUpperCase();
      return u !== cur && u.replace('.TA', '') !== cur.replace('.TA', '') && done.indexOf(u) === -1;
    });
    for (var i = pool.length - 1; i > 0; i--) {   // shuffle
      var j = Math.floor(Math.random() * (i + 1)); var t = pool[i]; pool[i] = pool[j]; pool[j] = t;
    }
    var chips = pool.slice(0, 4).map(function (p) {
      return '<button class="ai-chip" data-sym="' + esc(p[0]) + '" onclick="NTSignals.analyzeSymbol(this.getAttribute(\'data-sym\'))">' + esc(p[0].replace('.TA', '')) + '</button>';
    }).join('');
    return '<div class="aim-next">' +
      '<button class="sig-btn aim-next-btn" onclick="NTSignals.aiNext()">🔍 חפש את המניה הבאה</button>' +
      '<div class="aim-next-sub">' + (rem != null ? 'נותרו <b>' + rem + '</b> ניתוחים להיום' : 'ניתוחים ללא הגבלה') + '</div>' +
      (chips ? '<div class="aim-next-t">🔥 מה עוד כדאי לבדוק?</div><div class="ai-chips aim-next-chips">' + chips + '</div>' : '') +
    '</div>';
  }

  function aiModalEl() { return document.getElementById('aiModal'); }
  function openAiModal(html) {
    var m = aiModalEl(); if (!m) return;
    var b = document.getElementById('aiModalBody'); if (b) b.innerHTML = html;
    m.classList.add('open');
  }
  function setAiModal(html) {
    var b = document.getElementById('aiModalBody'); if (b) { b.innerHTML = html; b.scrollTop = 0; }
  }
  function closeAiModal() {
    var m = aiModalEl(); if (m) m.classList.remove('open');
    // closing mid-analysis cancels the pending display (the result stays under "analysed today")
    _aiRun++; _aiBusy = false;
    clearInterval(_aiStepTimer);
  }

  function aiProgressHtml(sym) {
    var steps = AI_STEPS.map(function (s, i) {
      return '<li id="aiStep' + i + '" class="aim-step">' + esc(s) + '</li>';
    }).join('');
    return '<div class="aim-msg aim-work"><div class="aim-spin"></div>' +
      '<div class="aim-msg-title">מנתח את ' + esc(sym) + '…</div>' +
      '<div class="aim-pbar"><i id="aiPbar" style="transition-duration:' + AI_MIN_MS + 'ms"></i></div>' +
      '<ul class="aim-steps">' + steps + '</ul>' +
      '<div class="aim-msg-sub">אם השרת התעורר הרגע זה יכול לקחת עד דקה.</div></div>';
  }
  function aiStartProgress(run) {
    clearInterval(_aiStepTimer);
    var bar = document.getElementById('aiPbar');
    if (bar) { void bar.offsetWidth; bar.style.width = '92%'; }
    var n = 0;
    function tick() {
      if (run !== _aiRun) { clearInterval(_aiStepTimer); return; }
      for (var i = 0; i < AI_STEPS.length; i++) {
        var el = document.getElementById('aiStep' + i);
        if (el) { el.className = 'aim-step' + (i < n ? ' done' : (i === n ? ' act' : '')); }
      }
      n++;
      if (n > AI_STEPS.length) clearInterval(_aiStepTimer);
    }
    tick();
    _aiStepTimer = setInterval(tick, Math.floor(AI_MIN_MS / AI_STEPS.length));
  }

  function aiMsgHtml(icon, title, sub, extra) {
    return '<div class="aim-msg"><div class="aim-msg-ic">' + icon + '</div><div class="aim-msg-title">' + esc(title) + '</div>' +
      (sub ? '<div class="aim-msg-sub">' + sub + '</div>' : '') + (extra || '') +
      '<button class="sig-btn ghost aim-close-btn" onclick="NTSignals.closeAiModal()">סגור</button></div>';
  }

  function analyzeSymbol(q) {
    q = String(q || '').trim();
    if (!q || _aiBusy) return;
    if (!authToken()) { openAiModal(aiMsgHtml('🔒', 'יש להתחבר', 'כדי להשתמש בניתוח AI יש להתחבר לחשבון.')); return; }
    // UX shortcut: out of credits and this isn't an already-analysed symbol today.
    var qt = _aiQuota && _aiQuota.quota;
    var doneToday = (_aiQuota && _aiQuota.symbols) || [];
    var qUp = q.toUpperCase();
    var isRepeat = doneToday.some(function (s) { return s.toUpperCase() === qUp || s.toUpperCase().replace('.TA', '') === qUp; });
    if (qt && qt.limit != null && qt.remaining === 0 && !isRepeat) {
      openAiModal(quotaHtml(qt));
      return;
    }
    _aiBusy = true;
    var run = ++_aiRun, t0 = Date.now();
    openAiModal(aiProgressHtml(q.toUpperCase()));
    aiStartProgress(run);
    // Successful results are held back until AI_MIN_MS has passed; errors show immediately.
    function showSuccess(fn) {
      var wait = Math.max(0, AI_MIN_MS - (Date.now() - t0));
      setTimeout(function () {
        if (run !== _aiRun) return;           // user closed the popup / started another run
        clearInterval(_aiStepTimer);
        _aiBusy = false;
        fn();
      }, wait);
    }
    fetch(apiBase() + '/api/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + authToken() },
      body: JSON.stringify({ symbol: q })
    }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d || {} }; }, function () { return { ok: false, d: {} }; }); })
      .then(function (res) {
        var d = res.d;
        if (res.ok && d.analysis) {
          if (d.quota) {
            var syms = ((_aiQuota && _aiQuota.symbols) || []).slice();
            if (d.charged && syms.indexOf(d.analysis.symbol) === -1) syms.push(d.analysis.symbol);
            _aiQuota = { quota: d.quota, symbols: syms };
          }
          showSuccess(function () {
            histAdd(d);                                   // save first -- nothing below may prevent it
            try { autoRemind(d.analysis); } catch (e1) {}
            setAiModal(resultHtml(d));
            updateAiQuotaUI();
            aiRefreshLists();
          });
          return;
        }
        if (run === _aiRun) { clearInterval(_aiStepTimer); _aiBusy = false; }
        if (d.code === 'quota') {
          if (d.quota) _aiQuota = { quota: d.quota, symbols: (_aiQuota && _aiQuota.symbols) || [] };
          if (run === _aiRun) setAiModal(quotaHtml(d.quota));
          updateAiQuotaUI();
          return;
        }
        if (run === _aiRun) setAiModal(aiMsgHtml('⚠️', d.error || 'שגיאה בניתוח', d.code === 'not_found' || d.code === 'bad_symbol' || d.code === 'no_data' ? 'הניתוח לא נספר במכסה שלך.' : '',
          '<button class="sig-btn aim-next-btn" onclick="NTSignals.aiNext()">🔍 נסה מניה אחרת</button>'));
      })
      .catch(function () {
        if (run !== _aiRun) return;
        clearInterval(_aiStepTimer);
        _aiBusy = false;
        setAiModal(aiMsgHtml('📡', 'אין חיבור לשרת', 'נסה שוב בעוד רגע. הניתוח לא נספר במכסה שלך.'));
      });
  }

  function quotaHtml(q) {
    var lim = q && q.limit != null ? q.limit : '';
    var tid = (q && q.tier) || tierId();
    var nextTxt = tid === 'free'
      ? 'שדרג לגולד (15 ניתוחים ביום) או לפרימיום (ללא הגבלה).'
      : 'שדרג לפרימיום לניתוחים ללא הגבלה.';
    return aiMsgHtml('🎟️', 'ניצלת את ' + lim + ' הניתוחים היומיים', nextTxt + '<br>המכסה מתאפסת בחצות (שעון ישראל).',
      '<button class="sig-btn aim-up-btn" onclick="NTSignals.closeAiModal();NTSignals.openUpgrade(\'ניצלת את מכסת ניתוחי ה-AI היומית. שדרג להמשך.\')">⭐ שדרג עכשיו</button>');
  }

  // ============================================================
  //  AI result extras: score, mini chart, position size, similar signals,
  //  7-day history, share, earnings reminders, entry price alert
  // ============================================================
  var _aiCur = null;   // result currently shown in the popup: { analysis, quota, charged, fromHistory }

  function userKey() {
    try {
      var u = JSON.parse(localStorage.getItem('nt_user') || '{}') || {};
      return String(u.username || u.email || u.id || 'u').toLowerCase();
    } catch (e) { return 'u'; }
  }
  function lsGet(key, def) {
    try { var v = JSON.parse(localStorage.getItem(key)); return v == null ? def : v; } catch (e) { return def; }
  }
  function lsSet(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); return true; } catch (e) { return false; }
  }
  function toast(m) { try { if (typeof window.ntToast === 'function') window.ntToast(m); } catch (e) {} }
  function nfmt(n, d) { return Number(n).toLocaleString('he-IL', { maximumFractionDigits: d == null ? 0 : d }); }
  function isIdxSym(s) { return /^\^|^TA35\.TA$/i.test(s || ''); }
  function daysTo(dateStr) {
    var d = new Date(dateStr + 'T00:00:00');
    if (isNaN(d.getTime())) return null;
    var t = new Date(); t.setHours(0, 0, 0, 0);
    return Math.round((d - t) / 86400000);
  }
  function dayTxt(d) { return d === 0 ? 'היום' : (d === 1 ? 'מחר' : 'בעוד ' + d + ' ימים'); }
  function requestNotifPerm() {
    try { if (window.Notification && Notification.permission === 'default') Notification.requestPermission(); } catch (e) {}
  }

  // ---- 1. opportunity score ----
  function scoreColor(v) { return v >= 75 ? '#26a69a' : (v >= 55 ? '#8bc34a' : (v >= 35 ? '#f5a623' : '#ef5350')); }
  function scoreHtml(a) {
    var s = a.score;
    if (!s || s.value == null) return '';
    var col = scoreColor(s.value), C = 2 * Math.PI * 42;
    var parts = (s.parts || []).map(function (p) {
      var pc = p.v / 20 * 100;
      return '<div class="sc-part"><span class="sc-pl">' + esc(p.label) + '</span>' +
        '<div class="sc-pbar"><i style="width:' + pc + '%;background:' + scoreColor(pc) + '"></i></div><b>' + p.v + '/20</b></div>';
    }).join('');
    return '<div class="aim-score">' +
      '<div class="sc-top">' +
        '<div class="sc-ring"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="42" class="sc-bg"/>' +
          '<circle cx="50" cy="50" r="42" class="sc-fg" style="stroke:' + col + ';stroke-dasharray:' + (C * s.value / 100).toFixed(1) + ' ' + C.toFixed(1) + '"/></svg>' +
          '<div class="sc-num" style="color:' + col + '">' + s.value + '<small>/100</small></div></div>' +
        '<div class="sc-body"><div class="sc-title">ציון הזדמנות</div>' +
          '<div class="sc-label" style="color:' + col + '">' + esc(s.label) + '</div>' +
          '<div class="sc-grad"><i style="left:' + s.value + '%"></i></div>' +
          '<div class="sc-scale"><span>נמנע</span><span>חלש</span><span>סביר</span><span>חזק</span></div></div>' +
      '</div>' +
      '<div class="sc-parts">' + parts + '</div></div>';
  }

  // ---- 2. mini weekly chart (SVG: candles + SMA30 + support/resistance + entry/stop/target) ----
  function mcFmt(p) { return Math.abs(p) >= 1000 ? p.toFixed(0) : (Math.abs(p) >= 100 ? p.toFixed(1) : p.toFixed(2)); }
  function miniChartHtml(a) {
    var ch = a.chart;
    if (!ch || !ch.c || ch.c.length < 8) return '';
    var n = ch.c.length, W = 420, H = 232, padL = 4, padR = 50, padT = 10, padB = 20, i;
    var en = a.entry || {};
    var lv = [];
    if (a.support) lv.push({ p: a.support.price, col: '#26a69a', dash: '', lab: 'תמיכה' });
    if (a.resistance) lv.push({ p: a.resistance.price, col: '#ef5350', dash: '', lab: 'התנגדות' });
    var hasTrade = en.entry != null && en.stop != null && en.target != null;
    if (hasTrade) {
      lv.push({ p: en.entry, col: '#ffffff', dash: '5 3', lab: 'כניסה' });
      lv.push({ p: en.stop, col: '#ff8a80', dash: '2 3', lab: 'סטופ' });
      lv.push({ p: en.target, col: '#69f0ae', dash: '2 3', lab: 'יעד' });
    }
    var lo = Infinity, hi = -Infinity;
    for (i = 0; i < n; i++) { if (ch.l[i] < lo) lo = ch.l[i]; if (ch.h[i] > hi) hi = ch.h[i]; }
    var span0 = (hi - lo) || 1;
    lv = lv.filter(function (l) { return l.p >= lo - span0 * 0.2 && l.p <= hi + span0 * 0.2; });
    lv.forEach(function (l) { if (l.p < lo) lo = l.p; if (l.p > hi) hi = l.p; });
    var pad = (hi - lo) * 0.05; lo -= pad; hi += pad;
    var iw = W - padL - padR, ih = H - padT - padB;
    function X(k) { return padL + (k + 0.5) * iw / n; }
    function Y(p) { return padT + (hi - p) / (hi - lo) * ih; }
    var bw = Math.max(1.6, iw / n * 0.62), s = '';
    for (i = 0; i <= 4; i++) {
      var gp = lo + (hi - lo) * i / 4, gy = Y(gp);
      s += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + gy.toFixed(1) + '" y2="' + gy.toFixed(1) + '" class="mc-grid"/>' +
        '<text x="' + (W - padR + 4) + '" y="' + (gy + 3).toFixed(1) + '" class="mc-ax">' + mcFmt(gp) + '</text>';
    }
    for (i = 0; i < n; i++) {
      var up = ch.c[i] >= ch.o[i], col = up ? '#26a69a' : '#ef5350', x = X(i);
      var yo = Y(ch.o[i]), yc = Y(ch.c[i]);
      s += '<line x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + Y(ch.h[i]).toFixed(1) + '" y2="' + Y(ch.l[i]).toFixed(1) + '" stroke="' + col + '" stroke-width="1"/>' +
        '<rect x="' + (x - bw / 2).toFixed(1) + '" y="' + Math.min(yo, yc).toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, Math.abs(yo - yc)).toFixed(1) + '" fill="' + col + '"/>';
    }
    var pts = [];
    for (i = 0; i < n; i++) { if (ch.sma && ch.sma[i] != null) pts.push(X(i).toFixed(1) + ',' + Y(ch.sma[i]).toFixed(1)); }
    if (pts.length > 1) s += '<polyline points="' + pts.join(' ') + '" fill="none" stroke="#f5a623" stroke-width="2" stroke-linejoin="round"/>';
    lv.forEach(function (l) {
      var y = Y(l.p).toFixed(1);
      s += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y + '" y2="' + y + '" stroke="' + l.col + '" stroke-width="1.3"' + (l.dash ? ' stroke-dasharray="' + l.dash + '"' : '') + '/>' +
        '<text x="' + (padL + 3) + '" y="' + (parseFloat(y) - 3) + '" class="mc-lv" fill="' + l.col + '">' + l.lab + ' ' + mcFmt(l.p) + '</text>';
    });
    function tl(k) { var t = String(ch.t[k] || ''); return t.slice(5, 7) + '/' + t.slice(2, 4); }
    [0, Math.floor(n / 2), n - 1].forEach(function (k, idx) {
      s += '<text x="' + X(k).toFixed(1) + '" y="' + (H - 5) + '" class="mc-ax" text-anchor="' + (idx === 0 ? 'start' : (idx === 2 ? 'end' : 'middle')) + '">' + tl(k) + '</text>';
    });
    return '<div class="aim-chart"><div class="aim-chart-h">📈 גרף שבועי · ' + n + ' שבועות אחרונים</div>' +
      '<svg viewBox="0 0 ' + W + ' ' + H + '" class="mc-svg" role="img" aria-label="גרף שבועי">' + s + '</svg>' +
      '<div class="mc-legend"><span><i style="background:#f5a623"></i>SMA30</span><span><i style="background:#26a69a"></i>תמיכה</span><span><i style="background:#ef5350"></i>התנגדות</span>' +
      (hasTrade ? '<span><i style="background:#fff"></i>כניסה</span><span><i style="background:#69f0ae"></i>יעד</span>' : '') + '</div></div>';
  }

  // ---- 3. position size (risk rule) ----
  function portLoad() {
    var p = lsGet('nt_ai_port_' + userKey(), null);
    if (!p || typeof p !== 'object') p = {};
    if (!p.vals || typeof p.vals !== 'object') p.vals = {};
    if (!(p.risk > 0)) p.risk = 1;
    return p;
  }
  function portSave(p) { lsSet('nt_ai_port_' + userKey(), p); }
  function posInner(a) {
    var en = a.entry || {};
    if (en.entry == null || en.stop == null || en.entry === en.stop || isIdxSym(a.symbol) || !a.curr) return '';
    var cur = a.curr, p = portLoad(), val = p.vals[cur];
    var head = '<div class="aim-card-h">💼 כמה מניות לקנות? <span>לפי כלל הסיכון</span></div>';
    if (!(val > 0)) {
      return head + '<div class="pz-ask">הזן פעם אחת את גודל התיק שלך ב-<b>' + esc(cur) + '</b> (נשמר רק במכשיר שלך), ונחשב לך כמות מניות מדויקת בכל ניתוח.</div>' +
        '<div class="pz-form"><input id="pzPort" type="number" inputmode="decimal" placeholder="לדוגמה 100000" onkeydown="if(event.key===\'Enter\')this.nextSibling.click()">' +
        '<button class="pz-save" data-cur="' + esc(cur) + '" onclick="NTSignals.aiSavePort(this)">שמור וחשב</button></div>';
    }
    var div = a.div || 1;
    var riskAmt = val * p.risk / 100;
    var perShare = Math.abs(en.entry - en.stop) / div;
    var shares = Math.floor(riskAmt / perShare);
    var posVal = shares * en.entry / div;
    var posPct = posVal / val * 100;
    var warn = '';
    if (shares < 1) warn = 'הסטופ רחוק מדי ביחס לסיכון שהגדרת — יוצא פחות ממניה אחת.';
    else if (posPct > 100) warn = 'שווי הפוזיציה גדול מהתיק — דרוש מינוף. מומלץ לצמצם.';
    else if (posPct > 30) warn = 'פוזיציה גדולה (' + nfmt(posPct, 0) + '% מהתיק) — שקול פיזור.';
    var sel = [0.5, 1, 2].map(function (r) { return '<option value="' + r + '"' + (p.risk === r ? ' selected' : '') + '>' + r + '%</option>'; }).join('');
    return head +
      '<div class="pz-grid">' +
        '<div><span>סיכון מקסימלי</span><b>' + esc(cur) + nfmt(riskAmt, riskAmt < 100 ? 2 : 0) + '</b></div>' +
        '<div class="big"><span>כמות מניות</span><b>' + nfmt(shares) + '</b></div>' +
        '<div><span>שווי פוזיציה</span><b>' + esc(cur) + nfmt(posVal) + '</b><small>' + nfmt(posPct, 1) + '% מהתיק</small></div>' +
      '</div>' +
      (warn ? '<div class="pz-warn">⚠️ ' + warn + '</div>' : '') +
      '<div class="pz-foot"><label>סיכון לעסקה <select onchange="NTSignals.aiSetRisk(this.value)">' + sel + '</select></label>' +
        '<span>תיק: ' + esc(cur) + nfmt(val) + ' <a onclick="NTSignals.aiEditPort(\'' + esc(cur) + '\')">✏️ שנה</a></span>' +
        '<a onclick="NTSignals.aiGoRisk()">איך זה מחושב? ←</a></div>';
  }
  function posRefresh() {
    var w = document.getElementById('aiPosWrap');
    if (w && _aiCur) w.innerHTML = posInner(_aiCur.analysis);
  }
  function aiSavePort(btn) {
    var cur = btn && btn.getAttribute('data-cur');
    var el = document.getElementById('pzPort');
    var v = el ? parseFloat(el.value) : NaN;
    if (!cur || !(v > 0)) { toast('הזן סכום תקין'); return; }
    var p = portLoad(); p.vals[cur] = v; portSave(p);
    posRefresh();
  }
  function aiEditPort(cur) {
    var p = portLoad(); delete p.vals[cur]; portSave(p);
    posRefresh();
  }
  function aiSetRisk(v) {
    var p = portLoad(); p.risk = parseFloat(v) || 1; portSave(p);
    posRefresh();
  }
  function aiGoRisk() { closeAiModal(); switchTab('risk'); }

  // ---- 4. similar stocks with a live signal ----
  function similarHtml(a) {
    var cur = String(a.symbol || '').toUpperCase(), en = a.entry || {};
    var dir = en.direction || (a.trend && a.trend.type === 'down' ? 'short' : (a.trend && a.trend.type === 'up' ? 'long' : null));
    var mk = marketOf(a.symbol), list = [], seen = {};
    try { list = loadSignals(); } catch (e) { list = []; }
    list = list.filter(function (s) {
      var u = String(s.sym || '').toUpperCase();
      if (!u || u === cur || seen[u]) return false;
      seen[u] = 1; return true;
    });
    var pool = list.filter(function (s) { return marketOf(s.sym) === mk && (!dir || s.dir === dir); });
    if (pool.length < 2) pool = list.filter(function (s) { return marketOf(s.sym) === mk; });
    if (!pool.length) return '';
    pool.forEach(function (s) { s._st = signalStatus(s).key; });
    pool.sort(function (x, y) { return (x._st === 'armed' ? 0 : 1) - (y._st === 'armed' ? 0 : 1) || (y.ts || 0) - (x.ts || 0); });
    var items = pool.slice(0, 3).map(function (s) {
      return '<button class="sim-item" data-sym="' + esc(s.sym) + '" onclick="NTSignals.analyzeSymbol(this.getAttribute(\'data-sym\'))">' +
        '<span class="sim-sym">' + esc(dispSym(s.sym)) + '</span>' +
        '<span class="sim-dir ' + s.dir + '">' + (s.dir === 'long' ? 'לונג' : 'שורט') + '</span>' +
        '<span class="sim-rr">' + esc(s.rr || '') + '</span>' +
        '<span class="sim-st">' + esc(STATUS_TXT[s._st] || '') + '</span>' +
        '<span class="sim-go">נתח ←</span></button>';
    }).join('');
    return '<div class="aim-card sim"><div class="aim-card-h">🔥 מניות דומות עם איתות עכשיו <span>' + esc(MARKET_TXT[mk] || '') +
      (dir ? (dir === 'long' ? ' · לונג' : ' · שורט') : '') + '</span></div><div class="sim-list">' + items + '</div></div>';
  }

  // ---- 5. 7-day analysis history (kept on this device, per user; opens instantly, no quota) ----
  var HIST_DAYS = 7, HIST_MAX = 30;
  function histKey() { return 'nt_ai_hist_' + userKey(); }
  function histLoad() {
    var arr = lsGet(histKey(), []);
    if (!Array.isArray(arr)) arr = [];
    var cut = Date.now() - HIST_DAYS * 86400000;
    return arr.filter(function (h) { return h && h.sym && h.snap && h.ts >= cut; });
  }
  function histAdd(res) {
    var a = res && res.analysis;
    if (!a || !a.symbol) return;
    var arr = histLoad().filter(function (h) { return h.sym !== a.symbol; });
    arr.unshift({ sym: a.symbol, name: a.name, ts: Date.now(), price: a.price, curr: a.curr,
      score: a.score ? a.score.value : null, vkey: (a.verdict || {}).key, snap: a });
    arr = arr.slice(0, HIST_MAX);
    while (arr.length && !lsSet(histKey(), arr)) arr.pop();   // storage full -> drop the oldest
  }
  // Pull the account's history from the server (follows the user across devices / cleared caches)
  // and merge it with what's stored locally (newest entry per symbol wins).
  var _histTok = null;
  function histSyncServer(token) {
    fetch(apiBase() + '/api/analyze/history', { headers: { 'Authorization': 'Bearer ' + token }, cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !Array.isArray(d.items)) { _histTok = null; return; }
        var map = {};
        histLoad().concat(d.items.filter(function (h) { return h && h.sym && h.snap; })).forEach(function (h) {
          if (!map[h.sym] || h.ts > map[h.sym].ts) map[h.sym] = h;
        });
        var arr = Object.keys(map).map(function (k) { return map[k]; })
          .sort(function (x, y) { return y.ts - x.ts; }).slice(0, HIST_MAX);
        while (arr.length && !lsSet(histKey(), arr)) arr.pop();
        aiRefreshLists();
      })
      .catch(function () { _histTok = null; });
  }
  function histDayLabel(ts) {
    var d = new Date(ts), t = new Date(); t.setHours(0, 0, 0, 0);
    var dd = new Date(d); dd.setHours(0, 0, 0, 0);
    var diff = Math.round((t - dd) / 86400000);
    return diff <= 0 ? 'היום' : (diff === 1 ? 'אתמול' : (d.getDate() + '.' + (d.getMonth() + 1)));
  }
  function historyInner() {
    var h = histLoad();
    if (!h.length) return '';
    var out = '<div class="ai-sec">🕘 היסטוריית ניתוחים · 7 ימים אחרונים</div><div class="hist-list">', lastDay = '';
    h.forEach(function (x) {
      var dl = histDayLabel(x.ts);
      if (dl !== lastDay) { out += '<div class="hist-day">' + esc(dl) + '</div>'; lastDay = dl; }
      var vi = x.vkey === 'enter' ? '✅' : (x.vkey === 'wait' ? '⏳' : '⛔');
      out += '<button class="hist-row" data-sym="' + esc(x.sym) + '" onclick="NTSignals.aiOpenHist(this.getAttribute(\'data-sym\'))">' +
        '<span class="hr-sym">' + esc(dispSym(x.sym)) + '</span><span class="hr-name">' + esc(x.name || '') + '</span>' +
        '<span class="hr-v">' + vi + '</span>' +
        (x.score != null ? '<span class="hr-score" style="background:' + scoreColor(x.score) + '">' + x.score + '</span>' : '') + '</button>';
    });
    return out + '</div>';
  }
  function aiOpenHist(sym) {
    var h = histLoad().filter(function (x) { return x.sym === sym; })[0];
    if (!h) return;
    openAiModal(resultHtml({ analysis: h.snap, quota: (_aiQuota && _aiQuota.quota) || {}, charged: false, fromHistory: h.ts }));
  }

  // ---- 6. earnings reminders (day before the report) ----
  function remKey() { return 'nt_earn_remind_' + userKey(); }
  function remLoad() { var m = lsGet(remKey(), {}); return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {}; }
  function remSave(m) { lsSet(remKey(), m); }
  function autoRemind(a) {
    var e = a && a.earnings;
    if (!e || !e.available || !e.date) return;
    var d = daysTo(e.date);
    if (d == null || d < 0 || d > 150) return;
    var m = remLoad(), k = a.symbol, r = m[k];
    if (!r) m[k] = { sym: k, name: a.name, date: e.date, on: true, notified: false };
    else { if (r.date !== e.date) { r.date = e.date; r.notified = false; } r.name = a.name; }
    remSave(m);
    // also feed the signal cards' "exit before earnings" warning
    try { var em = loadEarnings(); em[k] = e.date; localStorage.setItem(EARN_KEY, JSON.stringify(em)); } catch (err) {}
  }
  function earnCardInner(a) {
    var e = a.earnings;
    if (!e || !e.available || !e.date) return '';
    var d = daysTo(e.date);
    if (d == null || d < 0) return '';
    var r = remLoad()[a.symbol], on = !!(r && r.on);
    return '<div class="aim-card-h">📅 תזכורת דוחות</div>' +
      '<div class="er-row"><div class="er-txt">דוחות ב-<b>' + heDate(e.date) + '</b> (' + dayTxt(d) + ')<br>' +
        '<span class="aim-dim">' + (on ? 'נתריע לך יום לפני הפרסום — כדי לצאת מהפוזיציה בזמן.' : 'התזכורת כבויה.') + '</span></div>' +
      '<button class="er-btn' + (on ? ' on' : '') + '" onclick="NTSignals.aiToggleRemind()">' + (on ? '🔔 פעילה' : '🔕 הפעל') + '</button></div>';
  }
  function aiToggleRemind() {
    var a = _aiCur && _aiCur.analysis;
    if (!a || !a.earnings || !a.earnings.date) return;
    var m = remLoad(), r = m[a.symbol];
    if (!r) r = m[a.symbol] = { sym: a.symbol, name: a.name, date: a.earnings.date, on: false, notified: false };
    r.on = !r.on;
    remSave(m);
    if (r.on) { requestNotifPerm(); }
    var w = document.getElementById('aiEarnWrap');
    if (w) w.innerHTML = earnCardInner(a);
    aiRefreshLists();
  }
  function aiRemoveRemind(sym) {
    var m = remLoad();
    if (m[sym]) { m[sym].on = false; remSave(m); }
    aiRefreshLists();
  }
  function remListInner() {
    var m = remLoad(), rows = [];
    Object.keys(m).forEach(function (k) {
      var r = m[k]; if (!r || !r.on) return;
      var d = daysTo(r.date); if (d == null || d < 0) return;
      rows.push({ r: r, d: d });
    });
    if (!rows.length) return '';
    rows.sort(function (x, y) { return x.d - y.d; });
    var perm = (window.Notification && Notification.permission === 'default')
      ? '<button class="er-perm" onclick="NTSignals.aiNotifPerm();this.remove()">🔔 אפשר התראות דפדפן</button>' : '';
    return '<div class="ai-sec">🔔 תזכורות דוחות פעילות</div><div class="er-list">' +
      rows.map(function (x) {
        return '<div class="er-item' + (x.d <= 1 ? ' soon' : '') + '"><span class="er-sym">' + esc(dispSym(x.r.sym)) + '</span>' +
          '<span class="er-d">' + heDate(x.r.date) + ' · ' + dayTxt(x.d) + '</span>' +
          '<button class="er-x" title="בטל תזכורת" data-sym="' + esc(x.r.sym) + '" onclick="NTSignals.aiRemoveRemind(this.getAttribute(\'data-sym\'))">✕</button></div>';
      }).join('') + perm + '</div>';
  }
  function earnBannerHtml() {
    var m = remLoad(), soon = [];
    Object.keys(m).forEach(function (k) {
      var r = m[k]; if (!r || !r.on) return;
      var d = daysTo(r.date);
      if (d != null && d >= 0 && d <= 1) soon.push({ r: r, d: d });
    });
    if (!soon.length) return '';
    return '<div class="earn-banner">📅 <b>' + (soon.some(function (x) { return x.d === 0; }) ? 'היום' : 'מחר') + ' דוחות:</b> ' +
      soon.map(function (x) { return esc(dispSym(x.r.sym)) + (x.d === 0 ? ' (היום)' : ' (מחר)'); }).join(', ') +
      ' — מומלץ לצאת מהפוזיציה יום לפני הפרסום.</div>';
  }
  function checkEarnReminders() {
    var m = remLoad(), changed = false, due = [];
    Object.keys(m).forEach(function (k) {
      var r = m[k]; if (!r || !r.date) return;
      var d = daysTo(r.date);
      if (d == null) return;
      if (d < -1) { delete m[k]; changed = true; return; }          // report already out
      if (r.on && !r.notified && d >= 0 && d <= 1) { r.notified = true; changed = true; due.push({ r: r, d: d }); }
    });
    if (changed) remSave(m);
    // the reminder is shown as the earnings banner inside the signals site (no pop-ups)
    if (due.length) { var f = document.getElementById('signalFeed'); if (f && f.style.display !== 'none') render(); }
  }
  var _remTimer = null;
  function startRemChecks() {
    checkEarnReminders();
    if (!_remTimer) _remTimer = setInterval(checkEarnReminders, 30 * 60 * 1000);
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { try { checkEarnReminders(); } catch (e) {} } });

  function aiRefreshLists() {
    var r = document.getElementById('aiRemWrap'); if (r) r.innerHTML = remListInner();
    var h = document.getElementById('aiHistWrap'); if (h) h.innerHTML = historyInner();
  }

  // ---- 7. action bar: entry price alert / watch / share ----
  function entryLevel(a) { var en = a.entry || {}; return en.entry != null ? en.entry : (en.alertLevel != null ? en.alertLevel : null); }
  function alertIsSet(sym, lvl) {
    try { return (window.alerts || []).some(function (x) { return x.symbol === sym && Math.abs(x.price - lvl) < 1e-9; }); } catch (e) { return false; }
  }
  function actionsInner() {
    var a = _aiCur && _aiCur.analysis;
    if (!a) return '';
    var lvl = entryLevel(a), sym = a.symbol, fav = isFav(sym), h = '';
    if (lvl != null) {
      var set = alertIsSet(sym, lvl);
      h += '<button class="aim-act primary' + (set ? ' done' : '') + '" onclick="NTSignals.aiSetEntryAlert()">' +
        (set ? '✓ התראה נקבעה' : '🔔 התראה על מחיר הכניסה') + '<small>' + fmt(lvl, a.curr) + '</small></button>';
    }
    h += '<button class="aim-act' + (fav ? ' on' : '') + '" onclick="NTSignals.aiToggleWatch()">' + (fav ? '★ במעקב' : '☆ הוסף למעקב') + '</button>';
    h += '<button class="aim-act wa" onclick="NTSignals.aiShare()">📲 שתף</button>';
    return h;
  }
  function aiRefreshActions() { var b = document.getElementById('aiActBar'); if (b) b.innerHTML = actionsInner(); }
  function aiSetEntryAlert() {
    var a = _aiCur && _aiCur.analysis;
    if (!a) return;
    var lvl = entryLevel(a);
    if (lvl == null) return;
    if (typeof window.ntAddEntryAlert !== 'function') return;
    if (!isFav(a.symbol)) { var f = loadFavs(); if (f.length < favCap()) { f.push(a.symbol); saveFavs(f); } }
    window.ntAddEntryAlert(a.symbol, lvl, a.price);
    requestNotifPerm();
    aiRefreshActions();
  }
  function aiToggleWatch() {
    var a = _aiCur && _aiCur.analysis;
    if (!a) return;
    toggleFav(a.symbol);
    aiRefreshActions();
  }
  function shareText(a) {
    var en = a.entry || {}, v = a.verdict || {}, tr = a.trend || {}, sm = a.sma || {}, s = a.score, c = a.curr || '', L = [];
    L.push('📊 *ניתוח AI · ' + dispSym(a.symbol) + '*' + (a.name ? ' (' + a.name + ')' : ''));
    if (s) L.push('🎯 ציון הזדמנות: *' + s.value + '/100* (' + s.label + ')');
    if (v.text) L.push(v.text);
    L.push('📈 ' + (tr.text || '') + ' · ' + (sm.position === 'above' ? 'מעל' : 'מתחת') + ' SMA30');
    if (en.entry != null && en.stop != null && en.target != null) {
      L.push('כניסה ' + fmt(en.entry, c) + ' | סטופ ' + fmt(en.stop, c) + ' | יעד ' + fmt(en.target, c) + ' (1:' + en.rr + ')');
    }
    var d = (a.earnings && a.earnings.available) ? daysTo(a.earnings.date) : null;
    if (d != null && d >= 0 && d <= 21) L.push('📅 דוחות ' + dayTxt(d));
    L.push('');
    L.push('⚠️ אינו ייעוץ השקעות');
    L.push('🤖 ניתוח AI למניות ב-NexTrade: ' + location.origin);
    return L.join('\n');
  }
  function aiShare() {
    var a = _aiCur && _aiCur.analysis;
    if (!a) return;
    var url = 'https://wa.me/?text=' + encodeURIComponent(shareText(a));
    var w = null;
    try { w = window.open(url, '_blank', 'noopener'); } catch (e) {}
    if (!w) { try { window.location.href = url; } catch (e2) {} }
  }
  function aiCopy() {
    var a = _aiCur && _aiCur.analysis;
    if (!a) return;
    var txt = shareText(a);
    function fallback() {
      try {
        var ta = document.createElement('textarea'); ta.value = txt; ta.style.cssText = 'position:fixed;opacity:0';
        document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('הסיכום הועתק ✓');
      } catch (e) { toast('לא ניתן להעתיק'); }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(function () { toast('הסיכום הועתק ✓'); }, fallback);
    else fallback();
  }

  function aiRow(icon, label, html) {
    return '<div class="aim-row"><div class="aim-k"><span class="aim-ic">' + icon + '</span>' + label + '</div><div class="aim-v">' + html + '</div></div>';
  }

  function resultHtml(res) {
    var a = res.analysis, c = a.curr || '';
    var en = a.entry || {};
    var v = a.verdict || { key: 'avoid', text: '' };
    var tr = a.trend || {};
    var sm = a.sma || {};

    // 1. trend + duration
    var trIcon = tr.type === 'up' ? '📈' : (tr.type === 'down' ? '📉' : '↔️');
    var trCls = tr.type === 'up' ? 'pos' : (tr.type === 'down' ? 'neg' : 'mid');
    var trTxt = '<b class="' + trCls + '">' + esc(tr.text) + '</b> · ' + (tr.capped ? 'לפחות ' : '') + tr.weeks + ' שבועות' +
      (tr.since ? ' <span class="aim-dim">(מאז ' + heDate(tr.since) + ')</span>' : '');

    // 2. SMA30
    var slope = sm.slope === 'rising' ? 'עולה' : (sm.slope === 'falling' ? 'יורד' : 'שטוח');
    var smaTxt = '<b class="' + (sm.position === 'above' ? 'pos' : 'neg') + '">' + (sm.position === 'above' ? 'מעל' : 'מתחת') + ' SMA30</b> ' +
      '(' + fmt(sm.value, c) + ' · ' + pct(sm.distPct || 0) + ') · השיפוע ' + slope + ' · ' + sm.sideWeeks + ' שבועות ברצף';

    // 3/4. strong levels
    function lvl(l, none) {
      if (!l) return none;
      return '<b>' + fmt(l.price, c) + '</b> · ' + l.touches + ' נגיעות' + (l.veryStrong ? ' (חזקה מאוד)' : (l.strong ? ' (חזקה)' : ' (חלשה)')) +
        (l.lastTouch ? ' · נגיעה אחרונה ' + heDate(l.lastTouch) : '') + ' <span class="aim-dim">(' + pct(l.distPct) + ' מהמחיר)</span>';
    }

    // 5. broke resistance / support
    var b = a.broke, bTxt;
    if (b) {
      var when = b.weeksAgo === 0 ? 'השבוע' : ('לפני ' + b.weeksAgo + ' שבועות');
      var isRes = b.type === 'resistance';
      bTxt = '<b class="' + (isRes ? 'pos' : 'neg') + '">' + (isRes ? 'פרצה התנגדות' : 'שברה תמיכה') + '</b> ב-' + fmt(b.level, c) + ' ' + when +
        ' · ' + b.held + ' נרות ' + (isRes ? 'מעל' : 'מתחת') + ' הרמה' +
        (b.confirmed ? ' — <b>אושרה (5+ נרות)</b>' : ' — עדיין לא אושרה (נדרשים 5 נרות)') +
        (b.retesting ? ' · כעת בריטסט' : '');
    } else if (a.nearResistance && a.resistance) {
      bTxt = 'לא פרצה — נבחנת מתחת להתנגדות ב-' + fmt(a.resistance.price, c);
    } else if (a.nearSupport && a.support) {
      bTxt = 'נמצאת על התמיכה ב-' + fmt(a.support.price, c) + ' — עדיין לא נשברה';
    } else {
      bTxt = 'לא פרצה התנגדות ולא שברה תמיכה לאחרונה';
    }

    // 6. earnings
    var e = a.earnings || {}, eTxt;
    if (e.available) {
      eTxt = '<b>' + heDate(e.date) + '</b>' + (e.days >= 0 ? ' · בעוד ' + e.days + ' ימים' : ' (פורסם)') +
        ((e.days >= 0 && e.days <= 7) ? ' <b class="neg">— קרוב! מומלץ לצאת יום לפני</b>' : '');
    } else {
      eTxt = '<span class="aim-dim">לא זמין למניה זו</span>';
    }

    // liquidity: last session vs 3-month daily average
    var lq = a.liquidity, lqTxt = '';
    if (lq && lq.isIndex) {
      lqTxt = '<span class="aim-dim">מדד — לא רלוונטי</span>';
    } else if (lq) {
      var lc = lq.curr || '';
      var ratioTxt = lq.ratio != null ? ' <span class="' + (lq.ratio >= 1 ? 'pos' : 'neg') + '">(' + (lq.ratio >= 1 ? '+' : '') + Math.round((lq.ratio - 1) * 100) + '% מהממוצע)</span>' : '';
      lqTxt = '<div>יום מסחר אחרון' + (lq.lastDate ? ' <span class="aim-dim">(' + heDate(lq.lastDate) + ')</span>' : '') + ': <b>' + fmtBig(lq.lastTurnover, lc) + '</b> · ' + fmtBig(lq.lastVolume, '') + ' מניות' + ratioTxt + '</div>' +
        '<div>ממוצע יומי ל-3 חודשים: <b>' + fmtBig(lq.avgTurnover, lc) + '</b> · ' + fmtBig(lq.avgVolume, '') + ' מניות</div>' +
        (lq.meetsMin ? '' : '<div class="neg"><b>⚠️ סחירות נמוכה</b> — מתחת לסף ' + fmtBig(lq.min, lc) + ' ליום, לא מומלץ לסחור</div>');
    } else {
      lqTxt = '<span class="aim-dim">לא זמין למניה זו</span>';
    }

    // 7. enter now?
    var enterNow = en.canEnter
      ? '<b class="pos">✅ כן — ניתנת לכניסה כעת</b>'
      : (v.key === 'wait' ? '<b class="mid">⏳ עדיין לא — במעקב</b>' : '<b class="neg">⛔ לא ניתנת לכניסה כרגע</b>');
    var levelsBlock = '';
    if (en.entry != null) {
      levelsBlock = '<div class="aim-levels">' +
        '<div class="sig-lvl entry"><div class="sig-lvl-label">כניסה</div><div class="sig-lvl-val">' + fmt(en.entry, c) + '</div></div>' +
        '<div class="sig-lvl stop"><div class="sig-lvl-label">סטופ</div><div class="sig-lvl-val">' + fmt(en.stop, c) + '</div></div>' +
        '<div class="sig-lvl tp"><div class="sig-lvl-label">יעד</div><div class="sig-lvl-val">' + fmt(en.target, c) + '</div></div>' +
        '</div><div class="aim-dim aim-lvl-note">' + (en.direction === 'short' ? 'שורט' : 'לונג') + ' · יחס סיכוי/סיכון 1:' + en.rr + (en.setupText ? ' · ' + esc(en.setupText) : '') + '</div>';
    }

    // 8. ETA
    var eta = a.eta || {};
    var etaTxt = '<b>' + esc(eta.text) + '</b>' +
      (eta.basis ? '<div class="aim-dim">' + esc(eta.basis) + '</div>' : '') +
      (eta.kind === 'estimate' ? '<div class="aim-dim">הערכה בלבד — תלויה בהתנהגות השוק.</div>' : '');

    var reasons = (a.reasons || []).slice(0, 4).map(function (r) { return '<li>' + esc(r) + '</li>'; }).join('');
    var q = res.quota || {};
    var symRaw = a.symbol || '';
    _aiCur = res;

    var histNote = '';
    if (res.fromHistory) {
      var hd = new Date(res.fromHistory);
      histNote = '<div class="aim-hist-note">🕘 ניתוח שמור מה-' + hd.getDate() + '.' + (hd.getMonth() + 1) + ' · השעה ' +
        ('0' + hd.getHours()).slice(-2) + ':' + ('0' + hd.getMinutes()).slice(-2) + ' — המחיר והנתונים נכונים לאותו זמן. ' +
        '<button class="aim-hist-btn" data-sym="' + esc(symRaw) + '" onclick="NTSignals.analyzeSymbol(this.getAttribute(\'data-sym\'))">🔄 נתח מחדש</button>' +
        '<span class="aim-dim"> (נספר במכסה אם לא נותח היום)</span></div>';
    }
    var posInr = posInner(a);
    var earnInr = earnCardInner(a);

    return '<div class="aim-head">' +
        '<div><div class="aim-sym">' + esc(dispSym(symRaw)) + '</div><div class="aim-name">' + esc(a.name) + '</div></div>' +
        '<div class="aim-price"><div class="aim-price-v">' + fmt(a.price, c) + '</div><div class="aim-dim">נכון ל-' + heDate(a.lastBar) + '</div></div>' +
      '</div>' + histNote +
      '<div class="aim-verdict ' + esc(v.key) + '">' + esc(v.text) + '</div>' +
      scoreHtml(a) +
      miniChartHtml(a) +
      '<div class="aim-rows">' +
        aiRow(trIcon, 'מגמה ומשכה', trTxt) +
        aiRow('〰️', 'ממוצע נע 30', smaTxt) +
        aiRow('🟢', 'תמיכה חזקה אחרונה', lvl(a.support, 'לא זוהתה תמיכה מתחת למחיר')) +
        aiRow('🔴', 'התנגדות חזקה אחרונה', lvl(a.resistance, 'לא זוהתה התנגדות מעל המחיר')) +
        aiRow('💥', 'פריצה / שבירה', bTxt) +
        aiRow('📅', 'פרסום דוחות', eTxt) +
        aiRow('💵', 'מחזור מסחר', lqTxt) +
        aiRow('🎯', 'ניתנת לכניסה כרגע?', enterNow + levelsBlock) +
        aiRow('⏱️', 'זמן משוער לאיתות כניסה', etaTxt) +
      '</div>' +
      (posInr ? '<div class="aim-card" id="aiPosWrap">' + posInr + '</div>' : '') +
      (earnInr ? '<div class="aim-card" id="aiEarnWrap">' + earnInr + '</div>' : '') +
      similarHtml(a) +
      (reasons ? '<div class="aim-why"><div class="aim-why-title">💡 למה?</div><ul>' + reasons + '</ul></div>' : '') +
      aiNextHtml(q, symRaw) +
      '<div class="aim-foot">' +
        '<button class="sig-btn ghost" onclick="NTSignals.aiCopy()">📋 העתק סיכום</button>' +
        '<button class="sig-btn ghost" onclick="NTSignals.closeAiModal()">סגור</button>' +
      '</div>' +
      '<div class="aim-disc">' + (q.limit == null ? 'ניתוחים ללא הגבלה' : ('נוצלו ' + q.used + ' מתוך ' + q.limit + ' ניתוחים היום')) +
        (res.charged === false && !res.fromHistory ? ' · ניתוח חוזר, לא נספר' : '') + '<br>אינו מהווה ייעוץ השקעות.</div>' +
      '<div class="aim-actions" id="aiActBar">' + actionsInner() + '</div>';
  }

  // ---------- "Add to portfolio" window: shares + price → total value and total profit / loss ----------
  var _tm = null;
  function tmMoney(n, curr, plus) {
    if (n == null || !isFinite(n)) return '--';
    var body = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return '<span dir="ltr">' + (n < 0 ? '−' : (plus ? '+' : '')) + (curr || '') + body + '</span>';
  }
  function tmPx(n, s) {   // a share price as the card shows it; TASE stocks are quoted in agorot (₪ = ÷100)
    if (n == null || !isFinite(n)) return '--';
    return tDiv(s) === 100 ? '<span dir="ltr">' + n.toFixed(2) + ' אג׳</span>' : '<span dir="ltr">' + (s.curr || '') + n.toFixed(2) + '</span>';
  }
  function tmTradeSignal(sym) {
    var sigs = loadSignals().filter(function (x) { return x.sym === sym && !x.planOnly; });
    sigs.sort(function (a, b) { return b.ts - a.ts; });
    return sigs[0] || null;
  }

  function openTradeModal(sym) {
    var s = tmTradeSignal(sym);
    if (!s) return;
    if (loadTrades().some(function (t) { return t.status === 'open' && t.sym === s.sym && t.dir === s.dir; })) {
      alert('כבר קיימת עסקה פתוחה על ' + sym.replace('.TA', '')); return;
    }
    var live = livePrice(s.sym);
    var start = live != null ? live : s.entry;
    _tm = { s: s, live: live, done: false };
    var ov = document.getElementById('ntTradeOv');
    if (!ov) { ov = document.createElement('div'); ov.id = 'ntTradeOv'; document.body.appendChild(ov); ov.onclick = function (e) { if (e.target === ov) tmClose(); }; }
    var unit = tDiv(s) === 100 ? 'אג׳' : (s.curr || '');
    ov.innerHTML = '<div class="tm-box" dir="rtl" role="dialog">' +
      '<div class="tm-head"><span>הוספה לתיק</span><button class="tm-x" onclick="NTSignals.tmClose()" aria-label="סגור">✕</button></div>' +
      '<div class="tm-sym"><b>' + esc(dispSym(s.sym)) + '</b><span class="tr-dir ' + s.dir + '">' + (s.dir === 'long' ? '▲ לונג' : '▼ שורט') + '</span><small>' + esc(s.name) + '</small></div>' +
      '<label class="tm-lbl" for="tmPrice">באיזה מחיר? (מחיר למניה' + (unit ? ', ' + unit : '') + ')</label>' +
      '<div class="tm-inp"><input id="tmPrice" type="number" step="any" min="0" inputmode="decimal" value="' + start.toFixed(2) + '" oninput="NTSignals.tmCalc()"><span class="tm-unit">' + esc(unit) + '</span></div>' +
      '<div class="tm-hint">' +
        '<button type="button" onclick="NTSignals.tmFill(\'entry\')">כניסה מתוכננת ' + tmPx(s.entry, s) + '</button>' +
        (live != null ? '<button type="button" onclick="NTSignals.tmFill(\'live\')">מחיר נוכחי ' + tmPx(live, s) + '</button>' : '') +
      '</div>' +
      '<label class="tm-lbl" for="tmShares">כמה מניות אתה רוצה להכניס?</label>' +
      '<div class="tm-inp"><input id="tmShares" type="number" step="1" min="1" inputmode="numeric" value="1" oninput="NTSignals.tmCalc()"><span class="tm-unit">מניות</span></div>' +
      '<div class="tm-card tm-total"><div class="tm-row"><span>סכום העסקה הכולל</span><b id="tmTotal">--</b></div></div>' +
      '<div class="tm-sect">יציאות</div>' +
      '<div class="tm-card">' +
        '<div class="tm-row"><span>יעד (רווח)</span><b class="pos">' + tmPx(s.tp, s) + '</b></div>' +
        '<div class="tm-row"><span>רווח כולל ביעד</span><b class="pos" id="tmProfit">--</b></div>' +
        '<div class="tm-row sep"><span>סטופ (הפסד)</span><b class="neg">' + tmPx(s.stop, s) + '</b></div>' +
        '<div class="tm-row"><span>הפסד כולל בסטופ</span><b class="neg" id="tmLoss">--</b></div>' +
        '<div class="tm-row sep"><span>יחס סיכוי/סיכון</span><b id="tmRR">--</b></div>' +
      '</div>' +
      '<div class="tm-err" id="tmErr"></div>' +
      '<div class="tm-foot"><button id="tmOk" class="tm-ok" onclick="NTSignals.tmConfirm()">הוסף לתיק</button>' +
      '<button class="tm-cancel" onclick="NTSignals.tmClose()">ביטול</button></div>' +
    '</div>';
    ov.style.display = 'flex';
    tmCalc();
    setTimeout(function () { var el = document.getElementById('tmShares'); if (el) { el.focus(); el.select(); } }, 60);
  }

  function tmRead() {
    var m = _tm; if (!m) return null;
    var price = parseFloat((document.getElementById('tmPrice') || {}).value);
    var shares = parseFloat((document.getElementById('tmShares') || {}).value);
    var err = '';
    if (!isFinite(price) || price <= 0) err = 'הזן מחיר גדול מאפס';
    else if (!isFinite(shares) || shares < 1 || Math.floor(shares) !== shares) err = 'הזן כמות מניות — מספר שלם, לפחות 1';
    return { price: price, shares: shares, err: err };
  }

  function tmCalc() {
    var m = _tm; if (!m || m.done) return;
    var s = m.s, v = tmRead(), div = tDiv(s), sign = s.dir === 'long' ? 1 : -1;
    function set(id, html) { var e = document.getElementById(id); if (e) e.innerHTML = html; }
    var ok = !v.err;
    set('tmErr', v.err);
    var ob = document.getElementById('tmOk'); if (ob) ob.disabled = !ok;
    if (!ok) { set('tmTotal', '--'); set('tmProfit', '--'); set('tmLoss', '--'); set('tmRR', '--'); return; }
    var total = v.shares * v.price / div;
    var profit = (s.tp - v.price) * sign * v.shares / div;
    var loss = (s.stop - v.price) * sign * v.shares / div;
    var pP = (s.tp - v.price) / v.price * 100 * sign, pL = (s.stop - v.price) / v.price * 100 * sign;
    var risk = Math.abs(v.price - s.stop), rew = Math.abs(s.tp - v.price);
    set('tmTotal', tmMoney(total, s.curr));
    set('tmProfit', tmMoney(profit, s.curr, true) + ' <small dir="ltr">(' + (pP >= 0 ? '+' : '−') + Math.abs(pP).toFixed(1) + '%)</small>');
    set('tmLoss', tmMoney(loss, s.curr, true) + ' <small dir="ltr">(' + (pL >= 0 ? '+' : '−') + Math.abs(pL).toFixed(1) + '%)</small>');
    set('tmRR', (profit > 0 && loss < 0 && risk > 0) ? '<span dir="ltr">1:' + (rew / risk).toFixed(1) + '</span>' : '--');
  }

  function tmFill(which) {
    var m = _tm; if (!m || m.done) return;
    var val = which === 'live' ? m.live : m.s.entry;
    var el = document.getElementById('tmPrice');
    if (el && val != null) { el.value = val.toFixed(2); tmCalc(); }
  }

  function tmClose() {
    _tm = null;
    var ov = document.getElementById('ntTradeOv');
    if (ov) { ov.style.display = 'none'; ov.innerHTML = ''; }
  }

  function tmConfirm() {
    var m = _tm; if (!m || m.done) return;
    var s = m.s, v = tmRead();
    if (v.err) { tmCalc(); return; }
    var trades = loadTrades();
    if (trades.some(function (t) { return t.status === 'open' && t.sym === s.sym && t.dir === s.dir; })) { alert('כבר קיימת עסקה פתוחה על ' + s.sym.replace('.TA', '')); tmClose(); return; }
    var risk = Math.abs(v.price - s.stop), rew = Math.abs(s.tp - v.price);
    trades.unshift({
      id: 'tr_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      sym: s.sym, name: s.name, dir: s.dir, curr: s.curr,
      entry: v.price, stop: s.stop, tp: s.tp, rr: '1:' + (risk > 0 ? (rew / risk).toFixed(1) : '2'), shares: v.shares,
      status: 'open', openTs: Date.now(),
      openDate: new Date().toLocaleDateString('he-IL')
    });
    saveTrades(trades);
    m.done = true;
    var ob = document.getElementById('tmOk');
    if (ob) { ob.disabled = true; ob.classList.add('done'); ob.textContent = '✔ נוסף לתיק'; }
    ['tmPrice', 'tmShares'].forEach(function (id) { var e = document.getElementById(id); if (e) e.disabled = true; });
    try { render(); } catch (e) {}          // the signal leaves the signals page right away
    refreshTradePrices(true);
    setTimeout(function () { tmClose(); switchTab('trades'); }, 900);
  }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && _tm && !_tm.done) tmClose(); });

  // ---------- "Edit position" window: increase or decrease the shares of an open trade ----------
  // Increase = bought/added more at a price → new shares + weighted-average entry. Decrease = sold part at a price →
  // the sold part becomes a closed trade (realized P&L, counted in the stats), the rest stays open.
  var _em = null;
  function openEditModal(id) {
    var t = null, all = loadTrades();
    for (var i = 0; i < all.length; i++) { if (all[i].id === id && all[i].status === 'open') { t = all[i]; break; } }
    if (!t) return;
    var live = livePrice(t.sym), start = live != null ? live : t.entry;
    _em = { id: id, mode: 'add', live: live, start: start, done: false };
    var ov = document.getElementById('ntTradeOv');
    if (!ov) { ov = document.createElement('div'); ov.id = 'ntTradeOv'; document.body.appendChild(ov); ov.onclick = function (e) { if (e.target === ov) { if (_tm) tmClose(); else emClose(); } }; }
    var unit = tDiv(t) === 100 ? 'אג׳' : (t.curr || '');
    ov.innerHTML = '<div class="tm-box" dir="rtl" role="dialog">' +
      '<div class="tm-head"><span>עריכת כמות מניות</span><button class="tm-x" onclick="NTSignals.emClose()" aria-label="סגור">✕</button></div>' +
      '<div class="tm-sym"><b>' + esc(dispSym(t.sym)) + '</b><span class="tr-dir ' + t.dir + '">' + (t.dir === 'long' ? '▲ לונג' : '▼ שורט') + '</span><small>' + esc(t.name || '') + '</small></div>' +
      '<div class="tm-card"><div class="tm-row"><span>כמות נוכחית</span><b>' + (t.shares || 1) + ' מניות</b></div>' +
        '<div class="tm-row"><span>מחיר כניסה ממוצע</span><b>' + tmPx(t.entry, t) + '</b></div></div>' +
      '<div class="em-seg"><button type="button" id="emBtnAdd" class="on" onclick="NTSignals.emMode(\'add\')">➕ הגדלת כמות</button>' +
        '<button type="button" id="emBtnSub" onclick="NTSignals.emMode(\'sub\')">➖ הקטנת כמות</button></div>' +
      '<label class="tm-lbl" for="emShares" id="emLblShares">כמה מניות הוספת?</label>' +
      '<div class="tm-inp"><input id="emShares" type="number" step="1" min="1" inputmode="numeric" value="1" oninput="NTSignals.emCalc()"><span class="tm-unit">מניות</span></div>' +
      '<label class="tm-lbl" for="emPrice" id="emLblPrice">באיזה מחיר קנית? (מחיר למניה' + (unit ? ', ' + unit : '') + ')</label>' +
      '<div class="tm-inp"><input id="emPrice" type="number" step="any" min="0" inputmode="decimal" value="' + start.toFixed(2) + '" oninput="NTSignals.emCalc()"><span class="tm-unit">' + esc(unit) + '</span></div>' +
      (live != null ? '<div class="tm-hint"><button type="button" onclick="NTSignals.emFillLive()">מחיר נוכחי ' + tmPx(live, t) + '</button></div>' : '') +
      '<div class="tm-card tm-total" id="emOut"></div>' +
      '<div class="tm-err" id="emErr"></div>' +
      '<div class="tm-foot"><button id="emOk" class="tm-ok" onclick="NTSignals.emConfirm()">עדכן עסקה</button>' +
      '<button class="tm-cancel" onclick="NTSignals.emClose()">ביטול</button></div>' +
    '</div>';
    ov.style.display = 'flex';
    emCalc();
    setTimeout(function () { var el = document.getElementById('emShares'); if (el) { el.focus(); el.select(); } }, 60);
  }
  function emTrade() {
    if (!_em) return null;
    var all = loadTrades();
    for (var i = 0; i < all.length; i++) { if (all[i].id === _em.id && all[i].status === 'open') return all[i]; }
    return null;
  }
  function emMode(m) {
    if (!_em || _em.done) return;
    _em.mode = m;
    var add = m === 'add';
    var a = document.getElementById('emBtnAdd'), b = document.getElementById('emBtnSub');
    if (a) a.classList.toggle('on', add); if (b) b.classList.toggle('on', !add);
    var l1 = document.getElementById('emLblShares'), l2 = document.getElementById('emLblPrice');
    if (l1) l1.textContent = add ? 'כמה מניות הוספת?' : 'כמה מניות מכרת?';
    var t = emTrade(), unit = t ? (tDiv(t) === 100 ? 'אג׳' : (t.curr || '')) : '';
    if (l2) l2.textContent = (add ? 'באיזה מחיר קנית?' : 'באיזה מחיר מכרת?') + ' (מחיר למניה' + (unit ? ', ' + unit : '') + ')';
    var ok = document.getElementById('emOk'); if (ok) ok.textContent = add ? 'עדכן עסקה' : 'עדכן מכירה חלקית';
    emCalc();
  }
  function emFillLive() {
    if (!_em || _em.live == null) return;
    var el = document.getElementById('emPrice'); if (el) { el.value = _em.live.toFixed(2); emCalc(); }
  }
  function emRead() {
    var price = parseFloat((document.getElementById('emPrice') || {}).value);
    var q = parseFloat((document.getElementById('emShares') || {}).value);
    var t = emTrade(), cur = t ? (t.shares || 1) : 0, err = '';
    if (!isFinite(price) || price <= 0) err = 'הזן מחיר גדול מאפס';
    else if (!isFinite(q) || q < 1 || Math.floor(q) !== q) err = 'הזן כמות מניות — מספר שלם, לפחות 1';
    else if (_em && _em.mode === 'sub' && q >= cur) err = 'כדי למכור את כל המניות השתמש ב"סגור עסקה" (אפשר להקטין עד ' + (cur - 1) + ' מניות)';
    return { price: price, q: q, cur: cur, err: err };
  }
  function emCalc() {
    if (!_em || _em.done) return;
    var t = emTrade(); if (!t) { emClose(); return; }
    var v = emRead(), div = tDiv(t), sign = t.dir === 'long' ? 1 : -1;
    function set(id, html) { var e = document.getElementById(id); if (e) e.innerHTML = html; }
    set('emErr', v.err);
    var ob = document.getElementById('emOk'); if (ob) ob.disabled = !!v.err;
    if (v.err) { set('emOut', ''); return; }
    var out;
    if (_em.mode === 'add') {
      var ns = v.cur + v.q, ne = (v.cur * t.entry + v.q * v.price) / ns;
      out = '<div class="tm-row"><span>כמות חדשה</span><b>' + ns + ' מניות</b></div>' +
        '<div class="tm-row"><span>מחיר כניסה ממוצע חדש</span><b>' + tmPx(ne, t) + '</b></div>' +
        '<div class="tm-row sep"><span>שווי העסקה החדש</span><b>' + tmMoney(ns * ne / div, t.curr) + '</b></div>' +
        '<div class="tm-row"><span>רווח כולל ביעד</span><b class="pos">' + tmMoney((t.tp - ne) * sign * ns / div, t.curr, true) + '</b></div>' +
        '<div class="tm-row"><span>הפסד כולל בסטופ</span><b class="neg">' + tmMoney((t.stop - ne) * sign * ns / div, t.curr, true) + '</b></div>';
    } else {
      var pnl = (v.price - t.entry) * sign * v.q / div, pc = (v.price - t.entry) / t.entry * 100 * sign;
      out = '<div class="tm-row"><span>נשארו בעסקה</span><b>' + (v.cur - v.q) + ' מניות</b></div>' +
        '<div class="tm-row"><span>שווי נותר (במחיר הכניסה)</span><b>' + tmMoney((v.cur - v.q) * t.entry / div, t.curr) + '</b></div>' +
        '<div class="tm-row sep"><span>רווח/הפסד ממומש על החלק שנמכר</span><b class="' + (pnl >= 0 ? 'pos' : 'neg') + '">' + tmMoney(pnl, t.curr, true) + ' <small dir="ltr">(' + (pc >= 0 ? '+' : '−') + Math.abs(pc).toFixed(2) + '%)</small></b></div>';
    }
    set('emOut', out);
  }
  function emConfirm() {
    if (!_em || _em.done) return;
    var all = loadTrades(), t = null;
    for (var i = 0; i < all.length; i++) { if (all[i].id === _em.id && all[i].status === 'open') { t = all[i]; break; } }
    if (!t) { emClose(); return; }
    var v = emRead();
    if (v.err) { emCalc(); return; }
    var div = tDiv(t), sign = t.dir === 'long' ? 1 : -1, now = Date.now();
    if (_em.mode === 'add') {
      var ns = v.cur + v.q;
      t.entry = (v.cur * t.entry + v.q * v.price) / ns;
      t.shares = ns;
    } else {
      var pnl = (v.price - t.entry) * sign * v.q / div;
      all.unshift({
        id: 'tr_' + now + '_' + Math.floor(Math.random() * 1000),
        sym: t.sym, name: t.name, dir: t.dir, curr: t.curr, entry: t.entry, stop: t.stop, tp: t.tp, rr: t.rr,
        shares: v.q, status: 'closed', partial: true, openTs: t.openTs, openDate: t.openDate,
        closePrice: v.price, closeTs: now, closeDate: new Date().toLocaleDateString('he-IL'),
        pnl: pnl, pnlV2: true, pnlPct: (v.price - t.entry) / t.entry * 100 * sign
      });
      t.shares = v.cur - v.q;
    }
    t.editedTs = now;
    saveTrades(all);
    _em.done = true;
    var ob = document.getElementById('emOk');
    if (ob) { ob.disabled = true; ob.classList.add('done'); ob.textContent = '✔ העסקה עודכנה'; }
    try { render(); } catch (e) {}
    setTimeout(emClose, 800);
  }
  function emClose() {
    _em = null;
    var ov = document.getElementById('ntTradeOv');
    if (ov && !_tm) { ov.style.display = 'none'; ov.innerHTML = ''; }
  }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && _em && !_em.done) emClose(); });

  function closeTrade(id) {
    var trades = loadTrades();
    var t = null;
    for (var i = 0; i < trades.length; i++) { if (trades[i].id === id) { t = trades[i]; break; } }
    if (!t) return;
    if (!confirm('לסגור את העסקה על ' + t.sym.replace('.TA', '') + '?')) return;
    var live = livePrice(t.sym);
    if (live == null) live = t.entry;
    var pnl = tradePnl(t, live);
    t.status = 'closed';
    t.closePrice = live;
    t.closeTs = Date.now();
    t.closeDate = new Date().toLocaleDateString('he-IL');
    t.pnl = pnl.abs;
    t.pnlV2 = true;   // pnl stored in main currency units (shekels for TASE)
    t.pnlPct = pnl.pct;
    saveTrades(trades);
    render();
  }

  // Open the full chart (analysis) for a symbol from a signal card
  function analyze(sym) {
    // Signals-only users are locked to the feed — don't leave it.
    if (isSignalsLocked()) { try { if (typeof window.ntToast === 'function') window.ntToast('מצב איתותים בלבד'); } catch (e) {} return; }
    setMode('analysis');
    try { if (typeof window.selectSymbol === 'function') window.selectSymbol(sym); } catch (e) {}
  }

  // Back-compat: old favorites toggle maps onto the new chip filter.
  function setFavFilter(on) { filterKey = on ? 'fav' : 'all'; render(); }
  function setFilter(k) { filterKey = k || 'all'; render(); }
  function setSort(v) { sortBy = v || 'newest'; render(); }
  function setMarket(v) { marketFilter = v || 'all'; render(); }
  function setView(v) {
    viewMode = v === 'cards' ? 'cards' : 'list';
    try { localStorage.setItem(VIEW_KEY, viewMode); } catch (e) {}
    render();
  }
  function resetFilters() { filterKey = 'all'; marketFilter = 'all'; textFilter = ''; render(); }
  function onFilterText(v) {
    textFilter = String(v || '');
    var dyn = document.getElementById('sigDyn');
    if (dyn) dyn.innerHTML = renderSigDyn(); else render();
  }
  function toggleRow(key) {
    if (_expanded[key]) delete _expanded[key]; else _expanded[key] = true;
    var dyn = document.getElementById('sigDyn');
    if (dyn) dyn.innerHTML = renderSigDyn(); else render();
  }

  // ---- admin: delete signals from the scanner feed ----
  function purgeLocalSignals(sym, dir) {
    function match(a) {
      if (!a || a.sym !== sym) return false;
      if (!dir) return true;
      var isShort = a.direction === 'short' || a.direction === 'bearish' || a.condition === 'sell_signal';
      return (isShort ? 'short' : 'long') === dir;
    }
    try {
      var sc = loadServerCache();
      if (sc && Array.isArray(sc.data)) {
        sc.data = sc.data.filter(function (a) { return !match(a); });
        localStorage.setItem(SERVER_KEY, JSON.stringify(sc));
      }
    } catch (e) {}
    try {
      var al = JSON.parse(localStorage.getItem(ALERTS_KEY) || '[]');
      al = al.filter(function (a) { return !match(a); });
      localStorage.setItem(ALERTS_KEY, JSON.stringify(al));
    } catch (e) {}
  }
  function adminDeleteRequest(body, done) {
    var token = authToken();
    if (!token) { done(null); return; }   // demo/offline: local only
    fetch(apiBase() + '/api/admin/signals/delete', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }, function () { return { ok: r.ok, d: {} }; }); })
      .then(function (res) { done(res.ok ? null : ((res.d && res.d.error) || 'שגיאה במחיקה')); })
      .catch(function () { done('שגיאת רשת'); });
  }
  function deleteSignal(sym, dir) {
    if (!isAdmin()) return;
    if (!confirm('למחוק את האיתות על ' + (sym || '').replace('.TA', '') + ' (' + (dir === 'long' ? 'לונג' : 'שורט') + ')?')) return;
    adminDeleteRequest({ sym: sym, direction: dir }, function (err) {
      if (err) { alert(err); return; }
      purgeLocalSignals(sym, dir);
      render();
      syncServerSignals(true);
    });
  }
  function clearAllSignals(skipConfirm) {
    if (!isAdmin()) return;
    if (skipConfirm !== true && !confirm('למחוק את כל האיתותים מהסורק? הפעולה חלה על כל המשתמשים.')) return;
    adminDeleteRequest({ all: true }, function (err) {
      if (err) { alert(err); return; }
      try {
        var sc = loadServerCache();
        if (sc) { sc.data = []; sc.total = 0; localStorage.setItem(SERVER_KEY, JSON.stringify(sc)); }
        localStorage.setItem(ALERTS_KEY, '[]');
      } catch (e) {}
      render();
      syncServerSignals(true);
    });
  }

  // "Set alert": the symbol becomes a favorite (plan limit applies) and the alert is armed on this signal.
  // The button turns into a green ✔ "התראה פעילה"; when the entry is confirmed the card shows the trigger box.
  function setAlert(sym, dir) {
    if (!isFav(sym)) {
      var f = loadFavs();
      if (f.length >= favCap()) {
        openUpgrade(favLimitMsg());
        return;
      }
      f.push(sym); saveFavs(f);
    }
    dir = dir === 'short' ? 'short' : 'long';
    var m = loadSigAlerts(), k = alertKey(sym, dir);
    if (!m[k]) { m[k] = { ts: Date.now(), trig: null }; saveSigAlerts(m); }
    render();
  }

  // Cancel an armed (or already triggered) alert on this signal card. The symbol stays in the favorites.
  function cancelAlert(sym, dir) {
    dir = dir === 'short' ? 'short' : 'long';
    var m = loadSigAlerts(), k = alertKey(sym, dir);
    if (!m[k]) return;
    delete m[k];
    saveSigAlerts(m);
    render();
  }

  // The alert control on a signal card: 🔔 button → ✔ "התראה פעילה" (+ ✕ cancel) → green ✔ trigger box (+ ✕ cancel).
  function alertBlock(s) {
    var a = loadSigAlerts()[alertKey(s.sym, s.dir)];
    var sym = esc(dispSym(s.sym));
    var cancel = 'event.stopPropagation();NTSignals.cancelAlert(\'' + s.sym + '\',\'' + s.dir + '\')';
    if (a && a.trig) {
      return '<div class="al-trig" role="status">' +
        '<span class="al-trig-ic">✔</span>' +
        '<div class="al-trig-txt"><b>' + sym + '</b><span>עכשיו אפשר להיכנס ל' + (s.dir === 'short' ? 'שורט' : 'לונג') + ' — כניסה ' + fmt(a.trig.price, s.curr) + '</span></div>' +
        '<button type="button" class="al-cancel al-cancel-x" title="בטל התראה" aria-label="בטל התראה" onclick="' + cancel + '">✕</button>' +
      '</div>';
    }
    if (a) {
      return '<button class="sig-btn ghost al-on" disabled><span class="al-ok">✔</span> התראה פעילה</button>' +
        '<button type="button" class="sig-btn ghost al-cancel" title="בטל את ההתראה" onclick="' + cancel + '">✕ בטל התראה</button>';
    }
    return '<button class="sig-btn ghost" onclick="event.stopPropagation();NTSignals.setAlert(\'' + s.sym + '\',\'' + s.dir + '\')">🔔 קבע התראה</button>';
  }

  function show() { setMode('signals'); }
  function hide() { if (isSignalsLocked()) return; setMode('analysis'); }

  function setMode(mode) {
    // Prevent signals-only users from switching into analysis.
    if (mode === 'analysis' && isSignalsLocked()) mode = 'signals';
    localStorage.setItem(MODE_KEY, mode);
    var feed = document.getElementById('signalFeed');
    if (!feed) return;
    // Admins move freely: keep the body mode classes in sync so the mode-analysis
    // CSS (which hides the feed with !important) never blocks opening it, while the
    // in-feed mode toggle stays visible so they can switch back to the site.
    if (isAdmin()) {
      if (mode === 'signals') {
        document.body.classList.remove('mode-analysis');
        document.body.classList.remove('mode-signals');
      } else {
        document.body.classList.add('mode-analysis');
        document.body.classList.remove('mode-signals');
      }
      document.body.classList.add('mode-admin');
    }
    // update toggle buttons
    var btns = document.querySelectorAll('#signalFeed .sf-mode');
    btns.forEach(function (b, idx) { b.classList.toggle('active', (idx === 0) === (mode === 'signals')); });
    if (mode === 'signals') {
      feed.style.display = 'flex';
      render();
      startAutoRefresh();
      try { checkExits(); } catch (e) {}
    } else {
      feed.style.display = 'none';
      stopAutoRefresh();
    }
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    syncServerSignals(true); // pull the authoritative feed immediately
    refreshTimer = setInterval(function () {
      if (document.hidden) return;   // background tab: no polling (visibilitychange re-syncs on return)
      var feed = document.getElementById('signalFeed');
      if (feed && feed.style.display !== 'none') { syncServerSignals(); render(); refreshTradePrices(); usPull(); autoPoll(); }
    }, 30000);
  }
  function stopAutoRefresh() { if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; } }

  // Called after the app is logged-in and ready
  function onAppReady() {
    startRemChecks();
    syncServerSignals(true); // fetch the server feed as soon as we're logged in
    usPull(true);            // portfolio, favorites and alerts follow the account across devices
    try { pushSync(!pushOff()).then(function () { try { render(); } catch (e) {} }); } catch (e) {}   // re-register this device for push when permission was already granted
    try {
      var qt = new URLSearchParams(location.search).get('tab');
      if (qt === 'signals' || qt === 'trades') { setTimeout(function () { try { show(); switchTab(qt); } catch (er) {} }, 400); }
    } catch (e) {}
    // Watch every 90 s while the tab is VISIBLE: signals from the server + open trades vs live price → exit alerts.
    if (!window.__ntSigBg) {
      window.__ntSigBg = setInterval(function () {
        if (document.hidden) return;
        try { usPull(); } catch (e) {}
        try { syncServerSignals(); } catch (e) {}
        try { refreshTradePrices(true); } catch (e) {}
        try { checkExits(); } catch (e) {}
      }, 90 * 1000);
    }
    // Admins default to the regular (analysis) site — they are not signal-locked.
    if (isAdmin()) { setMode('analysis'); return; }
    var plan = localStorage.getItem(PLAN_KEY);
    // Analysis users never see the feed; signals users are shown it.
    if (plan === 'analysis') { setMode('analysis'); return; }
    if (plan === 'signals')  { setMode('signals');  return; }
    // No explicit plan (legacy): fall back to last view, default to signals.
    var mode = localStorage.getItem(MODE_KEY) || 'signals';
    setMode(mode);
  }

  // Safety net: a signals-only user must never remain on the regular site (e.g. after the
  // mobile browser restores the page, or something hides the feed).
  function enforceLock() {
    try {
      if (!authToken() || !isSignalsLocked()) return;
      var feed = document.getElementById('signalFeed');
      if (feed && feed.style.display === 'none') setMode('signals');
    } catch (e) {}
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) enforceLock(); });
  window.addEventListener('pageshow', enforceLock);
  window.addEventListener('focus', enforceLock);

  function scrollBody(dir) {
    var sb = document.getElementById('sfBody');
    if (!sb) return;
    var top = dir < 0 ? 0 : sb.scrollHeight;
    try { sb.scrollTo({ top: top, behavior: 'smooth' }); } catch (e) { sb.scrollTop = top; }
  }

  window.NTSignals = {
    onAppReady: onAppReady,
    show: show, hide: hide, setMode: setMode,
    switchTab: switchTab, openTradeModal: openTradeModal, tmCalc: tmCalc, tmFill: tmFill, tmConfirm: tmConfirm, tmClose: tmClose, closeTrade: closeTrade, toggleTradeChart: toggleTradeChart, syncNow: syncNow,
    openEditModal: openEditModal, emMode: emMode, emCalc: emCalc, emFillLive: emFillLive, emConfirm: emConfirm, emClose: emClose,
    cancelAlert: cancelAlert, pushBellClick: pushBellClick, pushEnable: pushEnable, pushDisable: pushDisable, pushTest: pushTest, tfToggleOpen: tfToggleOpen, tfToggle: tfToggle, tfAll: tfAll, tfClear: tfClear,
    amSelect: amSelect, scrollBody: scrollBody, toggleExplain: toggleExplain, autoFreeze: autoFreeze, autoReset: autoReset, autoSummaryTest: autoSummaryTest, autoMore: autoMore,
    riskCalc: riskCalc, toggleDisc: toggleDisc,
    aiSuggest: aiSuggest, aiKey: aiKey, aiPick: aiPick, aiNext: aiNext, aiSugHideLater: aiSugHideLater,
    analyze: analyze, render: render,
    toggleFav: toggleFav, setFavFilter: setFavFilter, setAlert: setAlert,
    setFilter: setFilter, setSort: setSort, setMarket: setMarket, setView: setView,
    resetFilters: resetFilters, onFilterText: onFilterText, toggleRow: toggleRow,
    deleteSignal: deleteSignal, clearAllSignals: clearAllSignals, isAdmin: isAdmin,
    analyzeSymbol: analyzeSymbol, analyzeFromInput: analyzeFromInput, closeAiModal: closeAiModal,
    aiSetEntryAlert: aiSetEntryAlert, aiToggleWatch: aiToggleWatch, aiShare: aiShare, aiCopy: aiCopy,
    aiSavePort: aiSavePort, aiEditPort: aiEditPort, aiSetRisk: aiSetRisk, aiGoRisk: aiGoRisk,
    aiToggleRemind: aiToggleRemind, aiRemoveRemind: aiRemoveRemind, aiNotifPerm: requestNotifPerm, aiOpenHist: aiOpenHist,
    syncServerSignals: syncServerSignals,
    checkExits: checkExits, exitDismiss: exitDismiss, exitGo: exitGo,
    signalsFor: function (sym) { return loadSignals().filter(function (s) { return s.sym === sym; }); },
    toggleUserMenu: toggleUserMenu,
    openUpgrade: function (ctx) { openUpgrade(ctx); }
  };
})();
