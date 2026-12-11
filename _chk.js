
/* ============================================================
   單股雷達 — 前端主控
   ------------------------------------------------------------
   策略意義：把散落在 11 張表／視圖的單股情報，一次掃描成
   「可決策的一頁」；資料源全部走既有 DataService2 WebMethod，
   不新增後端、不動 schema，降低對生產系統的風險。
   ============================================================ */
const API = 'https://zen2965.duckdns.org:8888/excelimport/DataService2.aspx/';
const PWD = '2157';                 // 唯讀權限
const UP = '#f87171', DN = '#4ade80';  // 台股慣例：紅漲綠跌

const QUICK = [
  ['2330', '台積電'], ['2317', '鴻海'], ['2454', '聯發科'], ['2308', '台達電'],
  ['2382', '廣達'], ['3231', '緯創'], ['6669', '緯穎'], ['3017', '奇鋐'],
];

let charts = [];
let curRange = 400;   // 預設抓 400 天（約一年半的交易日）
let lastData = null;  // 最近一次掃描的原始資料（改資金參數時只重算畫面，不重查 SQL）

/* ---------- 工具 ---------- */
const $ = id => document.getElementById(id);
const num = v => (v === null || v === undefined || v === '' || isNaN(v)) ? null : Number(v);
const fx = (v, d = 2) => { const n = num(v); return n === null ? '—' : n.toFixed(d); };
const cls = v => { const n = num(v); return n === null ? 'fl' : (n > 0 ? 'up' : (n < 0 ? 'dn' : 'fl')); };
const sg = (v, d = 2) => { const n = num(v); if (n === null) return '—'; return (n > 0 ? '+' : '') + n.toFixed(d); };
const big = v => { const n = num(v); if (n === null) return '—';
  if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + ' 億';
  if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(1) + ' 萬';
  return n.toLocaleString(); };

/* ---------- 資金參數 / 最近掃描（localStorage） ----------
   決策橫幅的「建議張數」不該永遠寫死 100 萬 / 2%，
   這裡讓使用者自己設本金與單筆風險，並記在瀏覽器裡。 */
const RKEY = 'zen_radar_risk_v1';
const HKEY = 'zen_radar_recent_v1';
function getRisk() {
  let c = 100, r = 2;
  try {
    const o = JSON.parse(localStorage.getItem(RKEY) || 'null');
    if (o) { c = num(o.c) ?? 100; r = num(o.r) ?? 2; }
  } catch (e) { }
  c = Math.max(1, Math.min(10000, c));
  r = Math.max(0.1, Math.min(20, r));
  return { cap: c, risk: r, amt: c * 10000 * r / 100 };
}
function saveRisk() {
  const c = num(($('cap') || {}).value) ?? 100;
  const r = num(($('risk') || {}).value) ?? 2;
  try { localStorage.setItem(RKEY, JSON.stringify({ c, r })); } catch (e) { }
}
function applyRisk() {
  saveRisk();
  if (lastData) render(lastData);   // 只重算畫面，不重打 17 個資料源
}
function getRecent() {
  try { const a = JSON.parse(localStorage.getItem(HKEY) || '[]'); return Array.isArray(a) ? a : []; }
  catch (e) { return []; }
}
function setRecent(a) {
  try { localStorage.setItem(HKEY, JSON.stringify(a.slice(0, 12))); } catch (e) { }
  renderRecent();
}
function pushRecent(code, name) {
  const c = String(code).trim();
  if (!c) return;
  const a = getRecent().filter(x => String(x.c) !== c);
  a.unshift({ c, n: String(name || '').trim() });
  setRecent(a);
}
function renderRecent() {
  const el = $('recent'); if (!el) return;
  const a = getRecent();
  if (!a.length) { el.innerHTML = ''; return; }
  el.innerHTML = a.map(x => `<span class="recent" data-c="${x.c}">🕘 ${x.c} ${x.n || ''}<i class="x" data-del="${x.c}">✕</i></span>`).join('');
}

/* ---------- API ---------- */
async function sqlRun(db, sql) {
  const r = await fetch(API + 'ExecuteSQL', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql, db, pwd: PWD })
  });
  const j = await r.json();
  const d = j.d;
  if (typeof d === 'string' && d.indexOf('錯誤') === 0) throw new Error(d);
  if (typeof d === 'string' && d.indexOf('SUCCESS:') === 0) return [];
  try {
    const rows = typeof d === 'string' ? JSON.parse(d) : d;
    return Array.isArray(rows) ? rows : [];
  } catch (e) {
    throw new Error('資料解析失敗：' + String(d).slice(0, 120));
  }
}

async function chartData(code, startDate) {
  const r = await fetch(API + 'GetCombinedChartData1', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ stockCode: code, startDate: String(startDate) })
  });
  const j = await r.json();
  let res;
  try { res = typeof j.d === 'string' ? JSON.parse(j.d) : j.d; }
  catch (e) { throw new Error('圖表資料解析失敗：' + String(j.d).slice(0, 120)); }
  if (!res || res.status !== 'success') throw new Error((res && res.message) || '圖表資料讀取失敗');
  return res;
}

/* ---------- ETF 攔截 ----------
   basicinfo 只有 1,995 檔個股，完全沒有 00 開頭的 ETF（0050 / 006208 / 00878 …），
   ETF 代號丟進 SQL 只會得到「查無此股票代號」這種看不出原因的錯誤。
   這裡先攔下來講清楚：不支援，而且 ETF 是獨立專案。 */
const ETF_RE = /^00\d{2,4}[A-Z]?$/i;

function showEtfNotice(q) {
  $('q').value = q;
  $('stat').textContent = '';
  $('b-err').textContent = '';
  $('b-state').textContent = '⛔ 不支援 ETF';
  $('b-ms').textContent = '—';
  $('b-date').textContent = '—';
  $('app').innerHTML = `<div class="card" style="--ac:#fbbf24;padding:6px">
    <div class="empty">
      <div class="ic">📦</div>
      <h2 style="font-size:1.35rem;color:#fcd34d;font-weight:800">此代號不支援 ETF</h2>
      <p><code style="color:#7dd3fc">${String(q).replace(/</g, '&lt;')}</code> 是 ETF 代號。
        單股雷達只掃描上市櫃個股（<b>basicinfo 1,995 檔</b>，其中沒有任何 00 開頭的 ETF）。</p>
      <p style="margin-top:10px">ETF 要看的是追蹤指數、淨值與折溢價、受益人數、成分股權重 ——
        跟個股的籌碼結構是兩套邏輯，<b style="color:#fbbf24">ETF 另開專案處理</b>。</p>
      <p style="margin-top:12px;color:#64748b">要掃 ETF 裡面的成分股，直接輸入個股代號即可：</p>
      <div class="chips" id="etfq" style="justify-content:center;margin-top:12px">
        ${[['2330', '台積電'], ['2454', '聯發科'], ['2317', '鴻海'], ['2308', '台達電']]
      .map(([c, n]) => `<span data-c="${c}">${c} ${n}</span>`).join('')}
      </div>
    </div>
  </div>`;
  const box = $('etfq');
  if (box) box.onclick = e => {
    const c = e.target.dataset.c;
    if (c) { $('q').value = c; scan(c); }
  };
}

/* ---------- 掃描 ---------- */
async function scan(input) {
  const t0 = performance.now();
  const q = (input || '').trim();
  if (!q) return;

  // ETF（代號 00 開頭，或直接打「ETF」）在這裡就回頭，不浪費一次 SQL 往返
  if (ETF_RE.test(q) || /etf/i.test(q)) { showEtfNotice(q); return; }

  $('go').disabled = true;
  $('b-state').innerHTML = '<span class="spin"></span> 掃描中';
  $('b-err').textContent = '';
  $('stat').textContent = '';

  try {
    // 1) 解析代號：純數字直接用，否則用名稱反查
    let code = q;
    if (!/^\d{4,6}$/.test(q)) {
      const hit = await sqlRun('stockchange',
        `SELECT TOP 1 代號 FROM dbo.basicinfo WHERE 名稱 LIKE '%${q.replace(/'/g, "''")}%'`);
      if (!hit.length) throw new Error('查無此股票「' + q + '」 —— 可能不是上市櫃個股（ETF 另開專案），或名稱有錯字。');
      code = String(hit[0]['代號']).trim();
    }
    // 代號只留英數字，避免名稱反查結果夾帶奇怪字元進 SQL
    code = String(code).replace(/[^\dA-Za-z]/g, '');
    if (!code) throw new Error('股票代號格式異常，請重新輸入。');

    // 2) 平行撈 11 個資料源（唯讀）
    const sd = startDateStr(curRange);
    const [basic, foreign, ma, chips, audit, pk, reso, fin, val, tm, rev, intra, funda, top, peer, hist, momB, gemB, boardH, finb, shark, cal, twse, exd, flags, chart] = await Promise.all([
      sqlRun('stockchange', `SELECT TOP 1 * FROM dbo.basicinfo WHERE 代號='${code}'`),
      sqlRun('stockchange', `SELECT TOP 1 持股成本,持股比率,連買天,連買張,連買轉賣天,買賣超億元1日,買賣超億元5日,買賣超億元10日,買賣超億元20日,買賣超億元60日,成交價 FROM dbo.Foreigner WHERE 代號='${code}'`),
      sqlRun('stockchangedate', `SELECT TOP 1 * FROM dbo.MasterStockAnalysis WHERE 代號='${code}' ORDER BY 日期 DESC`),
      sqlRun('stockchangedate', `SELECT TOP 1 集中度1日,集中度5日,集中度10日,集中度20日,集中度60日,集中度120日,集中度240日,日期 FROM dbo.Chips5 WHERE 代號='${code}' ORDER BY 日期 DESC`),
      sqlRun('stockchangedate', `SELECT TOP 1 * FROM dbo.WeeklyChipAudit WHERE 代號='${code}'`),
      sqlRun('stockchangedate', `SELECT TOP 1 * FROM dbo.StockPersonality_3Exits WHERE 代號='${code}'`),
      sqlRun('stockchangedate', `SELECT TOP 1 * FROM dbo.ResonanceMultiFactor_Snapshot WHERE 代號='${code}' ORDER BY 日期 DESC`),
      sqlRun('stockchangedate', `SELECT TOP 2 * FROM dbo.financesum WHERE 代號='${code}' ORDER BY 日期 DESC`),
      sqlRun('stockchangedate', `SELECT TOP 1 本益比預估,本益比近四季,股價淨值比,現金殖利率,日期 FROM dbo.value WHERE 代號='${code}' ORDER BY 日期 DESC`),
      sqlRun('stockchangedate', `SELECT TOP 1 * FROM dbo.threemasternumber WHERE 代號='${code}' ORDER BY 日期 DESC`),
      sqlRun('stockchangedate', `SELECT TOP 1 最新公告營收年增,最新公告營收月增,營收數據月份 FROM dbo.View_Realtime_Revenue WHERE RTRIM(代號)='${code}' ORDER BY 交易日期 DESC`),
      // 產業地位：先取盤中快取（最新），空值再退回理財寶原文表
      sqlRun('stockchangedate', `SELECT TOP 1 產業地位,細產業名稱,新搬運_60分K,舊專家實戰總分,預估今日總分,實戰總分變化,更新時間 FROM dbo.IntradayScoreCache WHERE 代號='${code}'`),
      sqlRun('stockchangedate', `SELECT TOP 1 產業地位,產業名稱,細產業名稱,營業焦點,經營項目,財務信評,存續年度,日期 FROM dbo.StockFundamental WHERE 代號='${code}'`),
      // 產業地位第三來源：高價股清單（沒地位時用「核心利基與願景」補位）
      sqlRun('stockchangedate', `SELECT TOP 1 產業地位,核心利基與願景,產業分類,日期 FROM dbo.[台灣高價股清單] WHERE 股票代號='${code}'`).catch(() => []),
      // 族群：同「產業分類」每檔最新一筆 + 產業地位（產業地位缺值時用「營業焦點」補，覆蓋率 99.9%）
      sqlRun('stockchangedate', `SELECT t.代號,t.名稱,t.專家實戰總分,t.實戰標籤,t.盤中漲幅,t.集中度5日,t.集中度20日,t.量倍數,t.站均,t.盤中現價,t.日期,
          COALESCE(NULLIF(RTRIM(f.產業地位),''), NULLIF(RTRIM(f.營業焦點),'')) AS 產業地位
        FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY 代號 ORDER BY 日期 DESC) rn
              FROM dbo.MasterStockAnalysis
              WHERE 產業分類=(SELECT TOP 1 產業分類 FROM dbo.MasterStockAnalysis WHERE 代號='${code}')) t
        LEFT JOIN (SELECT 代號,產業地位,營業焦點,ROW_NUMBER() OVER (PARTITION BY 代號 ORDER BY 日期 DESC) rn2
                   FROM dbo.StockFundamental) f
          ON RTRIM(f.代號)=RTRIM(t.代號) AND f.rn2=1
        WHERE t.rn=1 ORDER BY t.專家實戰總分 DESC`).catch(() => []),
      // 動能軌跡：近 120 個交易日的總分／集中度／站均
      sqlRun('stockchangedate', `SELECT TOP 120 日期,專家實戰總分,集中度5日,集中度20日,站均,量倍數,盤中現價
        FROM dbo.MasterStockAnalysis WHERE 代號='${code}' ORDER BY 日期 DESC`).catch(() => []),
      // 雙榜：動能共振榜（最新一筆）
      sqlRun('stockchange', `SELECT TOP 1 TradeDate,Rank,TotalScore,TotalHits,LegacyHits,DeepSeekHits,ResonanceTag,TriggeredTactics
        FROM dbo.Daily_Quant_Resonance_Leaderboard WHERE StockCode='${code}' ORDER BY TradeDate DESC`).catch(() => []),
      // 雙榜：潛力珍珠榜（最新一筆）
      sqlRun('stockchange', `SELECT TOP 1 TradeDate,Rank,GemsScore,TotalHits,DrawdownPct,RevGrowthYoY,PE,YieldPercent,ROE,TargetSpacePct,GemsTag,TriggeredTactics
        FROM dbo.Daily_Quant_Potential_Gems WHERE StockCode='${code}' ORDER BY TradeDate DESC`).catch(() => []),
      // 雙榜：近 20 個基準日上榜軌跡
      sqlRun('stockchange', `WITH cut AS (SELECT MIN(TradeDate) AS d FROM (SELECT DISTINCT TOP 20 TradeDate FROM dbo.Daily_Quant_Resonance_Leaderboard ORDER BY TradeDate DESC) x)
        SELECT (SELECT COUNT(*) FROM dbo.Daily_Quant_Resonance_Leaderboard r, cut WHERE r.StockCode='${code}' AND r.TradeDate>=cut.d) AS 動能上榜,
               (SELECT MIN(r.Rank) FROM dbo.Daily_Quant_Resonance_Leaderboard r, cut WHERE r.StockCode='${code}' AND r.TradeDate>=cut.d) AS 動能最佳,
               (SELECT COUNT(*) FROM dbo.Daily_Quant_Potential_Gems g, cut WHERE g.StockCode='${code}' AND g.TradeDate>=cut.d) AS 珍珠上榜,
               (SELECT MIN(g.Rank) FROM dbo.Daily_Quant_Potential_Gems g, cut WHERE g.StockCode='${code}' AND g.TradeDate>=cut.d) AS 珍珠最佳,
               (SELECT MAX(TradeDate) FROM dbo.Daily_Quant_Resonance_Leaderboard) AS 基準日`).catch(() => []),
      // 融資券：維持率／券資比／資券增減（紅綠燈用）
      sqlRun('stockchangedate', `SELECT TOP 1 券資比,資使用率,券使用率,融資維持率,資增減近3日,券增減近3日,日期
        FROM dbo.Financingbills WHERE 代號='${code}' ORDER BY 日期 DESC`).catch(() => []),
      // 集保股權分散：大戶（千張以上）vs 散戶（10 張以下）近 12 期剪刀口
      sqlRun('stockprice', `SELECT TOP 12 資料日期,
          CAST(SUM(CASE WHEN 持股分級=15 THEN 股數 ELSE 0 END)*100.0
               /NULLIF(SUM(CASE WHEN 持股分級 BETWEEN 1 AND 15 THEN 股數 ELSE 0 END),0) AS DECIMAL(6,2)) AS 大戶比,
          CAST(SUM(CASE WHEN 持股分級 BETWEEN 1 AND 3 THEN 股數 ELSE 0 END)*100.0
               /NULLIF(SUM(CASE WHEN 持股分級 BETWEEN 1 AND 15 THEN 股數 ELSE 0 END),0) AS DECIMAL(6,2)) AS 散戶比,
          SUM(CASE WHEN 持股分級=15 THEN 人數 ELSE 0 END) AS 大戶人數,
          SUM(CASE WHEN 持股分級 BETWEEN 1 AND 3 THEN 人數 ELSE 0 END) AS 散戶人數
        FROM stockprice.dbo.equity
        WHERE 證券代號='${code}' AND 持股分級 BETWEEN 1 AND 15
        GROUP BY 資料日期 ORDER BY 資料日期 DESC`).catch(() => []),
      // 未來 30 日重要總經事件（MacroEconomicCalendar）
      sqlRun('stockchangedate', `SELECT TOP 6 公布日期,公布時間,國家區域,指標名稱,重要性,前值,預測值
        FROM dbo.MacroEconomicCalendar
        WHERE 公布日期 >= ${startDateStr(0)} AND 公布日期 <= ${futureDateStr(30)}
        ORDER BY 公布日期, 公布時間`).catch(() => []),
      // 證交所處置股／注意股（由 sync_disposition.py 落地成同源 JSON，避免 CORS）
      fetch('data/twse_watch.json?t=' + Date.now())
        .then(r => r.ok ? r.json() : null).catch(() => null),
      // 證交所除權息日程（sync_exdividend.py 落地）
      fetch('data/twse_exdividend.json?t=' + Date.now())
        .then(r => r.ok ? r.json() : null).catch(() => null),
      // 證交所交易旗標（sync_twse_flags.py：當沖標的／變更交易／停牌／官方漲跌停）
      fetch('data/twse_flags.json?t=' + Date.now())
        .then(r => r.ok ? r.json() : null).catch(() => null),
      chartData(code, sd).catch(e => ({ status: 'error', message: e.message })),
    ]);

    if (!basic.length) throw new Error('查無此股票代號「' + code + '」 —— 可能是 ETF（另開專案）、興櫃／已下市，或 6 碼 TDR 需完整輸入。');

    pushRecent(code, basic[0]['名稱']);
    lastData = { code, basic: basic[0], foreign: foreign[0], ma: ma[0], chips: chips[0],
             audit: audit[0], pk: pk[0], reso: reso[0], fin, val: val[0], tm: tm[0],
             rev: rev[0], funda: funda[0], intra: intra[0], top: top[0], peer, hist, chart,
             momB: momB[0], gemB: gemB[0], boardH: boardH[0], finb: finb[0], shark, cal, twse, exd, flags };
    render(lastData);

    const ms = Math.round(performance.now() - t0);
    $('b-state').textContent = '✅ 完成';
    $('b-ms').textContent = ms + ' ms';
    $('b-date').textContent = (ma[0] && ma[0]['日期']) || (chips[0] && chips[0]['日期']) || '—';
    $('b-range').textContent = sd.slice(0, 4) + '/' + sd.slice(4, 6) + '/' + sd.slice(6) + ' 起';
    if (chart.status !== 'success') $('b-err').textContent = '⚠️ 圖表：' + (chart.message || '無資料');
    $('q').value = code;
  } catch (e) {
    $('b-state').textContent = '❌ 失敗';
    $('b-err').textContent = e.message;
    $('stat').textContent = '';
  } finally {
    $('go').disabled = false;
  }
}

