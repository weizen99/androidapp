/*!
 * zen_sync.js  v1.0.1  (2026-12-13)  P0-B：換代號未帶名稱時清空舊名稱，杜絕名稱殘留
 * zen_sync.js  v1.0.0  (2026-12-12)
 * Zen AI 戰情室 —— F1 全域標的同步 + F2 資料健康燈號
 * ------------------------------------------------------------------
 * 設計原則：
 *   1. 無依賴、單檔、UTF-8；任何戰情頁只要 <script src="zen_sync.js"> 即可。
 *   2. 不改各頁既有查詢格式（DataService2.aspx / pwd 2157 原封不動）。
 *   3. 三層同步：URL ?symbol= ➔ localStorage('zen_active_symbol') ➔ 預設 2330。
 *   4. 跨分頁：BroadcastChannel('zen_symbol_bus') + storage 事件（2 秒內）。
 *   5. 向後相容：同步讀寫舊 key zen_selected_stock / 舊 bus zen_stock_sync，
 *      第三戰情室（v3）原本的廣播不會被破壞。
 *   6. F2：fetch 15 秒 AbortController、錯誤卡（類型/時間/原因/重試）、
 *      綠黃紅健康燈、模擬演練浮水印、v4 健康總覽 + Pipeline 五節點。
 * ------------------------------------------------------------------
 * 對外 API（window.ZenSync）：
 *   init(opts)                  opts={module,badge,health,timeout,asOf,status}
 *   get()                       回傳目前狀態複本
 *   setSymbol(code,name,opts)   opts={silent,fromUser,source,force}
 *   onChange(fn)                回傳 unsubscribe；fn(state, reason)
 *                               reason: init|local|remote|url|same
 *   setAsOf(asOf,status)        頁面查到資料後回報基準日/狀態
 *   health(o)                   {level:'green|yellow|red', txt, lag}
 *   fetchJSON(url,opts,ms)      自帶 timeout 的 JSON fetch
 *   guard(promise,opts)         失敗時顯示錯誤卡（可指定容器）
 *   setSimulation(on,note)      模擬演練：橫幅＋浮水印＋建議欄改「—（模擬）」
 *   mountDashboard(opts)        v4 用：彙整卡片燈號＋Pipeline 五節點＋標題紅燈
 *   version
 */
