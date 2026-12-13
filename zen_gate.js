/*!
 * zen_gate.js  v1.0.0  (2026-12-13)
 * Zen AI 戰情室 —— P0-A 決策端硬閘門（前端共用模組）
 * ------------------------------------------------------------------
 * 目的：黑馬池 / 單股雷達 / 第三戰情室共用同一份 GateDecision，
 *       不再各自喊話。判定唯一來源 = tradability.summary.json 的
 *       items（由 f3f4_engine.py 產生，公式在 SQL View，見 wiki/06）。
 *
 * 原則：
 *   1. 無依賴、單檔、UTF-8；頁面加 <script src="zen_gate.js"> 即可。
 *   2. Fail-closed：summary 載入失敗、沒有 items、查無此檔，
 *      一律 verdict='watch_only'（僅觀察），絕不預設放行。
 *   3. blocked / watch_only 時，建議張數強制歸零（enforceShares）。
 *   4. 本模組只讀快照、不重算等級與上限，避免與 SQL 公式分叉。
 *
 * 對外 API（window.ZenGate）：
 *   load(url?)               載入 summary（預設 tradability.summary.json，
 *                            自動加時間戳避快取）；回傳 Promise<meta>
 *   decision(symbol)         回傳該檔判定物件（見下），查無回 fail-closed
 *   enforceShares(symbol, n) blocked/watch_only 回 0，allowed 回 n
 *   banner(symbol)           回傳 {verdict, text, color} 供決策橫幅顯示
 *   badge(symbol)            回傳等級徽章 HTML 字串（黑馬池等級欄用）
 *   sortPool(list, scoreFn)  黑馬池重排：allowed > watch_only > blocked，
 *                            同組內依 scoreFn 降冪；list 元素需有 symbol/code
 *   meta()                   {date, updated, regime, cap, loaded, error}
 *   version
 *
 * decision 物件：{symbol,name,grade,score,position_factor,final_cap_pct,
 *   verdict:'allowed|watch_only|blocked',block_reasons[],known:boolean}
 */
(function (global) {
  'use strict';
  if (global.ZenGate) return;

  var VERSION = '1.0.0';
  var items = null;
  var meta = { date: '', updated: '', regime: '', cap: null, loaded: false, error: '' };

  function failClosed(symbol, reason) {
    return {
      symbol: String(symbol || ''), name: '', grade: '?', score: null,
      position_factor: 0, final_cap_pct: 0, verdict: 'watch_only',
      block_reasons: [reason || '閘門資料未載入，僅觀察'], known: false
    };
  }

  function load(url) {
    var u = (url || 'tradability.summary.json') +
      ((url || '').indexOf('?') >= 0 ? '&' : '?') + '_=' + Date.now();
    return fetch(u, { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (j) {
        if (!j || !j.items || typeof j.items !== 'object') {
          throw new Error('summary 無 items（f3f4 patch 尚未套用或未重跑 --json）');
        }
        items = j.items;
        meta = {
          date: j.date || '', updated: j.updated || '',
          regime: j.regime || '', cap: (j.cap != null ? j.cap : null),
          loaded: true, error: ''
        };
        return meta;
      })
      .catch(function (e) {
        items = null;
        meta.loaded = false;
        meta.error = String(e && e.message || e);
        return meta; // 不 throw：頁面照常顯示，但判定 fail-closed
      });
  }

  function decision(symbol) {
    var code = String(symbol || '').trim();
    if (!items) return failClosed(code, '閘門資料未載入（' + (meta.error || '尚未 load') + '），僅觀察');
    var it = items[code];
    if (!it) return failClosed(code, '閘門快照查無此檔，僅觀察');
    var d = {};
    for (var k in it) d[k] = it[k];
    d.known = true;
    if (['allowed', 'watch_only', 'blocked'].indexOf(d.verdict) < 0) {
      d.verdict = 'watch_only';
      d.block_reasons = (d.block_reasons || []).concat(['verdict 異常，僅觀察']);
    }
    return d;
  }

  function enforceShares(symbol, suggested) {
    var d = decision(symbol);
    return d.verdict === 'allowed' ? suggested : 0;
  }

  function banner(symbol) {
    var d = decision(symbol);
    var head = d.symbol + (d.name ? ' ' + d.name : '') + '｜' + d.grade + ' 級';
    if (d.verdict === 'blocked') {
      return { verdict: d.verdict, color: '#e5484d',
        text: '⛔ ' + head + '：禁止進場（上限 0%）' +
          (d.block_reasons.length ? ' — ' + d.block_reasons.join('；') : '') };
    }
    if (d.verdict === 'watch_only') {
      return { verdict: d.verdict, color: '#f5a524',
        text: '👁 ' + head + '：僅觀察，不開新倉' +
          (d.block_reasons.length ? ' — ' + d.block_reasons.join('；') : '') };
    }
    return { verdict: d.verdict, color: '#30a46c',
      text: '✅ ' + head + '：可進場，部位上限 ' + d.final_cap_pct + '%' +
        (meta.regime ? '（市場 ' + meta.regime + '）' : '') };
  }

  function badge(symbol) {
    var d = decision(symbol);
    var color = d.verdict === 'blocked' ? '#e5484d'
      : d.verdict === 'watch_only' ? '#f5a524' : '#30a46c';
    var label = d.grade + (d.verdict === 'blocked' ? ' 禁止'
      : d.verdict === 'watch_only' ? ' 觀察' : '');
    return '<span style="display:inline-block;padding:1px 7px;border-radius:8px;' +
      'font-size:12px;font-weight:700;color:#fff;background:' + color + '">' +
      label + '</span>';
  }

  function sortPool(list, scoreFn) {
    var rank = { allowed: 0, watch_only: 1, blocked: 2 };
    return list.slice().sort(function (a, b) {
      var da = decision(a.symbol || a.code), db = decision(b.symbol || b.code);
      if (rank[da.verdict] !== rank[db.verdict]) return rank[da.verdict] - rank[db.verdict];
      var sa = scoreFn ? scoreFn(a, da) : (a.score || 0);
      var sb = scoreFn ? scoreFn(b, db) : (b.score || 0);
      return sb - sa;
    });
  }

  global.ZenGate = {
    load: load, decision: decision, enforceShares: enforceShares,
    banner: banner, badge: badge, sortPool: sortPool,
    meta: function () { var m = {}; for (var k in meta) m[k] = meta[k]; return m; },
    version: VERSION,
    _setItemsForTest: function (obj, m) { items = obj; if (m) meta = m; }
  };
})(typeof window !== 'undefined' ? window : globalThis);