function startDateStr(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}
/* 往後推 N 天（startDateStr 是往前推，方向相反，不可混用） */
function futureDateStr(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}

/* ============================================================
   渲染
   ============================================================ */
/* ============================================================
   雙榜戰情卡：這檔股票在「量化共振雙榜」上的位置
   ============================================================ */
/* ============================================================
   下單決策：兩平檔數 / 漲跌停距離 / 交易紅綠燈 / 分數拆解 / 資料新鮮度
   ============================================================ */
const TICK_STEPS = [[10, 0.01], [50, 0.05], [100, 0.1], [500, 0.5], [1000, 1], [Infinity, 5]];
function tickOf(p) {
  const n = num(p);
  if (!n || n <= 0) return 0.01;
  for (let i = 0; i < TICK_STEPS.length; i++) if (n < TICK_STEPS[i][0]) return TICK_STEPS[i][1];
  return 5;
}
const FEE_RATE = 0.001425 * 0.6;          // 手續費 0.1425%，電子下單 6 折
const COST_CASES = [
  { k: '現股', tax: 0.003,  note: '證交稅 0.3%' },
  { k: '當沖', tax: 0.0015, note: '當沖稅減半 0.15%' },
  { k: 'ETF',  tax: 0.001,  note: 'ETF 稅 0.1%' }
];
/* as-of 解析：日資料 yyyymmdd / 月資料 yyyymm / 季資料 yyyyQQ
   財報的日期欄是「年+季別」（例 202603 = 2026 年第 3 季），不是年月，必須分開處理 */
function asOfInfo(raw, kind) {
  const s = String(raw === null || raw === undefined ? '' : raw).replace(/\D/g, '');
  const now = new Date();
  const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayDiff = t => Math.round((t0 - t) / 86400000);

  if (kind === 'q' && s.length === 6) {
    const y = +s.slice(0, 4), q = +s.slice(4, 6);
    if (q >= 1 && q <= 4) {
      return { label: y + ' Q' + q, lag: dayDiff(new Date(y, q * 3, 0)), kind: 'q' };
    }
  }
  if (s.length === 8) {
    return { label: s, lag: dayDiff(new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8))), kind: 'd' };
  }
  if (s.length === 6) {                       // 月資料：以該月最後一天計
    const y = +s.slice(0, 4), m = +s.slice(4, 6);
    if (m >= 1 && m <= 12) {
      return { label: y + '/' + String(m).padStart(2, '0'), lag: dayDiff(new Date(y, m, 0)), kind: 'm' };
    }
  }
  return { label: '—', lag: null, kind: 'x' };
}
/* 新鮮度門檻依資料週期而不同：日資料 1 日、月資料約 1 個月、季資料約 1 季 */
const LAG_LIMIT = { d: [1, 5], m: [45, 75], q: [135, 200], x: [0, 0] };
function lagDot(lag, kind) {
  if (lag === null) return '<span style="color:#64748b">● 無資料</span>';
  const lim = LAG_LIMIT[kind] || LAG_LIMIT.d;
  const c = lag <= lim[0] ? '#22c55e' : (lag <= lim[1] ? '#facc15' : '#ef4444');
  return `<span style="color:${c}">● ${lag <= 0 ? '當日' : lag + ' 日'}</span>`;
}