(function (global) {
  'use strict';

  if (global.ZenSync) return;

  var VERSION = '1.0.1';
  var KEY = 'zen_active_symbol';
  var RECENT_KEY = 'zen_recent_symbols';
  var LEGACY_KEY = 'zen_selected_stock';
  var LEGACY_TICK = 'zen_stock_tick';
  var BUS = 'zen_symbol_bus';
  var LEGACY_BUS = 'zen_stock_sync';
  var DEFAULT_SYMBOL = '2330';
  var MAX_RECENT = 10;

  var state = {
    symbol: DEFAULT_SYMBOL,
    name: '',
    as_of_date: '',
    status: '',
    source_module: '',
    updated_at: ''
  };
  var isDefault = true;
  var listeners = [];
  var cfg = { module: '', badge: true, health: true, timeout: 15000 };
  var inited = false;
  var ch = null, legacyCh = null;
  var barEl = null, menuEl = null, healthEl = null, floatHealthEl = null;
  var errEl = null, lastFail = null;
  var simBanner = null, simMark = null, simObserver = null;
  var dashboardTimer = null;

  /* ================= 小工具 ================= */
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function nowStamp() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function todayInt() {
    var d = new Date();
    return +(d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()));
  }
  function isWeekend(d) { var w = d.getDay(); return w === 0 || w === 6; }
  function normalizeSym(s) {
    return String(s == null ? '' : s).trim().replace(/[^0-9A-Za-z]/g, '').slice(0, 8);
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  /* 計算 as-of 到「今天」之間還有幾個交易日（週末不計）。
     週六看週五資料 → 0（最新）；週一看上週五 → 0；落後 1 個交易日 → 1。 */
  function tradingLag(asOf) {
    var s = String(asOf == null ? '' : asOf).replace(/\D/g, '');
    if (s.length !== 8) return null;
    var a = new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
    if (isNaN(a.getTime())) return null;
    a.setHours(0, 0, 0, 0);
    var t = new Date(); t.setHours(0, 0, 0, 0);
    if (a >= t) return 0;
    var n = 0, cur = new Date(a);
    while (cur < t) {
      cur.setDate(cur.getDate() + 1);
      if (!isWeekend(cur)) n++;
    }
    return n;
  }

  /* ================= 狀態讀寫 ================= */
  function persist() {
    var payload = {
      symbol: state.symbol, name: state.name, as_of_date: state.as_of_date,
      status: state.status, source_module: state.source_module, updated_at: state.updated_at
    };
    try {
      var old = localStorage.getItem(KEY);
      var next = JSON.stringify(payload);
      if (old !== next) localStorage.setItem(KEY, next);
    } catch (e) { }
    /* 舊版（v3）相容：zen_selected_stock / zen_stock_tick */
    try {
      if (localStorage.getItem(LEGACY_KEY) !== state.symbol) localStorage.setItem(LEGACY_KEY, state.symbol);
      localStorage.setItem(LEGACY_TICK, String(Date.now()));
    } catch (e) { }
  }

  function readStored() {
    try {
      var raw = localStorage.getItem(KEY);
      if (raw) {
        if (raw.charAt(0) === '{') {
          var o = JSON.parse(raw);
          if (o && o.symbol) return o;
        } else {
          var s = normalizeSym(raw);
          if (s) return { symbol: s, name: '', as_of_date: '', updated_at: '' };
        }
      }
    } catch (e) { }
    try {
      var leg = normalizeSym(localStorage.getItem(LEGACY_KEY));
      if (leg) return { symbol: leg, name: '', as_of_date: '', updated_at: '' };
    } catch (e) { }
    return null;
  }

  function readUrlSymbol() {
    try {
      var u = new URL(global.location.href);
      var s = u.searchParams.get('symbol') || u.searchParams.get('code') || u.searchParams.get('stock');
      if (s) return normalizeSym(s);
      var h = (u.hash || '').replace(/^#/, '');
      if (/^[0-9A-Za-z]{4,8}$/.test(h)) return normalizeSym(h);
    } catch (e) { }
    return '';
  }

  function getRecent() {
    try {
      var a = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }
  function pushRecent(code, name) {
    if (!code) return;
    var a = getRecent().filter(function (x) { return String(x.c) !== String(code); });
    a.unshift({ c: String(code), n: String(name || ''), t: nowStamp() });
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(a.slice(0, MAX_RECENT))); } catch (e) { }
    renderMenu();
  }

  /* ================= 廣播 / 同步 ================= */
  function broadcast() {
    var msg = {
      type: 'symbol', symbol: state.symbol, name: state.name,
      as_of_date: state.as_of_date, status: state.status,
      source_module: state.source_module, updated_at: state.updated_at
    };
    if (ch) { try { ch.postMessage(msg); } catch (e) { } }
    /* 不主動 post 舊 bus，避免 v3 舊監聽造成回音循環；
       舊分頁靠 localStorage 的 zen_selected_stock + storage 事件同步。 */
  }

  function emit(reason) {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](snapshot(), reason); } catch (e) { if (global.console) console.warn('[ZenSync] listener error', e); }
    }
  }

  function snapshot() {
    return {
      symbol: state.symbol, name: state.name, as_of_date: state.as_of_date,
      status: state.status, source_module: state.source_module,
      updated_at: state.updated_at, isDefault: isDefault
    };
  }

  function setSymbol(sym, name, opts) {
    opts = opts || {};
    sym = normalizeSym(sym);
    if (!sym) return false;
    var nm = String(name == null ? '' : name).trim();
    var changed = (sym !== state.symbol) || (!!nm && nm !== state.name);

    if (!changed && !opts.force) {
      if (!opts.silent) emit('same');
      return false;
    }
    var symbolChanged = (sym !== state.symbol);
    state.symbol = sym;
    /* P0-B 原子同步：換代號時名稱必須同源更新；未帶名稱就清空，
       禁止殘留上一檔名稱（例：1323 聯發科）。同代號補名稱才保留。 */
    if (nm) state.name = nm;
    else if (symbolChanged) state.name = '';
    state.source_module = opts.source || cfg.module || '';
    state.updated_at = nowStamp();
    isDefault = (sym === DEFAULT_SYMBOL) && !opts.fromUser;

    persist();
    pushRecent(sym, state.name);
    broadcast();
    renderAll();
    if (!opts.silent) emit(opts.fromUser ? 'local' : 'local');
    return true;
  }

  function applyRemote(d) {
    if (!d) return;
    var sym = normalizeSym(d.symbol || d.code);
    if (!sym || sym === state.symbol) {
      /* 代號相同但可能帶回名稱／基準日，補上但不重複觸發 */
      if (sym === state.symbol) {
        /* 同代號帶回不同名稱時以新名稱為準，修正舊殘留名稱 */
        if (d.name && d.name !== state.name) { state.name = d.name; persist(); renderAll(); }
        if (d.as_of_date && !state.as_of_date) { state.as_of_date = String(d.as_of_date); renderAll(); }
      }
      return;
    }
    state.symbol = sym;
    state.name = String(d.name || '');
    state.as_of_date = String(d.as_of_date || '');
    state.status = String(d.status || '');
    state.source_module = String(d.source_module || '');
    state.updated_at = String(d.updated_at || nowStamp());
    isDefault = false;
    pushRecent(sym, state.name);
    renderAll();
    emit('remote');
  }

  /* ================= 健康燈 ================= */
  function healthOf(o) {
    o = o || {};
    var st = String(o.status || state.status || '').toLowerCase();
    var asOf = o.as_of_date || state.as_of_date;
    if (o.sim || st === 'sim' || st === '模擬') return { level: 'red', txt: '模擬' };
    if (st === 'error' || st === 'fail' || st === 'timeout') return { level: 'red', txt: '錯誤' };
    var lag = tradingLag(asOf);
    if (lag === null) return { level: 'yellow', txt: '未回報', lag: null };
    if (lag <= 0) return { level: 'green', txt: o.status || state.status || '即時', lag: lag };
    if (lag === 1) return { level: 'yellow', txt: '落後 1 日', lag: lag };
    return { level: 'red', txt: '落後 ' + lag + ' 日', lag: lag };
  }
  var HCOLOR = { green: '#4ade80', yellow: '#fbbf24', red: '#f87171' };
  var HLABEL = { green: '🟢', yellow: '🟡', red: '🔴' };

  /* ================= 樣式 ================= */
  function installStyles() {
    if (document.getElementById('zen-sync-css')) return;
    var css = [
      '#zen-sync-bar{position:sticky;top:0;z-index:9990;display:flex;align-items:center;gap:10px;flex-wrap:wrap;',
      'background:linear-gradient(90deg,#0b1420,#132033 60%,#0b1420);border:1px solid #243247;border-radius:10px;',
      'margin:0 0 10px;padding:7px 12px;font:12px/1.45 "Segoe UI","Microsoft JhengHei",sans-serif;color:#cbd5e1;',
      'box-shadow:0 4px 18px rgba(0,0,0,.45)}',
      '#zen-sync-bar .zs-lb{color:#7f8ea3;font-size:11px;letter-spacing:.04em}',
      '#zen-sync-bar .zs-sym{background:#0f2238;border:1px solid #2f4460;color:#7dd3fc;font:700 13px/1 "Consolas",monospace;',
      'padding:5px 9px;border-radius:7px;cursor:pointer;display:inline-flex;align-items:center;gap:6px}',
      '#zen-sync-bar .zs-sym:hover{border-color:#38bdf8;background:#12304f}',
      '#zen-sync-bar .zs-nm{color:#e2e8f0;font-weight:700;font-size:12px;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#zen-sync-bar .zs-sep{color:#334155}',
      '#zen-sync-bar .zs-meta{color:#7f8ea3;font-size:11px}',
      '#zen-sync-bar .zs-meta b{color:#e2e8f0;font-family:"Consolas",monospace;font-weight:700}',
      '#zen-sync-bar .zs-def{font-size:10px;color:#fbbf24;border:1px solid rgba(251,191,36,.35);border-radius:999px;padding:1px 7px}',
      '#zen-sync-bar .zs-right{margin-left:auto;display:flex;align-items:center;gap:8px}',
      '#zen-sync-bar .zs-h{display:inline-flex;align-items:center;gap:6px;font-size:11px;padding:3px 9px;border-radius:999px;border:1px solid}',
      '#zen-sync-bar .zs-h i{width:8px;height:8px;border-radius:50%;display:inline-block;box-shadow:0 0 8px currentColor}',
      '.zs-h-g{color:#86efac;border-color:rgba(74,222,128,.35);background:rgba(74,222,128,.07)}',
      '.zs-h-y{color:#fcd34d;border-color:rgba(251,191,36,.35);background:rgba(251,191,36,.07)}',
      '.zs-h-r{color:#fca5a5;border-color:rgba(248,113,113,.4);background:rgba(248,113,113,.08)}',
      '#zen-sync-menu{position:absolute;top:100%;left:0;margin-top:4px;min-width:250px;background:#0d1727;border:1px solid #2f4460;',
      'border-radius:10px;box-shadow:0 16px 40px rgba(0,0,0,.6);padding:6px;display:none;z-index:10000;max-height:340px;overflow:auto}',
      '#zen-sync-menu.open{display:block}',
      '#zen-sync-menu .zs-mi{display:flex;justify-content:space-between;gap:10px;padding:6px 8px;border-radius:7px;cursor:pointer;font-size:12px;color:#cbd5e1}',
      '#zen-sync-menu .zs-mi:hover{background:#16304c;color:#fff}',
      '#zen-sync-menu .zs-mi b{font-family:"Consolas",monospace;color:#7dd3fc}',
      '#zen-sync-menu .zs-mi span{color:#7f8ea3;font-size:11px}',
      '#zen-health-float{position:fixed;top:8px;right:12px;z-index:9995;display:inline-flex;align-items:center;gap:6px;',
      'background:rgba(8,13,24,.92);border:1px solid #243247;border-radius:999px;padding:5px 11px;font:11px/1.4 "Segoe UI","Microsoft JhengHei",sans-serif;color:#cbd5e1;box-shadow:0 6px 20px rgba(0,0,0,.5)}',
      '#zen-health-float i{width:8px;height:8px;border-radius:50%;display:inline-block}',
      '#zen-err-card{position:fixed;right:16px;bottom:16px;width:350px;max-width:calc(100vw - 32px);z-index:10050;',
      'background:linear-gradient(160deg,#2a1218,#1a0d12);border:1px solid #f87171;border-radius:12px;padding:14px 16px;',
      'font:12px/1.55 "Segoe UI","Microsoft JhengHei",sans-serif;color:#fecaca;box-shadow:0 18px 50px rgba(0,0,0,.7)}',
      '#zen-err-card h4{margin:0 0 6px;font-size:13px;color:#fca5a5;display:flex;align-items:center;gap:6px}',
      '#zen-err-card .zs-err-row{color:#fca5a5;opacity:.85;font-size:11px;margin:2px 0}',
      '#zen-err-card .zs-err-row b{color:#fff;font-weight:600}',
      '#zen-err-card .zs-err-act{display:flex;gap:8px;margin-top:10px}',
      '#zen-err-card button{cursor:pointer;border-radius:7px;padding:5px 12px;font-size:11px;font-weight:700;border:1px solid}',
      '#zen-err-card .zs-retry{background:#f87171;border-color:#f87171;color:#1a0d12}',
      '#zen-err-card .zs-close{background:transparent;border-color:#7f1d1d;color:#fca5a5}',
      '#zen-sim-banner{position:fixed;top:0;left:0;right:0;z-index:10060;background:#fbbf24;color:#111827;text-align:center;',
      'font:800 12px/1.4 "Segoe UI","Microsoft JhengHei",sans-serif;padding:5px 10px;letter-spacing:.06em;box-shadow:0 2px 12px rgba(0,0,0,.4)}',
      '#zen-sim-mark{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:9998;',
      'font:900 8vw/1 "Segoe UI","Microsoft JhengHei",sans-serif;color:rgba(251,191,36,.09);transform:rotate(-18deg);letter-spacing:.12em;white-space:nowrap}',
      '#zen-health-overview{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 14px;padding:10px 14px;',
      'background:rgba(8,13,24,.6);border:1px solid #243247;border-radius:12px;font:12px/1.5 "Segoe UI","Microsoft JhengHei",sans-serif;color:#cbd5e1}',
      '#zen-health-overview .zd-t{font-weight:800;color:#e2e8f0;margin-right:4px}',
      '#zen-health-overview .zd-pill{display:inline-flex;align-items:center;gap:5px;border:1px solid #2f4460;border-radius:999px;padding:3px 9px;font-size:11px}',
      '#zen-health-overview .zd-pill i{width:7px;height:7px;border-radius:50%;display:inline-block}',
      '#zen-health-overview .zd-node{display:inline-flex;align-items:center;gap:5px;background:#0b1420;border:1px solid #243247;border-radius:8px;padding:3px 8px;font-size:11px;font-family:"Consolas",monospace}',
      '#zen-health-overview .zd-note{margin-left:auto;color:#7f8ea3;font-size:11px}',
      '.hd.zen-alert{border-color:#f87171 !important;box-shadow:0 0 0 1px #f87171,0 12px 40px rgba(248,113,113,.35) !important}',
      '.hd.zen-alert h1{background:linear-gradient(90deg,#fca5a5,#f87171) !important;-webkit-background-clip:text !important;background-clip:text !important}',
      '.hd.zen-alert::after{background:linear-gradient(90deg,#f87171,#fbbf24,#f87171) !important}'
    ].join('');
    var st = document.createElement('style');
    st.id = 'zen-sync-css';
    st.textContent = css;
    document.head.appendChild(st);
  }

  /* ================= 頁首徽章 ================= */
  function mountBar() {
    if (barEl || !document.body) return;
    barEl = document.createElement('div');
    barEl.id = 'zen-sync-bar';
    barEl.innerHTML =
      '<span class="zs-lb">目前標的</span>' +
      '<span style="position:relative">' +
      '<button type="button" class="zs-sym" id="zs-sym-btn" title="點擊切換（最近 10 檔）">' +
      '<span id="zs-code">' + esc(state.symbol) + '</span><span class="zs-nm" id="zs-name"></span><span style="color:#64748b">▾</span></button>' +
      '<div id="zen-sync-menu"></div></span>' +
      '<span class="zs-sep">｜</span>' +
      '<span class="zs-meta">資料基準日 <b id="zs-date">—</b></span>' +
      '<span class="zs-sep">｜</span>' +
      '<span class="zs-meta">資料狀態 <b id="zs-status">—</b></span>' +
      '<span class="zs-def" id="zs-def" style="display:none">預設標的</span>' +
      '<span class="zs-right"><span class="zs-h zs-h-y" id="zs-health"><i></i><span>—</span></span></span>';
    document.body.insertBefore(barEl, document.body.firstChild);
    menuEl = document.getElementById('zen-sync-menu');
    document.getElementById('zs-sym-btn').addEventListener('click', function (e) {
      e.stopPropagation();
      menuEl.classList.toggle('open');
    });
    document.addEventListener('click', function () { if (menuEl) menuEl.classList.remove('open'); });
    renderMenu();
  }

  function mountHealthOnly() {
    if (floatHealthEl || !document.body) return;
    floatHealthEl = document.createElement('div');
    floatHealthEl.id = 'zen-health-float';
    floatHealthEl.innerHTML = '<i></i><span>—</span>';
    document.body.appendChild(floatHealthEl);
  }

  function renderMenu() {
    if (!menuEl) return;
    var a = getRecent();
    var html = '<div class="zs-mi" style="cursor:default;color:#7f8ea3;font-size:10px;letter-spacing:.08em">最近切換（最多 10 檔）</div>';
    if (!a.length) html += '<div class="zs-mi" style="cursor:default;color:#475569">尚無紀錄</div>';
    a.forEach(function (x) {
      html += '<div class="zs-mi" data-pick="' + esc(x.c) + '" data-name="' + esc(x.n || '') + '">' +
        '<b>' + esc(x.c) + '</b><span>' + esc(x.n || '—') + '</span></div>';
    });
    menuEl.innerHTML = html;
    menuEl.querySelectorAll('[data-pick]').forEach(function (el) {
      el.addEventListener('click', function () {
        setSymbol(el.getAttribute('data-pick'), el.getAttribute('data-name'), { fromUser: true, source: 'menu' });
        menuEl.classList.remove('open');
      });
    });
  }

  function renderAll() {
    var h = healthOf();
    if (barEl) {
      var c = document.getElementById('zs-code');
      var n = document.getElementById('zs-name');
      var d = document.getElementById('zs-date');
      var s = document.getElementById('zs-status');
      var def = document.getElementById('zs-def');
      var hb = document.getElementById('zs-health');
      if (c) c.textContent = state.symbol;
      if (n) n.textContent = state.name || '';
      if (d) d.textContent = state.as_of_date || '—';
      if (s) s.textContent = state.status || '—';
      if (def) def.style.display = isDefault ? '' : 'none';
      if (hb) {
        hb.className = 'zs-h zs-h-' + h.level.charAt(0);
        hb.innerHTML = '<i style="background:' + HCOLOR[h.level] + '"></i><span>' + HLABEL[h.level] + ' ' + esc(h.txt) + '</span>';
      }
    }
    if (floatHealthEl) {
      floatHealthEl.innerHTML = '<i style="background:' + HCOLOR[h.level] + ';box-shadow:0 0 8px ' + HCOLOR[h.level] + '"></i>' +
        '<span>' + HLABEL[h.level] + ' ' + esc(h.txt) + (state.as_of_date ? '｜' + esc(state.as_of_date) : '') + '</span>';
    }
    try { document.body.setAttribute('data-zen-symbol', state.symbol); } catch (e) { }
    renderMenu();
  }

  /* ================= F2：fetch timeout / 錯誤卡 ================= */
  function shouldReport(url) {
    var u = String(url || '');
    return /DataService2|\.aspx|\/api\/|pipeline_health|summary\.json/i.test(u);
  }

  function showErrorCard(err, url) {
    if (!document.body) return;
    if (!errEl) {
      errEl = document.createElement('div');
      errEl.id = 'zen-err-card';
      document.body.appendChild(errEl);
    }
    var type = err && err.zenType ? err.zenType : (err && err.name === 'AbortError' ? 'timeout' : 'network');
    var typeTxt = { timeout: '請求逾時（15 秒）', network: '網路／連線失敗', http: '伺服器回應錯誤', parse: '資料解析失敗' }[type] || '未知錯誤';
    var cause = {
      timeout: 'API 無回應或 SQL 查詢過久；可能資料庫忙碌、連線中斷。',
      network: 'IIS／DataService2 未啟動、憑證或網路不通。',
      http: 'API 回傳非 200；請確認站台與權限（pwd 2157）。',
      parse: '回傳格式不是預期 JSON；可能為錯誤頁或空資料。'
    }[type] || '請看 console 或伺服器 log。';
    var short = String(url || '').replace(/^https?:\/\/[^/]+/i, '').slice(0, 80);
    errEl.innerHTML =
      '<h4>⚠ 資料載入失敗</h4>' +
      '<div class="zs-err-row">類型：<b>' + esc(typeTxt) + '</b></div>' +
      '<div class="zs-err-row">時間：<b>' + esc(nowStamp()) + '</b></div>' +
      (short ? '<div class="zs-err-row">來源：<b>' + esc(short) + '</b></div>' : '') +
      '<div class="zs-err-row">可能原因：' + esc(cause) + '</div>' +
      (err && err.message ? '<div class="zs-err-row">訊息：' + esc(String(err.message).slice(0, 120)) + '</div>' : '') +
      '<div class="zs-err-act"><button type="button" class="zs-retry">↻ 重試</button>' +
      '<button type="button" class="zs-close">關閉</button></div>';
    errEl.querySelector('.zs-close').onclick = function () { errEl.style.display = 'none'; };
    errEl.querySelector('.zs-retry').onclick = retryLast;
    errEl.style.display = '';
  }

  function retryLast() {
    if (!lastFail) return;
    if (errEl) errEl.style.display = 'none';
    if (lastFail.jq) {
      try { global.jQuery.ajax(lastFail.jq); } catch (e) { }
      return;
    }
    try {
      var p = global.fetch(lastFail.input, lastFail.init);
      if (p && p.catch) p.catch(function () { });
    } catch (e) { }
  }

  function installFetch() {
    if (global.fetch && !global.fetch.__zenWrapped) {
      var orig = global.fetch.bind(global);
      var wrapped = function (input, init) {
        init = init || {};
        if (init.signal) return orig(input, init);      /* 呼叫端自己控 timeout，尊重 */
        var ctrl = new AbortController();
        var to = setTimeout(function () { try { ctrl.abort(); } catch (e) { } }, cfg.timeout);
        var opts = {};
        for (var k in init) if (Object.prototype.hasOwnProperty.call(init, k)) opts[k] = init[k];
        opts.signal = ctrl.signal;
        var p;
        try { p = orig(input, opts); } catch (e) { clearTimeout(to); throw e; }
        return p.then(function (r) {
          clearTimeout(to);
          if (!r.ok) {
            var he = new Error('HTTP ' + r.status);
            he.zenType = 'http';
            if (shouldReport(input)) { lastFail = { input: input, init: init }; showErrorCard(he, input); }
            throw he;
          }
          return r;
        }, function (err) {
          clearTimeout(to);
          if (err && err.name === 'AbortError') err.zenType = 'timeout';
          else if (!err.zenType) err.zenType = 'network';
          if (shouldReport(input)) { lastFail = { input: input, init: init }; showErrorCard(err, input); }
          throw err;
        });
      };
      wrapped.__zenWrapped = true;
      global.fetch = wrapped;
    }
    /* jQuery 頁（第一/第二/第三戰情室）也一併套 15 秒 */
    if (global.jQuery) {
      try { global.jQuery.ajaxSetup({ timeout: cfg.timeout }); } catch (e) { }
      try {
        global.jQuery(document).on('ajaxError', function (ev, xhr, settings, err) {
          var e = new Error(err || ('HTTP ' + xhr.status));
          e.zenType = (xhr.statusText === 'timeout' || xhr.status === 0) ? 'timeout' : 'http';
          lastFail = { jq: settings };
          if (shouldReport(settings && settings.url)) showErrorCard(e, settings && settings.url);
        });
      } catch (e) { }
    }
  }

  /* ================= 模擬演練 ================= */
  function setSimulation(on, note) {
    on = !!on;
    try { document.body.classList.toggle('zen-sim', on); } catch (e) { }
    if (on) {
      if (!simBanner) {
        simBanner = document.createElement('div');
        simBanner.id = 'zen-sim-banner';
        document.body.appendChild(simBanner);
        document.body.style.paddingTop = (parseFloat(getComputedStyle(document.body).paddingTop) || 0) + 30 + 'px';
      }
      simBanner.textContent = '⚠ 模擬演練資料 — 本頁數字非真實行情，買賣建議僅供流程驗證（' + (note || nowStamp()) + '）';
      if (!simMark) {
        simMark = document.createElement('div');
        simMark.id = 'zen-sim-mark';
        simMark.textContent = '模擬演練資料 SIMULATION';
        document.body.appendChild(simMark);
      }
      markAdvice();
      if (!simObserver && global.MutationObserver) {
        simObserver = new MutationObserver(function () { markAdvice(); });
        simObserver.observe(document.body, { childList: true, subtree: true });
      }
      state.status = '模擬';
      renderAll();
    } else {
      if (simBanner) { simBanner.remove(); simBanner = null; }
      if (simMark) { simMark.remove(); simMark = null; }
      if (simObserver) { simObserver.disconnect(); simObserver = null; }
      document.body.style.paddingTop = '';
    }
  }
  function markAdvice() {
    var sel = '[data-advice],.advice,.trade-advice,#advice,#buy-sell-advice,.buy-sell-advice';
    var els = document.querySelectorAll(sel);
    for (var i = 0; i < els.length; i++) {
      if (els[i].getAttribute('data-zen-sim') === '1') continue;
      els[i].textContent = '—（模擬）';
      els[i].setAttribute('data-zen-sim', '1');
    }
  }

  /* ================= 事件 ================= */
  function bindEvents() {
    /* 1) 跨分頁：新 bus */
    if (global.BroadcastChannel) {
      try {
        ch = new BroadcastChannel(BUS);
        ch.onmessage = function (e) {
          var d = e.data;
          if (d && d.type === 'symbol') applyRemote(d);
        };
      } catch (e) { ch = null; }
      try {
        legacyCh = new BroadcastChannel(LEGACY_BUS);
        legacyCh.onmessage = function (e) {
          var d = e.data;
          if (d && d.code) applyRemote({ symbol: d.code, name: d.name || '' });
        };
      } catch (e) { legacyCh = null; }
    }
    /* 2) storage（同 origin 其他分頁） */
    global.addEventListener('storage', function (e) {
      if (!e.key) return;
      if (e.key === KEY || e.key === LEGACY_KEY) {
        var s = readStored();
        if (s && s.symbol && s.symbol !== state.symbol) applyRemote(s);
      }
    });
    /* 3) 列表點擊 / 連結代號：事件委派（capture，先於頁面原生 handler） */
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var el = t.closest('[data-symbol],[data-code],[data-c],a[href]');
      if (!el) return;
      var sym = el.getAttribute('data-symbol') || el.getAttribute('data-code') || el.getAttribute('data-c');
      if (!sym && el.tagName === 'A') {
        try {
          var u = new URL(el.href, global.location.href);
          sym = u.searchParams.get('symbol') || u.searchParams.get('code') || u.searchParams.get('stock');
        } catch (err) { }
      }
      sym = normalizeSym(sym);
      if (sym && /^[0-9A-Za-z]{4,8}$/.test(sym)) {
        setSymbol(sym, el.getAttribute('data-name') || '', { fromUser: true, source: 'click' });
      }
    }, true);
    /* 4) 代號搜尋欄 Enter：任一頁的輸入框都綁 */
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      var el = e.target;
      if (!el || el.tagName !== 'INPUT') return;
      var id = el.id || '';
      var ph = el.getAttribute('placeholder') || '';
      if (!(id === 'q' || id === 'quick-search-code' || id === 'targetCode' || /代號|股票/.test(ph))) return;
      var v = normalizeSym(el.value);
      if (/^[0-9A-Za-z]{4,8}$/.test(v)) setSymbol(v, '', { fromUser: true, source: 'input' });
    }, true);
  }

  /* ================= v4 健康總覽 ================= */
  function mountDashboard(opts) {
    opts = opts || {};
    var host = document.getElementById(opts.container || 'zen-health-overview');
    if (!host) return;

    function dotLevel(dot) {
      var bg = '';
      try { bg = getComputedStyle(dot).backgroundColor || ''; } catch (e) { }
      if (/74,\s*222,\s*128/.test(bg)) return 'g';
      if (/251,\s*191,\s*36/.test(bg)) return 'y';
      if (/248,\s*113,\s*113/.test(bg)) return 'r';
      if (/100,\s*116,\s*139/.test(bg)) return 'o';
      return 'o';
    }

    function render(api, err) {
      var cards = [].slice.call(document.querySelectorAll('.card'));
      var cnt = { g: 0, y: 0, r: 0, o: 0 };
      cards.forEach(function (c) {
        var d = c.querySelector('.dot');
        if (d) cnt[dotLevel(d)]++;
      });

      var nodes = (api && api.nodes) || [];
      var byKey = {};
      nodes.forEach(function (n) { byKey[n.jobKey] = n; });
      var order = [
        ['0735_san_jun', '07:35'], ['1730_aftermarket', '17:30'],
        ['1930_dual_board', '19:30'], ['2005_backtest', '20:05'],
        ['2350_nas_backup', '23:50']
      ];
      var nodeHtml = '';
      var nodeRed = false;
      order.forEach(function (it) {
        var n = byKey[it[0]];
        var st = n ? String(n.status || '').toUpperCase() : 'MISSING';
        var lv = (st === 'SUCCESS') ? 'g' : (st === 'FAILED' ? 'r' : (st === 'MISSING' ? 'o' : 'y'));
        if (lv === 'r') nodeRed = true;
        var col = { g: '#4ade80', y: '#fbbf24', r: '#f87171', o: '#64748b' }[lv];
        nodeHtml += '<span class="zd-node" title="' + esc(st) + (n && n.finishedAt ? ' ' + esc(n.finishedAt) : '') + '">' +
          '<i style="background:' + col + ';width:7px;height:7px;border-radius:50%;display:inline-block"></i>' + it[1] + '</span>';
      });

      var anyRed = cnt.r > 0 || nodeRed || !api || String((api && api.chainStatus) || '').toUpperCase() === 'FAILED';
      var chain = api ? String(api.chainStatus || '?') : 'API 無回應';
      var upd = api ? String(api.lastUpdated || '') : nowStamp();
      var biz = api ? String(api.bizDate || '') : '—';

      host.innerHTML =
        '<span class="zd-t">系統健康總覽</span>' +
        '<span class="zd-pill" style="color:#86efac;border-color:rgba(74,222,128,.35)"><i style="background:#4ade80"></i>綠 ' + cnt.g + '</span>' +
        '<span class="zd-pill" style="color:#fcd34d;border-color:rgba(251,191,36,.35)"><i style="background:#fbbf24"></i>黃 ' + cnt.y + '</span>' +
        '<span class="zd-pill" style="color:#fca5a5;border-color:rgba(248,113,113,.4)"><i style="background:#f87171"></i>紅 ' + cnt.r + '</span>' +
        (cnt.o ? '<span class="zd-pill" style="color:#94a3b8"><i style="background:#64748b"></i>無摘要 ' + cnt.o + '</span>' : '') +
        '<span class="zs-sep" style="color:#334155">｜</span>' +
        '<span style="font-size:11px;color:#7f8ea3">Pipeline</span>' + nodeHtml +
        '<span class="zd-note">基準日 ' + esc(biz) + '｜鏈 ' + esc(chain) + '｜更新 ' + esc(upd) +
        (err ? '｜⚠ ' + esc(err.name === 'AbortError' ? 'API 逾時' : 'API 讀取失敗') : '') + '</span>';

      var hd = document.querySelector('.hd');
      if (hd) hd.classList.toggle('zen-alert', !!anyRed);
      try {
        var t = document.title.replace(/^🔴\s*/, '');
        document.title = anyRed ? ('🔴 ' + t) : t;
      } catch (e) { }
    }

    function load() {
      var url = opts.api || 'api_pipeline_health.aspx';
      fetchJSON(url, { cache: 'no-store' }, opts.timeout || 8000)
        .then(function (j) { render(j, null); })
        .catch(function (e) { render(null, e); });
    }
    load();
    if (opts.refreshMs) {
      if (dashboardTimer) clearInterval(dashboardTimer);
      dashboardTimer = setInterval(load, opts.refreshMs);
    }
  }

  /* ================= fetchJSON / guard ================= */
  function fetchJSON(url, opts, ms) {
    opts = opts || {};
    var ctrl = new AbortController();
    var to = setTimeout(function () { try { ctrl.abort(); } catch (e) { } }, ms || cfg.timeout);
    var init = {};
    for (var k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) init[k] = opts[k];
    init.signal = ctrl.signal;
    return global.fetch(url, init).then(function (r) {
      clearTimeout(to);
      if (!r.ok) { var e = new Error('HTTP ' + r.status); e.zenType = 'http'; throw e; }
      return r.json().catch(function (e2) { e2.zenType = 'parse'; throw e2; });
    }, function (e) {
      clearTimeout(to);
      if (e && e.name === 'AbortError') e.zenType = 'timeout';
      else if (e && !e.zenType) e.zenType = 'network';
      throw e;
    });
  }

  function guard(p, opts) {
    opts = opts || {};
    return p.catch(function (e) {
      if (opts.silent) throw e;
      if (opts.container) {
        var box = typeof opts.container === 'string' ? document.querySelector(opts.container) : opts.container;
        if (box) {
          var type = e.zenType || (e.name === 'AbortError' ? 'timeout' : 'network');
          var msg = { timeout: '請求逾時（15 秒）', network: '網路／連線失敗', http: '伺服器回應錯誤', parse: '資料解析失敗' }[type] || '載入失敗';
          box.innerHTML = '<div style="padding:18px;border:1px solid #f87171;border-radius:10px;background:rgba(248,113,113,.07);color:#fca5a5;font-size:12px">' +
            '⚠ ' + esc(msg) + '｜' + esc(nowStamp()) + '<br><button type="button" style="margin-top:8px;cursor:pointer">↻ 重試</button></div>';
          var btn = box.querySelector('button');
          if (btn) btn.onclick = function () { if (opts.retry) opts.retry(); };
        }
      } else {
        lastFail = null;
        showErrorCard(e, opts.url || '');
      }
      throw e;
    });
  }

  /* ================= init ================= */
  function init(opts) {
    opts = opts || {};
    if (opts.module) cfg.module = opts.module;
    if (opts.badge === false) cfg.badge = false;
    if (opts.health === false) cfg.health = false;
    if (opts.timeout) cfg.timeout = opts.timeout;

    if (inited) { renderAll(); return api; }

    installStyles();
    installFetch();

    var urlSym = readUrlSymbol();
    var stored = readStored();
    var reason = 'init';
    if (urlSym) {
      state.symbol = urlSym;
      state.source_module = cfg.module;
      state.updated_at = nowStamp();
      isDefault = false;
      reason = 'url';
      persist();
      pushRecent(urlSym, '');
    } else if (stored) {
      state.symbol = normalizeSym(stored.symbol);
      state.name = stored.name || '';
      state.as_of_date = stored.as_of_date || '';
      state.status = stored.status || '';
      state.source_module = stored.source_module || cfg.module;
      state.updated_at = stored.updated_at || nowStamp();
      isDefault = false;
    } else {
      state.symbol = DEFAULT_SYMBOL;
      state.source_module = cfg.module;
      state.updated_at = nowStamp();
      isDefault = true;
      persist();
      pushRecent(DEFAULT_SYMBOL, '');
    }
    if (opts.asOf) state.as_of_date = String(opts.asOf);
    if (opts.status) state.status = String(opts.status);

    bindEvents();
    if (cfg.badge) mountBar();
    if (!cfg.badge && cfg.health) mountHealthOnly();
    renderAll();
    inited = true;
    emit(reason);
    return api;
  }

  var api = {
    version: VERSION,
    init: init,
    get: snapshot,
    setSymbol: setSymbol,
    setAsOf: function (asOf, status) {
      if (asOf) state.as_of_date = String(asOf).replace(/\D/g, '');
      if (status) state.status = String(status);
      renderAll();
    },
    onChange: function (fn) {
      if (typeof fn !== 'function') return function () { };
      listeners.push(fn);
      return function () {
        var i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    health: healthOf,
    fetchJSON: fetchJSON,
    guard: guard,
    setSimulation: setSimulation,
    mountDashboard: mountDashboard,
    errorCard: showErrorCard,
    recent: getRecent
  };
  global.ZenSync = api;
})(window);
