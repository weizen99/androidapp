# zen_gate.js — P0-A 前端硬閘門接法（v1.0.0，2026-12-13）

前提：先套用 `f3f4-gate-items.patch` 並重跑一次，讓
`tradability.summary.json` 長出 `items`。把 `zen_gate.js` 放到網站根目錄
（跟 `zen_sync.js` 同層），三頁各加一行 script + 幾行呼叫即可。
判定唯一來源是 summary 的 items，前端不重算等級/上限。

## 共通（每頁加一次）

```html
<script src="zen_gate.js"></script>
<script>ZenGate.load();</script>  <!-- 預設讀 tradability.summary.json -->
```

注意：`load()` 是非同步。決策橫幅/名單渲染前要等它完成，
或渲染後再呼叫一次更新。最穩的寫法：

```js
ZenGate.load().then(function (meta) {
  // meta.loaded=false 時判定自動 fail-closed（僅觀察），
  // meta.error 會寫原因（例如 summary 還沒有 items）
  renderDecision(); // 你原本的渲染函式
});
```

## 1. 單股雷達（stock_radar.html）：橫幅 + 張數歸零

在算出「可買進 / 建議 X 張」之後、寫入畫面之前：

```js
var b = ZenGate.banner(symbol);            // symbol = 目前查詢代號
bannerEl.textContent = b.text;
bannerEl.style.color = b.color;
suggestedShares = ZenGate.enforceShares(symbol, suggestedShares);
// blocked / watch_only → 0 張；原本的買進分數可以留著顯示，
// 但橫幅結論以閘門為準，不要再出現「可買進」字眼與閘門打架。
```

## 2. 黑馬池（第一戰情室）：等級欄 + D 級沉底

渲染名單前重排，每列加一欄徽章：

```js
list = ZenGate.sortPool(list, function (row) { return row.resonanceScore; });
// allowed 在前、watch_only 中間、blocked 沉底；同組依共振分降冪
rowHtml += '<td>' + ZenGate.badge(row.symbol) + '</td>';
```

## 3. 第三戰情室：封鎖「抱緊」字眼

顯示操作建議前：

```js
var d = ZenGate.decision(symbol);
if (d.verdict !== 'allowed') {
  adviceEl.textContent = ZenGate.banner(symbol).text;
  // 不要再顯示「站穩 20MA 抱緊」這類進場/抱股建議
}
```

## Fail-closed 行為（刻意設計）

- summary 載入失敗、還沒有 `items`、查無此檔、verdict 異常
  → 一律 `watch_only`（僅觀察）、建議張數 0。
- 理由：閘門資料缺席時寧可不進場，也不要回到「各頁各自喊話」。
- 想確認狀態：`ZenGate.meta()` 看 date / regime / cap / error。

## 已驗證（Node 模擬，2026-12-13）

- 未載入 → 僅觀察、張數歸零
- 1323 D 級 blocked → 雷達建議 6.07 張歸零、橫幅顯示禁止進場
- strong_bear 下 B 級 blocked → 歸零；C 級 watch_only → 歸零
- A 級 allowed → 張數放行、橫幅顯示上限
- 黑馬池排序：A 級在前、C 級中間、D 級（即使共振分最高）沉底