function tradePanelHTML(D) {
  const b = D.basic || {}, ma = D.ma || {}, finb = D.finb || {}, c5 = D.chips || {};
  const tm = D.tm || {}, v = D.val || {}, f0 = (D.fin && D.fin[0]) || {}, rv = D.rev || {};
  const price = num(b['成交價']) ?? num(ma['盤中現價']);
  const chg = num(b['漲跌']);
  const prev = (price !== null && chg !== null) ? price - chg : null;
  const tick = tickOf(prev ?? price);
  const rk = getRisk();

  /* --- 損益兩平三情境 --- */
  const cases = COST_CASES.map(c => {
    const pct = FEE_RATE * 2 + c.tax;
    const amt = price ? price * pct : null;
    const nT = amt !== null ? Math.ceil(amt / tick - 1e-9) : null;
    return { k: c.k, note: c.note, pct, amt, nT };
  });
  const base = cases[0];

  const caseRows = cases.map((c, i) => `
    <tr style="${i === 0 ? 'background:#1e293b88' : ''}">
      <td style="padding:5px 6px;color:${i === 0 ? '#f8fafc' : '#94a3b8'};font-weight:${i === 0 ? '700' : '400'}">${c.k}</td>
      <td style="padding:5px 6px;text-align:right;color:#94a3b8">${(c.pct * 100).toFixed(3)}%</td>
      <td style="padding:5px 6px;text-align:right;color:#fbbf24;font-weight:700">${c.nT ?? '—'} 檔</td>
      <td style="padding:5px 6px;text-align:right;color:#e2e8f0">${c.amt === null ? '—' : c.amt.toFixed(2)} 元</td>
    </tr>`).join('');

  /* --- 漲跌停距離 ---
     自己算 ±10% 一定錯：變更交易（全額交割）是 ±5%、上市首五日無漲跌幅、
     除權息當日要用除息後參考價、ETF／特別股級距各異。
     證交所 TWT84U 每天直接公布正確答案，優先採用。 */
  const fl = D.flags || null;
  const offLim = (fl && fl.limit) ? fl.limit[D.code] : null;
  let lu = null, ld = null, toUp = null, toDn = null, limitSrc = '自算 ±10%';
  if (offLim && offLim[0] && offLim[1]) {
    lu = offLim[0]; ld = offLim[1]; limitSrc = '證交所官方';
  } else if (prev && prev > 0) {
    const t2 = tickOf(prev);
    lu = Math.floor(prev * 1.1 / t2 + 1e-9) * t2;
    ld = Math.ceil(prev * 0.9 / t2 - 1e-9) * t2;
  }
  const refP = (offLim && offLim[2]) ? offLim[2] : prev;   // 除息日＝除息後參考價
  const offPrev = (offLim && offLim[3]) ? offLim[3] : null; // 官方昨收（除息前）
  const showPrev = offPrev ?? prev;
  if (lu !== null && price !== null) {
    const t3 = tickOf(refP ?? price) || 0.01;
    toUp = Math.round((lu - price) / t3);
    toDn = Math.round((price - ld) / t3);
  }

  /* --- 交易紅綠燈 --- */
  const vol = num(b['總量']);
  const hasMargin = num(finb['券資比']) !== null || num(finb['資使用率']) !== null;
  const liqOk = vol !== null && vol >= 1000;
  const maintain = num(finb['融資維持率']);
  // 證交所名單（sync_disposition.py 落地）
  const tw = D.twse || null;
  const punish = (tw && tw.punish) ? tw.punish[D.code] : null;
  const notice = (tw && tw.notice) ? tw.notice[D.code] : null;
  const twKnown = !!(tw && (tw.punish || tw.notice));
  // 證交所交易旗標（sync_twse_flags.py 落地）：當沖資格改採官方名單
  const dtKnown = !!(fl && fl.daytrade && fl.daytrade.length);
  const dtOk = dtKnown ? fl.daytrade.indexOf(D.code) >= 0 : null;
  const dtHalf = !!(dtOk && fl.dtSusp && fl.dtSusp.indexOf(D.code) >= 0);  // 僅暫停先賣後買
  const altered = (fl && fl.altered) ? fl.altered[D.code] : null;
  const halted = (fl && fl.halted) ? fl.halted[D.code] : null;
  const canDT = hasMargin && liqOk && !punish;
  // 維持率是風險指標，用固定色階而非台股紅漲綠跌，避免誤讀
  const mtColor = maintain === null ? '#64748b'
    : (maintain >= 166 ? '#e2e8f0' : (maintain >= 140 ? '#facc15' : (maintain >= 130 ? '#f97316' : '#ef4444')));
  const mtNote = maintain === null ? ''
    : (maintain < 130 ? ' ⛔追繳' : (maintain < 140 ? ' ⚠️警戒' : (maintain < 166 ? ' 偏低' : ' 安全')));

  const dtTxt = punish ? '不可(處置)'
    : (dtOk === null ? (canDT ? '推定可' : '需確認')
      : (dtOk ? (dtHalf ? '可·先買' : '可') : '不可'));
  const dtLvl = punish ? 0 : (dtOk === null ? (canDT ? 1 : 0) : (dtOk ? 1 : 0));

  const lights = [
    { k: '融資券', ok: hasMargin ? 1 : 0, txt: hasMargin ? '可' : '無資料' },
    { k: '當沖', ok: dtLvl, txt: dtTxt },
    { k: '處置', ok: punish ? 0 : (twKnown ? 1 : -1), txt: punish ? '處置中' : (twKnown ? '非處置' : '未取得') },
    { k: '注意', ok: notice ? 0 : (twKnown ? 1 : -1), txt: notice ? '注意 ' + (notice['count'] || '') + ' 次' : (twKnown ? '非注意' : '未取得') },
    { k: '交割', ok: altered ? 0 : (fl ? 1 : -1), txt: altered ? '全額交割' : (fl ? '正常' : '未取得') },
    { k: '流動性', ok: liqOk ? 1 : 0, txt: vol === null ? '無資料' : vol.toLocaleString() + ' 張' }
  ];
  const lightHTML = lights.map(l => {
    const c = l.ok === 1 ? '#22c55e' : (l.ok === 0 ? '#facc15' : '#64748b');
    const icon = l.ok === 1 ? '✅' : (l.ok === 0 ? '⚠️' : '⬜');
    return `<div style="background:#0f172a;border:1px solid ${c}44;border-radius:6px;padding:6px 8px;text-align:center">
      <div style="font-size:1rem">${icon}</div>
      <div style="font-size:.68rem;color:#94a3b8;margin-top:2px">${l.k}</div>
      <div style="font-size:.72rem;color:${c};font-weight:700">${l.txt}</div>
    </div>`;
  }).join('');

  /* --- 分數拆解 --- */
  const parts = [
    ['技術分', ma['技術分']], ['籌碼分', ma['籌碼分']], ['量能分', ma['量能分']],
    ['價均分', ma['價均分']], ['OBV分', ma['OBV分']]
  ].map(p => [p[0], num(p[1])]);
  const mx = Math.max(1, ...parts.map(p => Math.abs(p[1] || 0)));
  const total = num(ma['專家實戰總分']);
  const barHTML = parts.map(p => {
    const val = p[1];
    const w = val === null ? 0 : Math.abs(val) / mx * 50;
    const pos = val === null ? false : val >= 0;
    const color = pos ? '#ef4444' : '#22c55e';
    return `<div style="display:grid;grid-template-columns:52px 1fr 46px;gap:6px;align-items:center;margin:3px 0">
      <span style="font-size:.72rem;color:#94a3b8">${p[0]}</span>
      <div style="position:relative;height:7px;background:#1e293b;border-radius:4px">
        <div style="position:absolute;left:50%;top:-2px;bottom:-2px;width:1px;background:#475569"></div>
        <div style="position:absolute;top:0;bottom:0;border-radius:4px;background:${color};
          ${pos ? 'left:50%' : 'right:50%'};width:${w}%"></div>
      </div>
      <span style="font-size:.72rem;text-align:right;font-weight:700;color:${val === null ? '#64748b' : color}">${val === null ? '—' : sg(val, 1)}</span>
    </div>`;
  }).join('');

  /* --- 資料新鮮度 --- */
  const fresh = [
    ['實戰總分', ma['日期'], 'd'], ['籌碼集中度', c5['日期'], 'd'], ['三大法人', tm['日期'], 'd'],
    ['估值', v['日期'], 'd'], ['財報', f0['日期'], 'q'], ['融資券', finb['日期'], 'd']
  ].map(f => {
    const a = asOfInfo(f[1], f[2]);
    return `<div style="display:flex;justify-content:space-between;gap:8px;font-size:.72rem;padding:2px 0">
      <span style="color:#94a3b8">${f[0]}</span>
      <span style="color:#64748b">${a.label}</span>
      ${lagDot(a.lag, a.kind)}</div>`;
  }).join('');

  /* --- 未來總經事件 --- */
  const evs = (D.cal || []).map(e => {
    const s = String(e['公布日期'] || '').replace(/\D/g, '');
    if (s.length !== 8) return null;
    const now = new Date();
    const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const days = Math.round((new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) - t0) / 86400000);
    return { md: s.slice(4, 6) + '/' + s.slice(6, 8), days, name: e['指標名稱'] || '',
             time: e['公布時間'] || '', imp: String(e['重要性'] || ''), region: e['國家區域'] || '' };
  }).filter(Boolean);
  const evHTML = evs.length ? `
    <div style="margin-top:10px;border-top:1px solid #1e293b;padding-top:8px">
      <div style="font-size:.76rem;color:#94a3b8;margin-bottom:5px">📅 未來 30 日重要總經事件</div>
      <div style="display:flex;flex-wrap:wrap;gap:6px">
        ${evs.map(e => {
          const hot = e.imp.indexOf('極') >= 0;
          return `<span style="background:${hot ? 'rgba(127,29,29,.35)' : '#0f172a'};border:1px solid ${hot ? 'rgba(239,68,68,.35)' : '#334155'};border-radius:5px;padding:3px 8px;font-size:.72rem;color:#cbd5e1">
            <b style="color:${e.days <= 7 ? '#f87171' : '#94a3b8'}">${e.md}</b>
            <span style="color:#64748b">${e.time}</span> ${e.region} ${e.name}
            <span style="color:#64748b">(${e.days <= 0 ? '今日' : e.days + ' 天後'})</span></span>`;
        }).join('')}
      </div>
    </div>` : '';

  /* --- 除權息（近期／即將）--- */
  const ex = (D.exd && D.exd.byCode) ? D.exd.byCode[D.code] : null;
  let exHTML = '';
  if (ex) {
    const m = /(\d{4})\/(\d{2})\/(\d{2})/.exec(String(ex['date'] || ''));
    if (m) {
      const now0 = new Date();
      const t0 = new Date(now0.getFullYear(), now0.getMonth(), now0.getDate());
      const dd = Math.round((new Date(+m[1], +m[2] - 1, +m[3]) - t0) / 86400000);
      const cash = num(ex['cash']);
      const kindTxt = ex['type'] || '息';
      const when = dd > 0 ? dd + ' 天後' : (dd === 0 ? '今日' : Math.abs(dd) + ' 天前');
      const done = dd <= 0 && dd >= -30;      // 今天或近 30 日內已除權息 → 指標已失真
      const soon = dd > 0 && dd <= 14;
      if (done || soon) {
        const c1 = dd < 0 ? '#f87171' : (dd === 0 ? '#fbbf24' : '#38bdf8');
        const bg = dd < 0 ? 'rgba(239,68,68,.10)' : (dd === 0 ? 'rgba(251,191,36,.10)' : 'rgba(56,189,248,.10)');
        const bd = dd < 0 ? 'rgba(239,68,68,.35)' : (dd === 0 ? 'rgba(251,191,36,.35)' : 'rgba(56,189,248,.35)');
        exHTML = `<div style="margin-top:8px;padding:7px 10px;border-radius:6px;background:${bg};border:1px solid ${bd}">
          <span style="color:${c1};font-weight:700">${done ? '⚠️' : '📅'} ${when}除${kindTxt}${cash ? ' ' + cash + ' 元' : ''}</span>
          <span style="color:#cbd5e1;font-size:.76rem"> — ${ex['date']}${num(ex['stockRatio']) ? '　配股 ' + ex['stockRatio'] : ''}</span>
          ${done ? '<div style="color:#94a3b8;font-size:.7rem;margin-top:2px">除權息後價格出現斷點，KD／均線／乖離等技術指標若未還原權值會失真，判讀請留意。</div>' : ''}
        </div>`;
      }
    }
  }

  return `
  <div class="card" style="--ac:#34d399">
    <h3>🎯 下單決策 <span class="tag">兩平檔數 · 漲跌停距離 · 交易紅綠燈</span></h3>

    <div class="grid" style="grid-template-columns:1fr 1fr;gap:14px">
      <div>
        <div style="font-size:.78rem;color:#94a3b8;margin-bottom:4px">損益兩平（含手續費 6 折）</div>
        <table style="width:100%;border-collapse:collapse;font-size:.75rem">
          <thead><tr style="color:#64748b;font-size:.68rem">
            <th style="text-align:left;padding:2px 6px">情境</th>
            <th style="text-align:right;padding:2px 6px">總成本</th>
            <th style="text-align:right;padding:2px 6px">兩平</th>
            <th style="text-align:right;padding:2px 6px">金額</th>
          </tr></thead>
          <tbody>${caseRows}</tbody>
        </table>
        <div class="hint" style="margin-top:6px">
          現股要賺 <b style="color:#fbbf24">${base.nT ?? '—'} 檔</b>才不虧；
          以本金 ${rk.cap} 萬計算，來回成本約 <b style="color:#fbbf24">${base.pct ? (rk.cap * 10000 * base.pct).toFixed(0) : '—'} 元</b>。
        </div>
      </div>

      <div>
        <div style="font-size:.78rem;color:#94a3b8;margin-bottom:4px">漲跌停距離（tick ${tick} 元 · <span style="color:${limitSrc === '證交所官方' ? '#34d399' : '#f59e0b'}">${limitSrc}</span>）</div>
        ${line('昨收', showPrev, 2)}
        ${refP && showPrev && Math.abs(refP - showPrev) > 1e-9 ? line('除息參考價', refP, 2) : ''}
        <div class="row"><span class="k">漲停 / 跌停</span><span class="v"><span class="up">${lu === null ? '—' : lu.toFixed(2)}</span> / <span class="dn">${ld === null ? '—' : ld.toFixed(2)}</span></span></div>
        <div class="row"><span class="k">距漲停</span><span class="v up">${toUp === null ? '—' : toUp + ' 檔 / ' + (lu - price).toFixed(2) + ' 元'}</span></div>
        <div class="row"><span class="k">距跌停</span><span class="v dn">${toDn === null ? '—' : toDn + ' 檔 / ' + (price - ld).toFixed(2) + ' 元'}</span></div>
        <div class="row"><span class="k">1 檔價值</span><span class="v">${(tick * 1000).toFixed(0)} 元/張</span></div>
        ${maintain !== null ? `<div class="row"><span class="k">融資維持率</span><span class="v" style="color:${mtColor};font-weight:700">${fx(maintain, 1)}%${mtNote}</span></div>` : ''}
      </div>
    </div>

    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(78px,1fr));gap:8px;margin-top:12px">${lightHTML}</div>

    ${halted ? `<div style="margin-top:8px;padding:7px 10px;border-radius:6px;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.4)">
      <span style="color:#f87171;font-weight:700">🛑 暫停交易</span>
      <span style="color:#cbd5e1;font-size:.76rem"> — ${halted.halt} 起停止買賣，預計 ${halted.resume} 恢復</span>
      <div style="color:#94a3b8;font-size:.7rem;margin-top:2px">停牌期間無法成交，任何技術訊號都不成立。</div>
    </div>` : ''}
    ${altered ? `<div style="margin-top:8px;padding:7px 10px;border-radius:6px;background:rgba(239,68,68,.10);border:1px solid rgba(239,68,68,.35)">
      <span style="color:#f87171;font-weight:700">🧾 變更交易（全額交割）</span>
      <span style="color:#cbd5e1;font-size:.76rem"> — ${altered.note}</span>
      <div style="color:#94a3b8;font-size:.7rem;margin-top:2px">下單須先預收券款／圈存，不能融資融券、不能當沖，流動性極差。實際漲跌幅仍以證交所公告為準。</div>
    </div>` : ''}

    ${punish ? `<div style="margin-top:8px;padding:7px 10px;border-radius:6px;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.4)">
      <span style="color:#f87171;font-weight:700">⛔ 處置中</span>
      <span style="color:#cbd5e1;font-size:.76rem"> — ${punish['period'] || ''}　${punish['measure'] || ''}　原因：${punish['reason'] || '—'}</span>
      <div style="color:#94a3b8;font-size:.7rem;margin-top:2px">處置期間改為分盤撮合，流動性大幅下降、不可當沖，分數再高也不宜重倉。</div>
    </div>` : ''}
    ${notice && !punish ? `<div style="margin-top:8px;padding:7px 10px;border-radius:6px;background:rgba(250,204,21,.10);border:1px solid rgba(250,204,21,.35)">
      <span style="color:#facc15;font-weight:700">⚠️ 注意股（累計 ${notice['count'] || '?'} 次）</span>
      <span style="color:#cbd5e1;font-size:.76rem"> — ${notice['info'] || ''}</span>
      <div style="color:#94a3b8;font-size:.7rem;margin-top:2px">連續達注意標準可能進一步被列為處置股。</div>
    </div>` : ''}

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:12px">
      <div>
        <div style="font-size:.78rem;color:#94a3b8;margin-bottom:4px">總分拆解 <span style="color:#64748b">（合計 ${total === null ? '—' : sg(total, 2)}）</span></div>
        ${barHTML}
      </div>
      <div>
        <div style="font-size:.78rem;color:#94a3b8;margin-bottom:4px">資料新鮮度</div>
        ${fresh}
      </div>
    </div>

    ${evHTML}
    ${exHTML}

    <div class="hint">紅漲綠跌為台股慣例。兩平檔數＝股價 × 總成本 ÷ tick 級距無條件進位。
      處置／注意名單來自證交所每日公告（<code>sync_disposition.py</code>，${tw ? tw.updated : '未同步'}）；
      當沖資格、變更交易、停牌、漲跌停價取自證交所 OpenAPI（<code>sync_twse_flags.py</code>，${fl ? fl.updated : '未同步'}，基準日 ${fl && fl.date ? fl.date : '—'}）。
      當沖顯示「可·先買」代表官方暫停先賣後買，只能先買後賣。</div>
  </div>`;
}

/* ============================================================
   集保大戶 vs 散戶剪刀口（stockprice.dbo.equity 原始級距）
   ============================================================ */
