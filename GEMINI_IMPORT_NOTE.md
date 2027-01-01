# gemini-slim 分支說明

此分支是 `main` 的精簡快照，供 Gemini 網頁版「Import code」匯入使用（Gemini 限制：單一 repo ≤ 100 MB、≤ 5,000 檔案；每次對話只能匯入一個 repo）。

## 保留內容
- 所有 HTML / JS / ASPX / CSS / Python / Markdown / 小型 JSON 等程式碼與設定
- 單檔 ≤ 800 KB

## 已排除（非程式碼或過大）
- 目錄：`Google AI Studioinfo/`、`pokepic/`、`.vs/`、`memory/`、`myweb_files/`
- 二進位檔：`.zip`、`.pdf`、`.png`、`.jpg`、`.htm` 以外的圖片等
- 備份檔：`*.bak*`
- 大檔：> 800 KB（例如 `civitai_prompts.html`、`facebook收藏.htm`、`安納金讀後心得Ai.pdf`、`pokepic/*.zip`）

## 重新產生
由 `_work/make_gemini_slim.py` 產生；`main` 分支完全未更動。要更新快照時重新建立此分支即可。