function sharkHTML(D) {
  const rows = D.shark || [];
  if (!rows.length) return '';
  const old = rows[rows.length - 1], cur = rows[0];      // rows 為新→舊
  const bNow = num(cur['大戶比']), sNow = num(cur['散戶比']);
  const bOld = num(old['大戶比']), sOld = num(old['散戶比']);
  const pNow = num(cur['散戶人數']), pOld = num(old['散戶人數']);
  const bCnt = num(cur['大戶人數']);
  if (bNow === null || sNow === null) return '';

  const dB = (bOld !== null) ? bNow - bOld : null;
  const dS = (sOld !== null) ? sNow - sOld : null;
  const dP = (pNow !== null && pOld !== null) ? pNow - pOld : null;

  let verdict, vColor, vNote;
  if (dB !== null && dS !== null && dB > 0 && dS < 0) {
    verdict = '籌碼趨於集中'; vColor = '#22c55e';
    vNote = '大戶持股上升、散戶持股下降，剪刀口張開，主力在吃貨。';
  } else if (dB !== null && dS !== null && dB < 0 && dS > 0) {
    verdict = '籌碼趨於渙散'; vColor = '#ef4444';
    vNote = '大戶持股下降、散戶持股上升，籌碼由強手流向弱手，追高風險高。';
  } else {
    verdict = '籌碼中性'; vColor = '#facc15';
    vNote = '大戶與散戶持股變化方向未出現明顯分歧。';
  }

  const delta = (v, d, unit, dg) => {
    if (v === null) return '—';
    const s = d === null ? '' : `<span style="color:${d > 0 ? '#ef4444' : (d < 0 ? '#22c55e' : '#94a3b8')};font-size:.7rem">
      (${d > 0 ? '+' : ''}${d.toFixed(dg)}${unit})</span>`;
    return v.toFixed(dg) + unit + ' ' + s;
  };

  return `
  <div class="card" style="--ac:#22d3ee">
    <h3>🦈 大戶散戶剪刀口 <span class="tag">集保股權分散 · 週資料 ${cur['資料日期'] || ''}</span></h3>
    <div id="shark" style="height:200px;margin:-4px 0 6px"></div>
    <div class="grid" style="grid-template-columns:repeat(3,1fr);gap:10px">
      <div><div style="font-size:.7rem;color:#94a3b8">千張大戶持股比</div>
        <div style="font-size:1rem;font-weight:800;color:#ef4444">${delta(bNow, dB, '%', 2)}</div>
        <div style="font-size:.68rem;color:#64748b">人數 ${bCnt === null ? '—' : bCnt.toLocaleString()}</div></div>
      <div><div style="font-size:.7rem;color:#94a3b8">散戶持股比（10 張以下）</div>
        <div style="font-size:1rem;font-weight:800;color:#38bdf8">${delta(sNow, dS, '%', 2)}</div>
        <div style="font-size:.68rem;color:#64748b">人數 ${pNow === null ? '—' : Math.round(pNow / 10000).toLocaleString() + ' 萬'}</div></div>
      <div><div style="font-size:.7rem;color:#94a3b8">散戶人數變化</div>
        <div style="font-size:1rem;font-weight:800;color:${dP === null ? '#94a3b8' : (dP > 0 ? '#ef4444' : '#22c55e')}">
          ${dP === null ? '—' : (dP > 0 ? '+' : '') + Math.round(dP / 1000).toLocaleString() + ' 千人'}</div>
        <div style="font-size:.68rem;color:#64748b">近 ${rows.length} 期累計</div></div>
    </div>
    <div style="margin-top:8px;padding:7px 10px;border-radius:6px;background:${vColor}18;border:1px solid ${vColor}44">
      <span style="color:${vColor};font-weight:700">${verdict}</span>
      <span style="color:#cbd5e1;font-size:.76rem"> — ${vNote}</span>
    </div>
    <div class="hint">資料源：TDCC 集保股權分散（每週公布）。持股分級 15＝1,000 張以上，1–3＝10 張以下；占比以集保庫存總股數為分母。
      左右兩軸各自縮放，兩線「交叉」僅代表趨勢分歧，<b>不代表數值相等</b>（大戶 84% 與散戶 6% 不在同一量級）。
      剪刀口張開＝籌碼集中，收斂＝籌碼渙散。</div>
  </div>`;
}

function drawShark(rows) {
  const el = $('shark');
  if (!el || !rows || !rows.length) return;
  const rs = rows.slice().reverse();                      // 舊 → 新
  const labels = rs.map(r => { const s = String(r['資料日期'] || ''); return s.slice(4, 6) + '/' + s.slice(6, 8); });
  const big = rs.map(r => num(r['大戶比']));
  const small = rs.map(r => num(r['散戶比']));

  const prev = echarts.getInstanceByDom(el);
  if (prev) prev.dispose();
  const c = echarts.init(el);
  c.setOption({
    backgroundColor: 'transparent',
    animation: false,
    tooltip: {
      trigger: 'axis', backgroundColor: 'rgba(10,18,32,.95)', borderColor: '#243247',
      textStyle: { color: '#cbd5e1', fontSize: 11 },
    },
    legend: { data: ['千張大戶', '散戶(≤10張)'], top: 0, textStyle: { color: '#7f8ea3', fontSize: 10 },
      itemWidth: 12, itemHeight: 8 },
    grid: { left: 46, right: 46, top: 26, bottom: 22 },
    xAxis: { type: 'category', data: labels, boundaryGap: false,
      axisLine: { lineStyle: { color: '#243247' } },
      axisLabel: { color: '#7f8ea3', fontSize: 9 } },
    yAxis: [
      { type: 'value', scale: true, name: '大戶%', nameTextStyle: { color: '#ef4444', fontSize: 9 },
        axisLine: { show: false }, axisLabel: { color: '#ef4444', fontSize: 9 },
        splitLine: { lineStyle: { color: 'rgba(36,50,71,.55)' } } },
      { type: 'value', scale: true, name: '散戶%', nameTextStyle: { color: '#38bdf8', fontSize: 9 },
        axisLine: { show: false }, axisLabel: { color: '#38bdf8', fontSize: 9 }, splitLine: { show: false } },
    ],
    series: [
      { name: '千張大戶', type: 'line', yAxisIndex: 0, data: big, smooth: true, showSymbol: true,
        symbolSize: 3, lineStyle: { width: 1.8, color: '#ef4444' }, itemStyle: { color: '#ef4444' },
        areaStyle: { color: 'rgba(239,68,68,.10)' } },
      { name: '散戶(≤10張)', type: 'line', yAxisIndex: 1, data: small, smooth: true, showSymbol: true,
        symbolSize: 3, lineStyle: { width: 1.8, color: '#38bdf8' }, itemStyle: { color: '#38bdf8' },
        areaStyle: { color: 'rgba(56,189,248,.10)' } },
    ],
  });
  window.addEventListener('resize', () => c.resize());
}

function boardHTML(D) {
  const mb = D.momB || {}, gb = D.gemB || {}, bh = D.boardH || {};
  const mRank = num(mb['Rank']), gRank = num(gb['Rank']);
  const mTimes = num(bh['動能上榜']), gTimes = num(bh['珍珠上榜']);
  const mBest = num(bh['動能最佳']), gBest = num(bh['珍珠最佳']);
  const baseDate = bh['基準日'] || mb['TradeDate'] || gb['TradeDate'] || '';

  const pill = (t, c) => `<span style="display:inline-block;background:${c}22;border:1px solid ${c}55;color:${c};border-radius:5px;padding:2px 7px;font-size:.72rem;margin:2px 3px 2px 0">${t}</span>`;

  const tactics = String(mb['TriggeredTactics'] || gb['TriggeredTactics'] || '')
    .split(';').map(s => s.trim()).filter(Boolean);

  // 血統：TemplateID>=258 記為現代核武，其餘經典傳承
  const legacy = num(mb['LegacyHits']), modern = num(mb['DeepSeekHits']);

  const momBlock = mRank !== null ? `
    <div class="row"><span class="k">動能共振榜</span><span class="v up">第 ${mRank} 名</span></div>
    ${line('總積分', mb['TotalScore'], 1)}
    ${line('得票數', mb['TotalHits'], 0)}
    <div class="row"><span class="k">血統</span><span class="v">經典 ${legacy ?? 0} · 現代 ${modern ?? 0}</span></div>
    <div class="row"><span class="k">共振等級</span><span class="v">${mb['ResonanceTag'] || '—'}</span></div>
    <div class="row"><span class="k">近 20 日</span><span class="v">上榜 ${mTimes ?? 0} 次${mBest !== null ? ' · 最佳 #' + mBest : ''}</span></div>`
    : `<div class="row"><span class="k">動能共振榜</span><span class="v" style="color:#64748b">未上榜</span></div>
       <div class="hint">此檔未被足夠策略同時選中（需進入各策略前 30 名才計票）。</div>`;

  const gemBlock = gRank !== null ? `
    <div class="row"><span class="k">潛力珍珠榜</span><span class="v up">第 ${gRank} 名</span></div>
    ${line('潛力評分', gb['GemsScore'], 1)}
    <div class="row"><span class="k">珍珠標籤</span><span class="v">${gb['GemsTag'] || '—'}</span></div>
    ${line('距高點跌幅', gb['DrawdownPct'], 1)}
    ${line('營收年增', gb['RevGrowthYoY'], 1)}
    ${line('本益比', gb['PE'], 2)}
    ${line('殖利率', gb['YieldPercent'], 2)}
    ${line('ROE', gb['ROE'], 2)}
    <div class="row"><span class="k">近 20 日</span><span class="v">上榜 ${gTimes ?? 0} 次${gBest !== null ? ' · 最佳 #' + gBest : ''}</span></div>`
    : `<div class="row"><span class="k">潛力珍珠榜</span><span class="v" style="color:#64748b">未上榜</span></div>
       <div class="hint">珍珠榜針對「腰斬整理 ✕ 營收爆發 ✕ 高息防禦」型標的，強勢股通常不在此榜。</div>`;

  const tacticsBlock = tactics.length ? `
    <div style="margin-top:10px">
      <div style="font-size:.78rem;color:#94a3b8;margin-bottom:4px">命中戰術 ${tactics.length} 條</div>
      <div style="max-height:96px;overflow-y:auto;background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:6px">
        ${tactics.map(t => pill(t, t.includes('現代核武') ? '#38bdf8' : '#a78bfa')).join('')}
      </div>
    </div>` : '';

  return `
  <div class="card" style="--ac:#f472b6">
    <h3>🏆 雙榜戰情 <span class="tag">量化共振雙榜 · 基準日 ${baseDate || '—'}</span></h3>
    <div class="grid" style="grid-template-columns:1fr 1fr;gap:14px;margin-top:4px">
      <div>${momBlock}</div>
      <div>${gemBlock}</div>
    </div>
    ${tacticsBlock}
    <div class="hint">雙榜由全庫策略同時掃描投票產生：每支策略取前 30 名，前 5 名 1.5 分、6–15 名 1.2 分、其餘 1.0 分。票數越多代表越多策略同時認同。</div>
  </div>`;
}

function render(D) {
  const b = D.basic || {}, ma = D.ma || {}, c5 = D.chips || {}, au = D.audit || {};
  const pk = D.pk || {}, rs = D.reso || {}, v = D.val || {}, tm = D.tm || {};
  const fo = D.foreign || {}, rv = D.rev || {};
  const f0 = (D.fin && D.fin[0]) || {}, f1 = (D.fin && D.fin[1]) || {};
  const fd = D.funda || {}, it = D.intra || {}, tp = D.top || {};

  const name = (b['名稱'] || ma['名稱'] || '').trim();
  const price = num(b['成交價']) ?? num(ma['盤中現價']);
  const chg = num(b['漲跌']);
  const chgP = num(b['漲幅']);

  const html = [];

  /* ---- 身份卡 ---- */
  const concepts = (ma['具體概念'] || '').split(/[|｜、]/).map(s => s.trim()).filter(Boolean).slice(0, 10);

  // 產業地位：盤中快取（最新）→ StockFundamental → 高價股清單；
  // 產業地位本身只收錄約 28%，缺值時退回「營業焦點」（覆蓋 99.9%），再不行才用高價股清單的核心利基。
  const posRaw = String(it['產業地位'] || fd['產業地位'] || tp['產業地位'] || '').trim();
  const posFocus = (!posRaw && String(fd['營業焦點'] || '').trim()) ? String(fd['營業焦點']).trim() : '';
  const posTxt = posRaw || posFocus || String(tp['核心利基與願景'] || '').trim();
  const posLabel = posFocus ? '營業焦點' : '產業地位';
  const subInd = String(it['細產業名稱'] || fd['細產業名稱'] || tp['產業分類'] || b['產業分類'] || '').trim();
  const posSrc = it['產業地位'] ? '盤中快取'
    : (fd['產業地位'] ? '理財寶 ' + (fd['日期'] || '')
      : (tp['產業地位'] ? '高價股清單 ' + (tp['日期'] || '')
        : (posFocus ? '理財寶' : (posTxt ? '高價股清單' : ''))));
  const yTot = num(it['舊專家實戰總分']);
  const tTot = num(it['預估今日總分']);
  const dTot = num(it['實戰總分變化']);
  html.push(`
  <div class="idcard">
    <div class="id-top">
      <span class="code">${D.code}</span>
      <span class="name">${name || '—'}</span>
      <span class="ind">${(b['產業分類'] || ma['產業分類'] || '—')}</span>
      <span class="ind">${(b['交易所分類'] || '')}</span>
      <button id="fav" class="favbtn" type="button">☆ 加入自選</button>
    </div>
    <div class="id-price">
      <span class="px ${cls(chg)}">${fx(price)}</span>
      <span class="chg ${cls(chg)}">${sg(chg)}　${sg(chgP)}%</span>
    </div>
    <div class="id-grid">
      ${cell('開盤', fx(b['開盤價']))}${cell('最高', fx(b['最高']))}${cell('最低', fx(b['最低']))}
      ${cell('總量(張)', num(b['總量']) === null ? '—' : num(b['總量']).toLocaleString())}
      ${cell('股本(億)', fx(b['股本億'], 1))}${cell('市值(億)', num(b['市值億']) === null ? '—' : Math.round(num(b['市值億'])).toLocaleString())}
      ${cell('上市年數', fx(b['上市櫃年數'], 0))}${cell('量倍數', fx(ma['量倍數']))}
      ${cell('5日乖離', sg(ma['價五日乖離']) + '%')}
    </div>
    ${posTxt ? `<div class="idpos">
      <span class="ip-k">🏷 ${posLabel}</span>
      <span class="ip-v">${posTxt}</span>
      <span class="ip-sub">${subInd}${fd['財務信評'] ? ' ｜ 財務信評 ' + fd['財務信評'] : ''}${num(fd['存續年度']) ? ' ｜ 存續 ' + num(fd['存續年度']).toFixed(0) + ' 年' : ''}${posSrc ? ' ｜ ' + posSrc : ''}</span>
    </div>` : ''}
    ${tTot !== null ? `<div class="idintra">
      <span class="k">📡 盤中即時預估</span>
      <span>昨 <b class="${cls(yTot)}">${sg(yTot, 1)}</b> → 今 <b class="${cls(tTot)}">${sg(tTot, 1)}</b>（躍升 <b class="${cls(dTot)}">${sg(dTot, 1)}</b>）</span>
      <span style="color:#94a3b8">${it['新搬運_60分K'] || ''}</span>
      <span style="margin-left:auto;color:#7f8ea3">更新 ${String(it['更新時間'] || '').slice(11, 19)}</span>
    </div>` : ''}
    ${concepts.length ? `<div class="concepts">${concepts.map(c => `<span>${c}</span>`).join('')}</div>` : ''}
  </div>`);
  /* ---- 決策橫幅：這一檔「現在能不能買」 ---- */
  html.push(verdictHTML(decide(D), D));

  /* ---- 雙榜戰情：全市場策略投票結果 ---- */
  html.push(boardHTML(D));

  /* ---- 下單決策：兩平檔數 / 漲跌停距離 / 紅綠燈 / 分數拆解 ---- */
  html.push(tradePanelHTML(D));

  /* ---- 集保大戶散戶剪刀口 ---- */
  html.push(sharkHTML(D));

  /* ---- 第一排：實戰總分 / 籌碼集中度 / 多維因子 ---- */
  html.push(`<div class="sec-t"><span class="bar-l"></span>核心三視角<span class="cnt">實戰總分 ✕ 主力籌碼 ✕ 因子共振</span></div>`);
  html.push(`<div class="grid g3">`);

  // 實戰總分
  const total = num(ma['專家實戰總分']);
  html.push(`
  <div class="card" style="--ac:#fb923c">
    <h3>⚖️ 籌碼與實戰總分 <span class="tag">MasterStockAnalysis · ${ma['日期'] || '—'}</span></h3>
    <div class="big"><span class="n ${cls(total)}">${sg(total, 1)}</span><span class="u">分</span></div>
    <div class="row"><span class="k">實戰標籤</span><span class="v ${total > 0 ? 'up' : (total < 0 ? 'dn' : 'fl')}">${ma['實戰標籤'] || '—'}</span></div>
    ${line('技術分', ma['技術分'], 1)}${line('籌碼分', ma['籌碼分'], 1)}${line('量能分', ma['量能分'], 1)}
    ${line('價均分', ma['價均分'], 1)}${line('OBV 分', ma['OBV分'], 1)}
    <div class="hint">總分為三項因子加權後的實戰評分；正值偏多、負值偏空。標籤為系統依分數區間自動判定。</div>
  </div>`);

  // 籌碼集中度
  const grads = [['1日', c5['集中度1日']], ['5日', c5['集中度5日']], ['10日', c5['集中度10日']],
                 ['20日', c5['集中度20日']], ['60日', c5['集中度60日']],
                 ['120日', c5['集中度120日']], ['240日', c5['集中度240日']]];
  const maxAbs = Math.max(1, ...grads.map(g => Math.abs(num(g[1]) || 0)));
  html.push(`
  <div class="card" style="--ac:#38bdf8">
    <h3>🐋 主力籌碼集中度 <span class="tag">Chips5 · ${c5['日期'] || '—'}</span></h3>
    <div class="row" style="border-bottom:0;padding-top:0">
      <span class="k">籌碼健康分</span>
      <span class="v ${num(au['籌碼健康分']) >= 60 ? 'up' : (num(au['籌碼健康分']) >= 40 ? 'fl' : 'dn')}">
        ${au['籌碼健康分'] ?? '—'}　<span style="font-weight:400;color:#94a3b8">${au['診斷狀態'] || ''}</span>
      </span>
    </div>
    <div style="margin:10px 0 12px">
      ${grads.map(([k, val]) => {
        const n = num(val), w = n === null ? 0 : Math.min(100, Math.abs(n) / maxAbs * 100);
        const col = n === null ? '#64748b' : (n > 0 ? UP : DN);
        return `<div class="chiprow"><span class="lbl">${k}集中</span>
          <span class="track"><span class="fill" style="width:${w}%;background:${col};left:${n > 0 ? '0' : 'auto'};right:${n > 0 ? 'auto' : '0'}"></span></span>
          <span class="val ${cls(n)}">${sg(n, 1)}</span></div>`;
      }).join('')}
    </div>
    ${line('散戶變動%', au['散戶變動%'])}${line('特大戶變動%', au['特大戶變動%'])}${line('中實戶變動%', au['中實戶變動%'])}
    <div class="hint">集中度為正＝籌碼往大戶集中；連續多梯度為正才是「真收貨」。金牌股：${au['是否為金牌股'] === true || au['是否為金牌股'] === 'True' ? '✅ 是' : '否'}</div>
  </div>`);

  // 多維因子
  const hit = num(rs['HitCount']) || 0;
  html.push(`
  <div class="card" style="--ac:#c084fc">
    <h3>🌌 多維因子共振 <span class="tag">ResonanceMultiFactor · ${rs['日期'] || '—'}</span></h3>
    <div class="row" style="border-bottom:0;padding-top:0">
      <span class="k">共振等級</span>
      <span class="v" style="color:${hit >= 3 ? '#f87171' : (hit >= 2 ? '#fbbf24' : '#94a3b8')}">${rs['ResonanceTag'] || '—'}</span>
    </div>
    <div class="dims" style="margin:10px 0 12px">
      ${dim('A 雙動能', rs['DimA_Status'], rs['DimA_DualMomentum'])}
      ${dim('B OBV 星號', rs['DimB_Status'], rs['DimB_OBVStar'])}
      ${dim('C 價格星號', rs['DimC_Status'], rs['DimC_PriceStar'])}
      ${dim('D 彩虹共振', rs['DimD_Status'], rs['DimD_RainbowScore'])}
    </div>
    ${line('命中因子數', hit, 0)}
    <div class="hint">四維各自獨立判定，命中 3 項以上才是「多因子共振」，通常是波段起漲的必要條件（非充分條件）。</div>
  </div>`);
  html.push(`</div>`);

  /* ---- 動能軌跡：這檔最近是在轉強還是轉弱 ---- */
  const H = (D.hist || []).slice().sort((a, b) => (num(a['日期']) || 0) - (num(b['日期']) || 0));
  if (H.length >= 10) {
    const last = H[H.length - 1], back5 = H[Math.max(0, H.length - 6)];
    const d5 = (num(last['專家實戰總分']) ?? 0) - (num(back5['專家實戰總分']) ?? 0);
    const upDays = H.slice(-10).filter(r => (num(r['專家實戰總分']) ?? 0) > 0).length;
    const lastStand = num(last['站均']);
    html.push(`
    <div class="sec-t"><span class="bar-l"></span>動能軌跡<span class="cnt">近 ${H.length} 個交易日 ✕ 總分 / 集中度 / 站均</span></div>
    <div class="chartbox">
      <div class="chart-hd">
        <span>📉 實戰總分與主力籌碼軌跡</span>
        <span style="font-size:.7rem;color:#94a3b8">
          近 5 日總分 <b class="${cls(d5)}">${sg(d5, 1)}</b>　｜　
          近 10 日多頭天數 <b style="color:#7dd3fc">${upDays}/10</b>　｜　
          最新站均 <b style="color:#cbd5e1">${lastStand === null ? '—' : lastStand}</b>
        </span>
      </div>
      <div id="c5" class="chart" style="height:280px"></div>
    </div>`);
  }

  /* ---- 族群相對強弱：同細產業 PK ---- */
  html.push(peerSectionHTML(D));

  /* ---- 第二排：3-Way PK / 營收 EPS ---- */
  html.push(`<div class="sec-t"><span class="bar-l"></span>歷史戰場 ✕ 基本面<span class="cnt">3-Way 勝率 ✕ 營收 EPS 三率</span></div>`);
  html.push(`<div class="grid g2">`);

  const w5 = num(pk['WinRate_5MA']), w10 = num(pk['WinRate_10MA']), w20 = num(pk['WinRate_20MA']);
  const winIdx = (w20 ?? 0) >= (w10 ?? 0) && (w20 ?? 0) >= (w5 ?? 0) ? 3 : ((w10 ?? 0) >= (w5 ?? 0) ? 2 : 1);
  html.push(`
  <div class="card" style="--ac:#fbbf24">
    <h3>🏛 3-Way 歷史戰場實測 PK <span class="tag">StockPersonality_3Exits · ${pk['更新日期'] || '—'}</span></h3>
    <table class="pk">
      <tr><th>出場策略</th><th>勝率</th><th>期望值</th><th>樣本</th></tr>
      <tr class="${winIdx === 1 ? 'win' : ''}"><td>⭐ 5MA 離場（極短線）</td><td>${fx(w5, 1)}%</td><td class="${cls(pk['Return_5MA'])}">${sg(pk['Return_5MA'])}%</td><td>${pk['完成交易次數'] || '—'}</td></tr>
      <tr class="${winIdx === 2 ? 'win' : ''}"><td>⚡ 10MA 離場（強勢防守）</td><td>${fx(w10, 1)}%</td><td class="${cls(pk['Return_10MA'])}">${sg(pk['Return_10MA'])}%</td><td>${pk['完成交易次數'] || '—'}</td></tr>
      <tr class="${winIdx === 3 ? 'win' : ''}"><td>🔥 20MA 離場（波段主升）</td><td>${fx(w20, 1)}%</td><td class="${cls(pk['Return_20MA'])}">${sg(pk['Return_20MA'])}%</td><td>${pk['完成交易次數'] || '—'}</td></tr>
    </table>
    <div class="row" style="margin-top:10px"><span class="k">系統最適戰術評定</span>
      <span class="v" style="color:#fcd34d">${pk['OptimalExit'] || '—'}</span></div>
    <div class="hint">以該股「自己的歷史」回測三種出場法的勝率與期望值 —— 同一支策略在別檔賺、在這檔可能不賺，這張表就是用來校正這件事。</div>
  </div>`);

  const eps = num(f0['EPS累計']), epsQ = num(f0['EPS']), epsPrev = num(f0['EPS累計上季']);
  const yoy = num(rv['最新公告營收年增']), mom = num(rv['最新公告營收月增']);
  html.push(`
  <div class="card" style="--ac:#4ade80">
    <h3>📈 營收與獲利三率 <span class="tag">financesum ${f0['日期'] || '—'} · 營收 ${rv['營收數據月份'] || '—'}</span></h3>
    <div class="grid g2" style="gap:10px;margin-bottom:10px">
      <div class="it" style="background:rgba(255,255,255,.035);border:1px solid var(--line);border-radius:10px;padding:10px 12px">
        <div style="font-size:.66rem;color:var(--dim)">最新月營收 年增 YoY</div>
        <div style="font-size:1.5rem;font-weight:800" class="${cls(yoy)}">${sg(yoy, 1)}%</div>
      </div>
      <div class="it" style="background:rgba(255,255,255,.035);border:1px solid var(--line);border-radius:10px;padding:10px 12px">
        <div style="font-size:.66rem;color:var(--dim)">最新月營收 月增 MoM</div>
        <div style="font-size:1.5rem;font-weight:800" class="${cls(mom)}">${sg(mom, 1)}%</div>
      </div>
    </div>
    ${line('EPS 累計(元)', eps)}${line('單季 EPS(元)', epsQ)}${line('上季 EPS 累計(元)', epsPrev)}
    ${line('毛利率%', f0['毛利率'], 2, f0['毛利率上季'])}${line('營業利益率%', f0['營業利益率'], 2, f0['營業利益率上季'])}
    ${line('ROE%', f0['ROE'])}${line('ROA%', f0['ROA'])}
    ${line('負債比率%', f0['負債比率'], 2, f0['負債比率上季'])}
    ${lineB('稅後純益', f0['稅後純益'])}
    <div class="hint">括號內為「上季」對照。毛利率／營益率連續兩季走高＝本業轉強；ROE 搭配負債比率看，高 ROE 若是靠槓桿撐起來的要打折。</div>
  </div>`);
  html.push(`</div>`);

  /* ---- 第三排：估值 / 法人 ---- */
  html.push(`<div class="sec-t"><span class="bar-l"></span>估值 ✕ 法人動向<span class="cnt">本益比 ✕ 殖利率 ✕ 三大法人</span></div>`);
  html.push(`<div class="grid g2">`);

  const pe = num(v['本益比預估']), pe4 = num(v['本益比近四季']), pb = num(v['股價淨值比']), dy = num(v['現金殖利率']);
  const peTag = pe === null ? '—' : (pe < 12 ? '偏低' : (pe < 20 ? '合理' : (pe < 30 ? '偏高' : '昂貴')));
  const peCol = pe === null ? 'fl' : (pe < 12 ? 'dn' : (pe < 20 ? 'fl' : 'up'));
  html.push(`
  <div class="card" style="--ac:#38bdf8">
    <h3>💎 估值水位 <span class="tag">value · ${v['日期'] || '—'}</span></h3>
    <div class="big"><span class="n ${peCol}">${fx(pe, 1)}</span><span class="u">倍（預估本益比）</span>
      <span style="font-size:.72rem;padding:2px 9px;border-radius:999px;background:rgba(56,189,248,.12);color:#7dd3fc">${peTag}</span></div>
    ${line('本益比(近四季)', pe4, 1)}${line('股價淨值比', pb, 2)}
    ${line('現金殖利率%', dy, 2)}
    ${(pe !== null && pe4) ? line('預估／近四季本益比差%', (pe / pe4 - 1) * 100, 1) : ''}
    <div class="hint">預估本益比低於近四季＝市場預期明年獲利成長（分子用未來 EPS）。殖利率搭配獲利成長看，才不會買到「高息但衰退」的陷阱。</div>
  </div>`);

  html.push(`
  <div class="card" style="--ac:#fb923c">
    <h3>🏦 三大法人動向 <span class="tag">threemasternumber · ${tm['日期'] || '—'}</span></h3>
    <div class="grid g2" style="gap:8px;margin-bottom:10px">
      ${mini('外資(張)', tm['外資'])}${mini('投信(張)', tm['投信'])}
      ${mini('自營商(張)', tm['自營商'])}${mini('三大法人合計', tm['三大法人'])}
    </div>
    ${line('外資 3 日合計', tm['外資3日合計'], 0)}${line('外資 10 日合計', tm['外資10日合計'], 0)}
    ${line('投信 3 日合計', tm['投信3日合計'], 0)}${line('投信 10 日合計', tm['投信10日合計'], 0)}
    ${line('三大法人 3 日合計', tm['法人3日合計'], 0)}${line('三大法人 10 日合計', tm['法人10日合計'], 0)}
    <div style="border-top:1px solid var(--line);margin:10px 0 4px"></div>
    ${line('外資持股比率%', fo['持股比率'], 2)}${line('外資連買天數', fo['連買天'], 0)}
    ${line('外資持股成本', fo['持股成本'])}
    ${line('買賣超 5 日(億)', fo['買賣超億元5日'])}${line('買賣超 20 日(億)', fo['買賣超億元20日'])}
    <div class="hint">張數為當日買賣超；合計欄為連續 N 日累計。外資持股比率來自 Foreigner（該表無日期欄，以成交價 ${fx(fo['成交價'])} 判別快照新舊）。</div>
  </div>`);
  html.push(`</div>`);

  /* ---- 第四排：技術指標 / 融資券 / 庫存週數 ---- */
  html.push(`<div class="sec-t"><span class="bar-l"></span>技術與籌碼細節<span class="cnt">KD ✕ MACD ✕ OBV ✕ 融資券 ✕ 庫存週數</span></div>`);
  html.push(`<div class="grid g3">`);

  const k9 = num(ma['k9']), d9 = num(ma['d9']);
  html.push(`
  <div class="card" style="--ac:#c084fc">
    <h3>📊 技術指標 <span class="tag">日 / 週 / 月 KD</span></h3>
    ${line('日 K9', k9, 2)}${line('日 D9', d9, 2)}
    <div class="row"><span class="k">日 KD 狀態</span><span class="v ${k9 !== null && d9 !== null ? (k9 > d9 ? 'up' : 'dn') : 'fl'}">${k9 !== null && d9 !== null ? (k9 > d9 ? 'K 在 D 之上（偏多）' : 'K 在 D 之下（偏空）') : '—'}</span></div>
    ${line('週 K9', ma['週k9'], 2)}${line('週 D9', ma['週d9'], 2)}
    ${line('月 K9', ma['月k9'], 2)}${line('月 D9', ma['月d9'], 2)}
    <div style="border-top:1px solid var(--line);margin:8px 0 4px"></div>
    ${line('MACD', ma['macd'], 3)}${line('紅綠棒值', ma['紅綠棒值'], 3)}
    ${lineB('OBV 淨額', ma['obv淨額'])}
    ${lineB('OBV 5 日均', ma['obv5日均線'])}
    ${lineB('OBV 34 日均', ma['obv34日均線'])}
    ${line('OBV 累積金叉', ma['obv累積金叉次數'], 0)}
  </div>`);

  html.push(`
  <div class="card" style="--ac:#fbbf24">
    <h3>💳 融資券與均線站位 <span class="tag">資券使用率 · 金叉次數</span></h3>
    ${line('融資使用率%', ma['資使用率'], 2)}${line('融資黃金交叉', ma['資使用率黃金交叉次數'], 0)}
    ${line('融券使用率%', ma['券使用率'], 2)}${line('融券黃金交叉', ma['券使用率黃金交叉次數'], 0)}
    ${line('券資比', ma['券資比'], 2)}${line('券資比黃金交叉', ma['券資比黃金交叉次數'], 0)}
    <div style="border-top:1px solid var(--line);margin:8px 0 4px"></div>
    <div class="row"><span class="k">站均</span><span class="v ${num(ma['站均']) > 0 ? 'up' : 'dn'}">${num(ma['站均']) ?? '—'} 條均線之上</span></div>
    ${line('均價黃金交叉', ma['均價黃金交叉次數'], 0)}${line('均量黃金交叉', ma['均量黃金交叉次數'], 0)}
    ${line('三大法人金叉', ma['三大法人黃金交叉次數'], 0)}
    ${line('外資金叉', ma['外資黃金交叉次數'], 0)}${line('投信金叉', ma['投信黃金交叉次數'], 0)}
    <div class="hint">券資比高＋股價不跌＝空方被套；站均條數是「幾條均線在價格之下」，數字越大越強勢。</div>
  </div>`);

  const wk = ['一週庫存比率', '二週庫存比率', '三週庫存比率', '四週庫存比率', '五週庫存比率', '六週庫存比率', '七週庫存比率'];
  const wkv = wk.map(k => num(ma[k]));
  const wkTrend = (() => {
    const v2 = wkv.filter(x => x !== null);
    if (v2.length < 2) return '—';
    return v2[v2.length - 1] < v2[0] ? '去化中（下降）' : '累積中（上升）';
  })();
  html.push(`
  <div class="card" style="--ac:#4ade80">
    <h3>📦 庫存週數與產業鏈 <span class="tag">1~7 週庫存比率</span></h3>
    ${line('1 週庫存比率', ma['一週庫存比率'], 2)}${line('2 週庫存比率', ma['二週庫存比率'], 2)}
    ${line('3 週庫存比率', ma['三週庫存比率'], 2)}${line('4 週庫存比率', ma['四週庫存比率'], 2)}
    ${line('5 週庫存比率', ma['五週庫存比率'], 2)}${line('6 週庫存比率', ma['六週庫存比率'], 2)}
    ${line('7 週庫存比率', ma['七週庫存比率'], 2)}
    <div class="row"><span class="k">庫存趨勢</span><span class="v">${wkTrend}</span></div>
    <div style="border-top:1px solid var(--line);margin:8px 0 4px"></div>
    <div style="font-size:.7rem;color:var(--dim);line-height:1.7">
      <b style="color:#94a3b8">營業焦點</b><br>${fd['營業焦點'] || '—'}<br><br>
      <b style="color:#94a3b8">經營項目</b><br>${fd['經營項目'] || '—'}<br><br>
      <b style="color:#94a3b8">產業價值鏈</b><br>${(ma['產業價值鏈資訊'] || '—').replace(/\|/g, ' ｜ ')}<br><br>
      <b style="color:#94a3b8">具體概念</b><br>${(ma['具體概念'] || '—').replace(/\|/g, ' ｜ ')}
    </div>
  </div>`);
  html.push(`</div>`);

  /* ---- 四聯動圖表 ---- */
  html.push(`<div class="sec-t"><span class="bar-l"></span>四聯動圖表<span class="cnt">K線 ✕ 量能 ✕ OBV ✕ 三大法人（同軸連動）</span></div>`);
  html.push(`
  <div class="chartbox">
    <div class="chart-hd">
      <span>📈 ${D.code} ${name} — 日 K 與均線結構</span>
      <span class="rng">
        <button data-d="180" class="${curRange === 180 ? 'on' : ''}">半年</button>
        <button data-d="400" class="${curRange === 400 ? 'on' : ''}">一年</button>
        <button data-d="800" class="${curRange === 800 ? 'on' : ''}">兩年</button>
      </span>
    </div>
    <div id="c1" class="chart"></div>
  </div>
  <div class="chartbox">
    <div class="chart-hd"><span>📊 成交量（張）</span><span style="font-size:.68rem;color:#7f8ea3">紅棒＝收漲　綠棒＝收跌</span></div>
    <div id="c2" class="chart sm"></div>
  </div>
  <div class="chartbox">
    <div class="chart-hd"><span>🌊 OBV 能量潮</span><span style="font-size:.68rem;color:#7f8ea3">OBV 淨額 ✕ 5 日 ✕ 34 日均</span></div>
    <div id="c3" class="chart sm"></div>
  </div>
  <div class="chartbox">
    <div class="chart-hd"><span>🏦 三大法人累計動能</span><span style="font-size:.68rem;color:#7f8ea3">三大法人 ✕ 外資 ✕ 投信（5 日均）</span></div>
    <div id="c4" class="chart sm"></div>
  </div>`);

  $('app').innerHTML = html.join('');

  // 自選星
  const fb = $('fav');
  if (fb) { syncFavBtn(D.code); fb.onclick = () => toggleFav(D.code, name); }

  // 族群表格：點列直接切換掃描
  document.querySelectorAll('table.peer tbody tr').forEach(tr => {
    tr.onclick = () => {
      const c = tr.dataset.c;
      if (c && c !== String(D.code)) { $('q').value = c; scan(c); }
    };
  });

  // 族群很大時（如 IC 設計 80+ 檔），自動把「本檔」滾到視窗中央，不然要自己找
  const pw = document.querySelector('.peerwrap'), meRow = pw && pw.querySelector('tr.me');
  if (pw && meRow) pw.scrollTop = Math.max(0, meRow.offsetTop - pw.clientHeight / 2 + meRow.offsetHeight / 2);

  // 區間切換
  document.querySelectorAll('.rng button').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.rng button').forEach(x => x.classList.remove('on'));
      btn.classList.add('on');
      curRange = Number(btn.dataset.d);
      scan(D.code);
    };
  });

  drawCharts(D.chart, name);
  drawShark(D.shark);
  drawTrend(H);
}

/* ============================================================
   族群相對強弱：同一細產業的資金輪動位置
   ------------------------------------------------------------
   策略意義：個股再強，若錢不在這個族群身上，勝率也會被拖累。
   這裡把同產業每檔的「實戰總分 / 集中度 / 量倍數 / 站均」排成一列，
   直接回答「這檔在族群裡是龍頭、跟風、還是落後補漲」。
   ============================================================ */
function peerSectionHTML(D) {
  const me = String(D.code).trim();
  const rows = (D.peer || []).filter(r => r && r['代號']);
  if (rows.length < 2) return '';

  const todayInt = (() => { const d = new Date();
    return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); })();
  const gap = r => { const dt = num(r['日期']); return dt === null ? 9999 : todayInt - dt; };

  // 資料日超過 14 天的（停牌／停更）先剔除，避免殭屍列污染排名
  const fresh = rows.filter(r => gap(r) <= 14 && gap(r) >= -1);
  const use = fresh.length >= 2 ? fresh : rows;
  const sorted = use.slice().sort((a, b) => (num(b['專家實戰總分']) ?? -1e9) - (num(a['專家實戰總分']) ?? -1e9));

  const idx = sorted.findIndex(r => String(r['代號']).trim() === me);
  const rank = idx >= 0 ? idx + 1 : null;
  const totSum = sorted.reduce((s, r) => s + (num(r['專家實戰總分']) || 0), 0);
  const avg = totSum / sorted.length;
  const myTot = num((D.ma || {})['專家實戰總分']);
  const diff = myTot === null ? null : myTot - avg;
  const grp = (D.ma || {})['產業分類'] || (D.basic || {})['產業分類'] || '同族群';

  const rankColor = rank === null ? '#94a3b8'
    : (rank <= Math.ceil(sorted.length / 3) ? '#f87171'
      : (rank > Math.ceil(sorted.length * 2 / 3) ? '#4ade80' : '#fbbf24'));

  const rowsHTML = sorted.map((r, i) => {
    const c = String(r['代號']).trim();
    const isMe = c === me;
    const stale = gap(r) > 7;
    const stand = num(r['站均']);
    const pos = String(r['產業地位'] || '').trim().replace(/"/g, '&quot;');
    return `<tr class="${isMe ? 'me' : ''}" data-c="${c}">
      <td><span class="rank ${i === 0 ? 'r1' : (i === 1 ? 'r2' : (i === 2 ? 'r3' : ''))}">${i + 1}</span></td>
      <td><div>${c} ${(r['名稱'] || '').trim()}${stale ? ' <span style="color:#fbbf24;font-size:.62rem">※</span>' : ''}</div>
        ${pos ? `<div class="pos" title="${pos}">${pos}</div>` : ''}</td>
      <td class="${cls(r['專家實戰總分'])}" style="font-weight:700">${sg(r['專家實戰總分'], 1)}</td>
      <td class="${cls(r['盤中漲幅'])}">${sg(r['盤中漲幅'], 2)}%</td>
      <td class="${cls(r['集中度5日'])}">${sg(r['集中度5日'], 1)}</td>
      <td class="${cls(r['集中度20日'])}">${sg(r['集中度20日'], 1)}</td>
      <td class="${num(r['量倍數']) >= 1.5 ? 'up' : 'fl'}">${fx(r['量倍數'])}</td>
      <td class="${stand === null ? 'fl' : (stand > 0 ? 'up' : (stand < 0 ? 'dn' : 'fl'))}">${stand === null ? '—' : stand}</td>
      <td>${fx(r['盤中現價'])}</td>
    </tr>`;
  }).join('');

  return `<div class="sec-t"><span class="bar-l"></span>族群相對強弱<span class="cnt">${grp} ✕ ${sorted.length} 檔 PK</span></div>
  <div class="card" style="--ac:#7dd3fc">
    <h3>🥊 同族群實戰總分排名
      <span class="tag">${rank ? `本檔第 ${rank} / ${sorted.length}` : '族群外'} ｜ 族群平均 ${sg(avg, 1)} 分</span></h3>
    <div class="peerhd">
      ${rank ? `<span>本檔排名 <b style="color:${rankColor};font-size:1.05rem">${rank}</b> / ${sorted.length}</span>` : ''}
      <span>本檔 <b class="${cls(myTot)}">${sg(myTot, 1)}</b> 分</span>
      <span>族群平均 <b>${sg(avg, 1)}</b> 分</span>
      ${diff === null ? '' : `<span>相對強弱 <b class="${cls(diff)}">${sg(diff, 1)}</b> 分</span>`}
      <span style="margin-left:auto;color:#64748b;font-size:.7rem">點任一列可直接切換掃描</span>
    </div>
    <div class="peerwrap">
      <table class="peer">
        <thead><tr><th>#</th><th>個股</th><th>實戰總分</th><th>當日漲幅</th><th>集中5日</th><th>集中20日</th><th>量倍數</th><th>站均</th><th>現價</th></tr></thead>
        <tbody>${rowsHTML}</tbody>
      </table>
    </div>
    <div class="hint">名稱下方灰字為該檔「產業地位」（StockFundamental；未收錄者改用同表的「營業焦點」補位），
      可一眼看出誰是族群龍頭、誰只是跟風。
      同族群資金是「輪動」的：龍頭先動、二線補漲。本檔若落在族群後段，代表錢不在它身上 —— 這時進場等於逆資金流；
      反之若族群整體轉強、本檔卻落後，才有所謂「補漲」空間。<b style="color:#fbbf24">※</b> 表示該檔資料日較舊（停牌／停更），排名參考價值低。</div>
  </div>`;
}

/* ============================================================
   決策引擎：把散落的指標收斂成「現在能不能買」
   ------------------------------------------------------------
   策略意義：使用者要的不是 20 個數字，而是一個「敢不敢下手」的答案。
   這裡用 10 條可解釋的規則加權計分，每條都回報自己的理由，
   分數再映射成 5 段動作；同時算出支撐／壓力／停損與部位張數，
   讓「可以買」變成「買多少、賠多少」的具體指令。
   ============================================================ */
function decide(D) {
  const b = D.basic || {}, ma = D.ma || {}, c5 = D.chips || {}, pk = D.pk || {};
  const rs = D.reso || {}, v = D.val || {}, tm = D.tm || {}, rv = D.rev || {};
  const fin0 = (D.fin && D.fin[0]) || {};

  const price = num(b['成交價']) ?? num(ma['盤中現價']);
  const total = num(ma['專家實戰總分']);
  const hit = num(rs['HitCount']) || 0;
  const stand = num(ma['站均']);
  const c5d = num(c5['集中度5日']), c20d = num(c5['集中度20日']);
  const k9 = num(ma['k9']), d9 = num(ma['d9']);
  const tm3 = num(tm['法人3日合計']), tm10 = num(tm['法人10日合計']);
  const yoy = num(rv['最新公告營收年增']), mom = num(rv['最新公告營收月增']);
  const pe = num(v['本益比預估']), peTag = num(v['本益比近四季']);
  const volx = num(ma['量倍數']);
  const eps = num(fin0['EPS累計']);

  const w20 = num(pk['WinRate_20MA']), r20 = num(pk['Return_20MA']);
  const riskCfg = getRisk();

  const R = [];   // {ok, w, t}
  const add = (ok, w, t) => R.push({ ok: !!ok, w: w, t: t });

  // 1) 實戰總分（權重最高：系統自己算好的加權評分）
  if (total !== null) add(total > 0, 2.5,
    `實戰總分 ${sg(total, 1)} 分（${ma['實戰標籤'] || '—'}）`);
  // 2) 均線站位
  if (stand !== null) add(stand >= 4, 2,
    `站上 ${stand} 條均線${stand >= 5 ? '（多頭排列）' : (stand <= 1 ? '（破線）' : '')}`);
  // 3) 主力籌碼集中度
  if (c5d !== null && c20d !== null) add(c5d > 0 && c20d > 0, 1.8,
    `籌碼 5日 ${sg(c5d, 1)}% / 20日 ${sg(c20d, 1)}%${c5d > 0 && c20d > 0 ? '（大戶收貨）' : '（籌碼渙散）'}`);
  // 4) 多維共振
  add(hit >= 3, 1.6, `四維因子命中 ${hit}/4${hit >= 3 ? '（多因子共振）' : ''}`);
  // 5) 三大法人
  if (tm3 !== null && tm10 !== null) add(tm3 > 0 && tm10 > 0, 1.6,
    `法人 3日 ${tm3 > 0 ? '買超' : '賣超'} ${Math.abs(tm3).toLocaleString()} 張 / 10日 ${tm10 > 0 ? '買超' : '賣超'} ${Math.abs(tm10).toLocaleString()} 張`);
  // 6) KD
  if (k9 !== null && d9 !== null) add(k9 > d9, 1.1,
    `日 KD ${fx(k9, 1)} / ${fx(d9, 1)}（${k9 > d9 ? 'K 在 D 上' : 'K 在 D 下'}）`);
  // 7) 3-Way 最適策略期望值
  if (r20 !== null) add(r20 > 0 && (w20 ?? 0) >= 40, 1.2,
    `20MA 波段策略 勝率 ${fx(w20, 1)}% / 期望值 ${sg(r20)}%`);
  // 8) 營收動能
  if (yoy !== null) add(yoy > 0, 1.2, `月營收年增 ${sg(yoy, 1)}%${mom !== null ? `、月增 ${sg(mom, 1)}%` : ''}`);
  // 9) 量能
  if (volx !== null) add(volx >= 1.0, 0.8, `量倍數 ${fx(volx)} 倍${volx >= 1.5 ? '（放量）' : (volx < 0.6 ? '（量縮）' : '')}`);
  // 10) 估值
  if (pe !== null) add(pe < 20, 0.9, `預估本益比 ${fx(pe, 1)} 倍${peTag !== null ? `（近四季 ${fx(peTag, 1)}）` : ''}`);

  const score = R.reduce((s, x) => s + (x.ok ? x.w : -x.w), 0);
  const maxScore = R.reduce((s, x) => s + x.w, 0) || 1;
  const pct = Math.max(0, Math.min(100, (score + maxScore) / (2 * maxScore) * 100));

  // 動作映射（門檻以「滿分比例」訂，避免絕對分數隨筆數漂移）
  let act, color, emoji, lead;
  if (score >= maxScore * 0.40) {
    act = '可買進（分批進場）'; color = '#f87171'; emoji = '🟥';
    lead = '多頭條件同時成立，現在是「可下手」的區間，但請照下方停損執行。';
  } else if (score >= maxScore * 0.15) {
    act = '偏多（小量試單）'; color = '#fb923c'; emoji = '🟧';
    lead = '多頭條件過半但未全到位，只適合小部位試單，不建議重壓。';
  } else if (score > -maxScore * 0.15) {
    act = '觀望（先不進場）'; color = '#fbbf24'; emoji = '🟨';
    lead = '多空條件互相抵消，現在進場等於賭方向 —— 等訊號明確再說。';
  } else if (score > -maxScore * 0.45) {
    act = '偏空（減碼／不接刀）'; color = '#a3e635'; emoji = '🟩';
    lead = '空方條件偏多，持股者宜減碼，空手者不要進場接刀。';
  } else {
    act = '賣出（空手觀望）'; color = '#4ade80'; emoji = '🟢';
    lead = '空方條件全面成立，這是「該走」而不是「該撿」的位置。';
  }

  // 關鍵價位（用圖表資料算，比手算可靠）
  let sup = null, res = null, stop = null, rr = null, shares = null;
  const rows = (D.chart && D.chart.chart_data) || [];
  if (rows.length && price) {
    const tail = rows.slice(-60);
    const lows = tail.map(r => num(r['最低價'])).filter(x => x !== null);
    const highs = tail.map(r => num(r['最高價'])).filter(x => x !== null);
    const ma20 = num(tail[tail.length - 1]['price_ma20']);
    const ma60 = num(tail[tail.length - 1]['price_ma60']);
    const cands = [Math.min(...lows.slice(-20)), ma20, ma60].filter(x => x !== null && x < price);
    sup = cands.length ? Math.max(...cands) : Math.min(...lows.slice(-20));
    res = Math.max(...highs);
    if (res <= price) res = price * 1.05;
    stop = sup * 0.97;
    const risk = price - stop;
    if (risk > 0) {
      rr = (res - price) / risk;
      shares = Math.floor(riskCfg.amt / risk / 10) * 10;   // 本金 × 單筆風險% → 股數（取 10 股整）
    }
  }

  return { score, maxScore, pct, act, color, emoji, lead, R, price,
           sup, res, stop, rr, shares, eps, stale: String(ma['日期'] || ''),
           capital: riskCfg.cap, riskPct: riskCfg.risk, riskAmt: riskCfg.amt };
}

function verdictHTML(V, D) {
  const today = (() => { const d = new Date();
    return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); })();
  const staleNote = (V.stale && V.stale !== today)
    ? `<span style="color:#fbbf24">⚠️ 資料日 ${V.stale}，非當日即時</span>` : '';

  const reasons = V.R.slice().sort((a, b) => b.w - a.w).map(x =>
    `<div class="rs ${x.ok ? 'ok' : 'no'}"><span class="i">${x.ok ? '✔' : '✘'}</span><span class="t">${x.t}</span></div>`
  ).join('');

  const kb = (k, v, c) => `<div class="kb"><div class="k">${k}</div><div class="v ${c || ''}">${v}</div></div>`;

  return `
  <div class="verdict" style="--vc:${V.color}">
    <div class="v-top">
      <div>
        <div class="v-act">${V.emoji} ${V.act}</div>
        <div class="v-sub">${V.lead}</div>
      </div>
      <div class="v-score">
        <div class="n" style="color:${V.color}">${V.score > 0 ? '+' : ''}${V.score.toFixed(1)}</div>
        <div class="k">決策分數（滿分 ±${V.maxScore.toFixed(1)}）</div>
      </div>
    </div>
    <div class="v-gauge"><span class="dot" style="left:calc(${V.pct}% - 2px)"></span></div>
    <div class="v-scale"><span>賣出</span><span>偏空</span><span>觀望</span><span>偏多</span><span>可買進</span></div>

    <div class="v-body">
      <div>
        <div style="font-size:.72rem;color:#94a3b8;margin-bottom:8px">判定依據（✔ 加分 ✘ 扣分）</div>
        <div class="reasons">${reasons}</div>
      </div>
      <div>
        <div style="font-size:.72rem;color:#94a3b8;margin-bottom:8px">關鍵價位與部位</div>
        <div class="keys">
          ${kb('現價', fx(V.price))}
          ${kb('支撐', V.sup === null ? '—' : fx(V.sup), 'dn')}
          ${kb('壓力', V.res === null ? '—' : fx(V.res), 'up')}
          ${kb('停損（支撐 -3%）', V.stop === null ? '—' : fx(V.stop), 'dn')}
          ${kb('風險報酬比', V.rr === null ? '—' : fx(V.rr, 2) + ' : 1', V.rr >= 2 ? 'up' : 'fl')}
          ${kb(`建議張數（風險 ${fx(V.riskPct, 1)}%）`, V.shares === null ? '—'
              : `${(V.shares / 1000).toFixed(2)} 張（${V.shares} 股）`, V.shares > 0 ? 'up' : 'fl')}
        </div>
      </div>
    </div>

    <div class="v-note">
      ⚠️ 這是「規則加權」的機械判定，不是投資建議。顏色沿用台股慣例：<b style="color:#f87171">紅＝做多</b>、
      <b style="color:#4ade80">綠＝做空</b>。      建議張數以 ${fx(V.capital, 0)} 萬本金、單筆最大虧損 ${fx(V.riskAmt / 1e4, 1)} 萬（${fx(V.riskPct, 1)}%）推算，
      可在上方直接改本金／風險，實際請依自身資金與風險承受度調整。${staleNote}
    </div>
  </div>`;
}

/* ---------- 小元件 ---------- */
function cell(k, v) { return `<div class="it"><div class="k">${k}</div><div class="v">${v}</div></div>`; }
function line(k, v, d = 2, prev) {
  const n = num(v);
  const txt = n === null ? '—' : (d === 0 ? n.toLocaleString() : n.toFixed(d));
  let extra = '';
  if (prev !== undefined && prev !== null && num(prev) !== null && n !== null) {
    const diff = n - num(prev);
    extra = ` <span class="${cls(diff)}" style="font-size:.68rem">(${sg(diff, d)})</span>`;
  }
  return `<div class="row"><span class="k">${k}</span><span class="v ${cls(n)}">${txt}${extra}</span></div>`;
}
/* 預先格式化的大數字列（億／萬）：直接吃原始數值，不經過 line() 的數字解析，
   否則「-49.4 萬」這種字串會被 num() 判成 NaN 而顯示成「—」。 */
function lineB(k, v) {
  const n = num(v);
  return `<div class="row"><span class="k">${k}</span><span class="v ${cls(n)}">${n === null ? '—' : big(n)}</span></div>`;
}
function dim(k, status, val) {
  const n = num(val) || 0;
  const col = n > 0 ? UP : (n < 0 ? DN : '#94a3b8');
  return `<div class="dim"><div class="dk">${k}</div><div class="dv" style="color:${col}">${status || '—'}</div></div>`;
}
function mini(k, v) {
  const n = num(v);
  return `<div style="background:rgba(255,255,255,.035);border:1px solid var(--line);border-radius:9px;padding:8px 10px">
    <div style="font-size:.64rem;color:var(--dim)">${k}</div>
    <div style="font-size:.95rem;font-weight:700" class="${cls(n)}">${n === null ? '—' : n.toLocaleString()}</div></div>`;
}

/* ============================================================
   圖表
   ============================================================ */
function drawCharts(chart, name) {
  charts.forEach(c => c && c.dispose());
  charts = [];
  if (!chart || chart.status !== 'success' || !chart.chart_data || !chart.chart_data.length) return;

  const rows = chart.chart_data;
  const dates = rows.map(r => {
    const d = String(Math.trunc(r['日期']));
    return d.slice(0, 4) + '/' + d.slice(4, 6) + '/' + d.slice(6);
  });
  const ohlc = rows.map(r => [num(r['開盤價']), num(r['成交價']), num(r['最低價']), num(r['最高價'])]);
  const vol = rows.map(r => num(r['盤中總量']));
  const up = rows.map(r => (num(r['成交價']) >= num(r['開盤價']) ? 1 : -1));

  const maLine = (key, color, w = 1.2) => ({
    name: key, type: 'line', data: rows.map(r => num(r[key])),
    smooth: true, showSymbol: false, lineStyle: { width: w, color }, itemStyle: { color },
  });

  const axisCommon = {
    axisLine: { lineStyle: { color: '#243247' } },
    axisLabel: { color: '#7f8ea3', fontSize: 10 },
    splitLine: { show: false },
  };
  const yAxisCommon = {
    scale: true,
    axisLine: { show: false },
    axisLabel: { color: '#7f8ea3', fontSize: 10 },
    splitLine: { lineStyle: { color: 'rgba(36,50,71,.55)' } },
  };

  /* 1. K 線 */
  const c1 = echarts.init($('c1'));
  c1.setOption({
    backgroundColor: 'transparent',
    animation: false,
    tooltip: {
      trigger: 'axis', axisPointer: { type: 'cross', link: [{ xAxisIndex: 'all' }] },
      backgroundColor: 'rgba(10,18,32,.95)', borderColor: '#243247',
      textStyle: { color: '#cbd5e1', fontSize: 11 },
    },
    legend: { data: ['日K', '5MA', '20MA', '60MA', '120MA', '240MA'], top: 0,
      textStyle: { color: '#7f8ea3', fontSize: 10 }, itemWidth: 12, itemHeight: 8 },
    grid: { left: 52, right: 16, top: 34, bottom: 26 },
    xAxis: { type: 'category', data: dates, boundaryGap: true, ...axisCommon,
      axisLabel: { show: false } },
    yAxis: { ...yAxisCommon },
    dataZoom: [
      { type: 'inside', xAxisIndex: [0], start: 55, end: 100 },
      { type: 'slider', xAxisIndex: [0], bottom: 6, height: 14,
        backgroundColor: 'rgba(255,255,255,.03)', borderColor: '#243247',
        fillerColor: 'rgba(56,189,248,.10)',
        dataBackground: { lineStyle: { color: '#31445f' }, areaStyle: { color: 'rgba(49,68,95,.45)' } },
        selectedDataBackground: { lineStyle: { color: '#38bdf8' }, areaStyle: { color: 'rgba(56,189,248,.22)' } },
        handleStyle: { color: '#38bdf8', borderColor: '#38bdf8' },
        moveHandleStyle: { color: '#243247' },
        textStyle: { color: '#7f8ea3', fontSize: 9 } },
    ],
    series: [
      { name: '日K', type: 'candlestick', data: ohlc,
        itemStyle: { color: UP, color0: DN, borderColor: UP, borderColor0: DN } },
      maLine('price_ma5', '#fbbf24'), maLine('price_ma20', '#38bdf8'),
      maLine('price_ma60', '#c084fc'), maLine('price_ma120', '#4ade80'),
      maLine('price_ma240', '#f472b6'),
    ],
  });
  charts.push(c1);

  /* 2. 量能 */
  const c2 = echarts.init($('c2'));
  c2.setOption({
    backgroundColor: 'transparent', animation: false,
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow', link: [{ xAxisIndex: 'all' }] },
      backgroundColor: 'rgba(10,18,32,.95)', borderColor: '#243247',
      textStyle: { color: '#cbd5e1', fontSize: 11 },
      formatter: p => p[0].axisValue + '<br>' + p[0].seriesName + '：' +
        (p[0].value === null ? '—' : Number(p[0].value).toLocaleString()) },
    grid: { left: 52, right: 16, top: 10, bottom: 20 },
    xAxis: { type: 'category', data: dates, ...axisCommon, axisLabel: { show: false } },
    dataZoom: [{ type: 'inside', xAxisIndex: [0], start: 55, end: 100 }],
    yAxis: { ...yAxisCommon, axisLabel: { color: '#7f8ea3', fontSize: 10,
      formatter: v => v >= 1e4 ? (v / 1e4).toFixed(0) + '萬' : v } },
    series: [{
      name: '成交量', type: 'bar', data: vol, barWidth: '60%',
      itemStyle: { color: p => up[p.dataIndex] > 0 ? 'rgba(248,113,113,.75)' : 'rgba(74,222,128,.75)' },
    }],
  });
  charts.push(c2);

  /* 3. OBV */
  const c3 = echarts.init($('c3'));
  c3.setOption({
    backgroundColor: 'transparent', animation: false,
    tooltip: { trigger: 'axis', axisPointer: { type: 'cross', link: [{ xAxisIndex: 'all' }] },
      backgroundColor: 'rgba(10,18,32,.95)', borderColor: '#243247',
      textStyle: { color: '#cbd5e1', fontSize: 11 } },
    legend: { data: ['OBV 淨額', 'OBV 5MA', 'OBV 34MA'], top: 0,
      textStyle: { color: '#7f8ea3', fontSize: 10 }, itemWidth: 12, itemHeight: 8 },
    grid: { left: 52, right: 16, top: 30, bottom: 20 },
    xAxis: { type: 'category', data: dates, ...axisCommon, axisLabel: { show: false } },
    dataZoom: [{ type: 'inside', xAxisIndex: [0], start: 55, end: 100 }],
    yAxis: { ...yAxisCommon, axisLabel: { color: '#7f8ea3', fontSize: 10,
      formatter: v => Math.abs(v) >= 1e4 ? (v / 1e4).toFixed(0) + '萬' : v } },
    series: [
      { name: 'OBV 淨額', type: 'line', data: rows.map(r => num(r['obv淨額'])),
        showSymbol: false, lineStyle: { width: 1.6, color: '#38bdf8' },
        areaStyle: { color: 'rgba(56,189,248,.12)' } },
      { name: 'OBV 5MA', type: 'line', data: rows.map(r => num(r['obv_ma5'])),
        showSymbol: false, lineStyle: { width: 1.1, color: '#fbbf24' } },
      { name: 'OBV 34MA', type: 'line', data: rows.map(r => num(r['obv_ma34'])),
        showSymbol: false, lineStyle: { width: 1.1, color: '#c084fc' } },
    ],
  });
  charts.push(c3);

  /* 4. 三大法人 */
  const c4 = echarts.init($('c4'));
  c4.setOption({
    backgroundColor: 'transparent', animation: false,
    tooltip: { trigger: 'axis', axisPointer: { type: 'cross', link: [{ xAxisIndex: 'all' }] },
      backgroundColor: 'rgba(10,18,32,.95)', borderColor: '#243247',
      textStyle: { color: '#cbd5e1', fontSize: 11 } },
    legend: { data: ['三大法人 5MA', '外資 5MA', '投信 5MA'], top: 0,
      textStyle: { color: '#7f8ea3', fontSize: 10 }, itemWidth: 12, itemHeight: 8 },
    grid: { left: 52, right: 16, top: 30, bottom: 20 },
    xAxis: { type: 'category', data: dates, ...axisCommon, axisLabel: { color: '#7f8ea3', fontSize: 10 } },
    dataZoom: [{ type: 'inside', xAxisIndex: [0], start: 55, end: 100 }],
    yAxis: { ...yAxisCommon, axisLabel: { color: '#7f8ea3', fontSize: 10,
      formatter: v => Math.abs(v) >= 1e4 ? (v / 1e4).toFixed(0) + '萬' : v } },
    series: [
      { name: '三大法人 5MA', type: 'line', data: rows.map(r => num(r['三大法人_ma5'])),
        showSymbol: false, lineStyle: { width: 1.6, color: '#f87171' } },
      { name: '外資 5MA', type: 'line', data: rows.map(r => num(r['外資_ma5'])),
        showSymbol: false, lineStyle: { width: 1.2, color: '#38bdf8' } },
      { name: '投信 5MA', type: 'line', data: rows.map(r => num(r['投信_ma5'])),
        showSymbol: false, lineStyle: { width: 1.2, color: '#4ade80' } },
    ],
  });
  charts.push(c4);

  // 四圖連動
  echarts.connect([c1, c2, c3, c4]);
}

/* ---------- 動能軌跡圖 ---------- */
function drawTrend(H) {
  const el = $('c5');
  if (!el || !H || H.length < 5) return;

  const dates = H.map(r => { const d = String(Math.trunc(num(r['日期']) || 0)); return d.slice(0, 4) + '/' + d.slice(4, 6) + '/' + d.slice(6); });
  const score = H.map(r => num(r['專家實戰總分']));
  const c5 = H.map(r => num(r['集中度5日']));
  const c20 = H.map(r => num(r['集中度20日']));

  const c = echarts.init(el);
  c.setOption({
    backgroundColor: 'transparent', animation: false,
    tooltip: {
      trigger: 'axis', axisPointer: { type: 'cross' },
      backgroundColor: 'rgba(10,18,32,.95)', borderColor: '#243247',
      textStyle: { color: '#cbd5e1', fontSize: 11 },
      formatter: p => {
        const r = H[p[0].dataIndex] || {};
        return `${p[0].axisValue}<br>` +
          `實戰總分 <b>${sg(r['專家實戰總分'], 1)}</b><br>` +
          `集中度 5日 ${sg(r['集中度5日'], 1)} ／ 20日 ${sg(r['集中度20日'], 1)}<br>` +
          `站均 ${num(r['站均']) === null ? '—' : num(r['站均'])} 條　量倍數 ${fx(r['量倍數'])}<br>` +
          `價 ${fx(r['盤中現價'])}`;
      },
    },
    legend: { data: ['實戰總分', '集中5日', '集中20日'], top: 0,
      textStyle: { color: '#7f8ea3', fontSize: 10 }, itemWidth: 12, itemHeight: 8 },
    grid: { left: 48, right: 52, top: 34, bottom: 26 },
    xAxis: { type: 'category', data: dates, boundaryGap: false,
      axisLine: { lineStyle: { color: '#243247' } },
      axisLabel: { color: '#7f8ea3', fontSize: 10 }, splitLine: { show: false } },
    yAxis: [
      { type: 'value', scale: true, name: '分', nameTextStyle: { color: '#7f8ea3', fontSize: 10 },
        axisLine: { show: false }, axisLabel: { color: '#7f8ea3', fontSize: 10 },
        splitLine: { lineStyle: { color: 'rgba(36,50,71,.55)' } } },
      { type: 'value', scale: true, name: '%', nameTextStyle: { color: '#7f8ea3', fontSize: 10 },
        axisLine: { show: false }, axisLabel: { color: '#7f8ea3', fontSize: 10 }, splitLine: { show: false } },
    ],
    series: [
      { name: '實戰總分', type: 'line', data: score, showSymbol: false, smooth: true,
        lineStyle: { width: 1.8, color: '#fb923c' }, itemStyle: { color: '#fb923c' },
        areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: 'rgba(251,146,60,.30)' }, { offset: 1, color: 'rgba(251,146,60,0)' }]) },
        markLine: { silent: true, symbol: 'none', label: { color: '#94a3b8', fontSize: 9, formatter: '0 分' },
          lineStyle: { color: 'rgba(148,163,184,.45)', type: 'dashed', width: 1 }, data: [{ yAxis: 0 }] } },
      { name: '集中5日', type: 'line', yAxisIndex: 1, data: c5, showSymbol: false, smooth: true,
        lineStyle: { width: 1.4, color: '#38bdf8' }, itemStyle: { color: '#38bdf8' } },
      { name: '集中20日', type: 'line', yAxisIndex: 1, data: c20, showSymbol: false, smooth: true,
        lineStyle: { width: 1.2, color: '#c084fc', type: 'dashed' }, itemStyle: { color: '#c084fc' } },
    ],
  });
  charts.push(c);
}

/* ============================================================
   自選股（localStorage）
   ------------------------------------------------------------
   單股雷達的使用節奏是「一天掃 5~10 檔、來回比較」，
   所以把常看的幾檔釘在標頭，省掉每次重打的成本。
   ============================================================ */
const WKEY = 'zen_radar_watch_v1';
function getWatch() {
  try { const a = JSON.parse(localStorage.getItem(WKEY) || '[]'); return Array.isArray(a) ? a : []; }
  catch (e) { return []; }
}
function setWatch(a) {
  try { localStorage.setItem(WKEY, JSON.stringify(a.slice(0, 24))); } catch (e) { }
  renderWatch();
}
function renderWatch() {
  const el = $('watch'); if (!el) return;
  const w = getWatch();
  if (!w.length) {
    el.innerHTML = '<span class="wempty">★ 自選：尚無 — 掃描後點「加入自選」釘在這裡</span>';
    return;
  }
  el.innerHTML = w.map(x => `<span data-c="${x.c}" data-n="${x.n || ''}">★ ${x.c} ${x.n || ''}<i class="x" data-del="${x.c}">✕</i></span>`).join('');
}
function toggleFav(code, name) {
  const w = getWatch();
  const i = w.findIndex(x => String(x.c) === String(code));
  if (i >= 0) w.splice(i, 1); else w.unshift({ c: String(code), n: name || '' });
  setWatch(w);
  syncFavBtn(code);
}
function syncFavBtn(code) {
  const b = $('fav'); if (!b) return;
  const on = getWatch().some(x => String(x.c) === String(code));
  b.classList.toggle('on', on);
  b.innerHTML = on ? '★ 已自選' : '☆ 加入自選';
}

/* ---------- 啟動 ---------- */
(function init() {
  $('chips').innerHTML = QUICK.map(([c, n]) => `<span data-c="${c}">${c} ${n}</span>`).join('');
  $('chips').onclick = e => {
    const c = e.target.dataset.c;
    if (c) { $('q').value = c; scan(c); }
  };

  // 資金參數：帶回上次設定，改完直接重算決策橫幅
  const rk = getRisk();
  $('cap').value = rk.cap;
  $('risk').value = rk.risk;
  ['cap', 'risk'].forEach(id => $(id).addEventListener('change', applyRisk));

  // 自選股列：點代號掃描、點 ✕ 移除
  renderWatch();
  $('watch').onclick = e => {
    const del = e.target.dataset.del;
    if (del) { e.stopPropagation(); toggleFav(del, ''); return; }
    const sp = e.target.closest('span[data-c]');
    if (sp) { const c = sp.dataset.c; $('q').value = c; scan(c); }
  };

  // 最近掃描：點代號重扫、點 ✕ 移除
  renderRecent();
  $('recent').onclick = e => {
    const del = e.target.dataset.del;
    if (del) {
      e.stopPropagation();
      setRecent(getRecent().filter(x => String(x.c) !== String(del)));
      return;
    }
    const sp = e.target.closest('span[data-c]');
    if (sp) { const c = sp.dataset.c; $('q').value = c; scan(c); }
  };

  $('go').onclick = () => scan($('q').value);
  $('q').addEventListener('keydown', e => { if (e.key === 'Enter') scan($('q').value); });

  // 複製深連結（給手機／書籤／丟群組用）
  $('share').onclick = async () => {
    const code = ($('q').value || '2330').trim();
    const url = location.origin + location.pathname + '?code=' + encodeURIComponent(code) + '&d=' + curRange;
    let ok = false;
    try { await navigator.clipboard.writeText(url); ok = true; } catch (e) { ok = false; }
    if (!ok) { window.prompt('複製這個連結：', url); }
    $('share').textContent = ok ? '✅ 已複製' : '🔗 複製連結';
    setTimeout(() => { $('share').textContent = '🔗 複製連結'; }, 1600);
  };

  // 全域只掛一次 resize（避免每次掃描都疊一層 listener）
  window.addEventListener('resize', () => {
    charts.forEach(c => { try { if (c && !c.isDisposed()) c.resize(); } catch (e) { } });
  });

  // 支援 ?code=2330&d=800 直接開檔（讓其他頁面／書籤可以深連結並指定圖表區間）
  const p = new URLSearchParams(location.search);
  const d = Number(p.get('d'));
  if ([180, 400, 800].includes(d)) curRange = d;
  scan(p.get('code') || '2330');
})();
