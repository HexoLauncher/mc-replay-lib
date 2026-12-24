# MC Replay Editor 架構說明

## 目錄結構

```text
editor/
├── index.html                      # Standalone 開發／正式入口，mount src/main.ts
├── src/
│   ├── main.ts                     # 單機入口，以同源 HTTP backend 掛載 ReplayEditor
│   └── lib/
│       ├── index.ts                # 套件公開入口（ReplayEditor、createHttpBackend、型別）
│       ├── backend.ts              # EditorBackend 介面與 createHttpBackend(baseUrl)
│       ├── types.ts                # CameraTrack、ReplaySummary、FrameRequest 等共享型別
│       ├── core/                   # 純演算法與二進位解析（無 DOM／Svelte 依賴）
│       │   ├── model.js            # 關鍵影格插值、四元數、匯入／匯出、驗證
│       │   ├── math3d.js           # 3D 相機投影、向量與矩陣運算
│       │   ├── follow.js           # 空拍機跟隨路徑規劃、避障（Viterbi）、烘焙
│       │   ├── mask.ts             # 方塊遮罩時間區間 [from, to) 判斷、方塊 ID 正規化／搜尋排序、共用啟用判定與 bridge payload 轉換
│       │   ├── gimbal.js           # 視埠變形控制柄純數學：攝影機旋轉萬向環（Yaw／Pitch／Roll）、遮罩盒整格平移與 HUD 角度格式
│       │   ├── terrain-live.js     # 即時區塊地形 mesh 解析與 newest-only loader
│       │   └── client-preview.js   # MCRF v1（含深度）畫格容器解析
│       ├── rendering/              # 命令式 Canvas／WebGL 繪圖器（演算法與配色獨立）
│       │   ├── viewport3d.js       # WebGL2／2D fallback 3D 視埠、遮罩盒繪製與面控制點拖曳、深度重投影與 context 恢復
│       │   └── editors2d.js        # 時間軸三排（攝影機／錄影來源／遮罩區間）與曲線編輯器
│       ├── state/                  # 每實例 Svelte 5 runes 狀態與生命週期接線
│       │   ├── camera-document.svelte.ts
│       │   ├── mask-document.svelte.ts
│       │   ├── export-state.svelte.ts
│       │   ├── playback.svelte.ts
│       │   ├── curve-view.svelte.ts
│       │   ├── replay-data.svelte.ts
│       │   ├── follow-settings.svelte.ts
│       │   ├── viewport-settings.svelte.ts
│       │   ├── preview-state.svelte.ts
│       │   ├── editor-view.svelte.ts
│       │   ├── editor-controller.svelte.js
│       │   ├── editor-shortcuts.js
│       │   ├── editor-layout.js
│       │   ├── editor-storage.js
│       │   ├── preview-controller.js
│       │   ├── terrain-controller.js
│       │   ├── recording-actions.js
│       │   └── clock.js
│       ├── components/             # Svelte 5 元件（ReplayEditor、各區面板／對話框與 ui/ 基礎元件）
│       ├── styles/
│       │   ├── theme.css           # Tailwind 4 prefix(mcr)、HexoLauncher --mcr-* 主題變數與 scoped base reset
│       │   └── editor.css          # 僅保留必要結構規則（Grid 版面、splitter、canvas 容器與捲軸）
│       └── utils.ts                # cn()（clsx + tailwind-merge prefix: 'mcr'）
├── examples/host/                  # 跨 origin 宿主範例（styles.css、Tailwind 4 Preflight、--mcr-* 覆寫、雙實例）
├── scripts/                        # e2e.mjs、check-ui-isolation.mjs、check-host.mjs、compare-ui.mjs、build-styles.mjs
├── tests/                          # Vitest 核心演算法、runes 狀態、cn() 與樣式隔離測試
├── screenshot.png                  # 1600×900 README 預覽截圖（載入 26.1.2 錄影）
├── ARCHITECTURE.md                 # 本文件
└── INTEGRATION.md                  # HexoLauncher／Tauri 嵌入與公開 API 指南
```

## 狀態類別（每編輯器實例一份）

`ReplayEditor.svelte` 建立 `EditorView` 並透過 Svelte context（`provideEditor` / `getEditor`）提供給所有子元件，保證多實例完全隔離：

- **`CameraDocument`**（`camera-document.svelte.ts`）：持有 `$state.raw` 的 `track` 搭配 `#revision` 計數器（拖曳原地修改時 `markTrackMutated()` 遞增，整份替換時重新指派）、`selected`、`selectedSet`、最多 100 筆 undo/redo 堆疊與純軌道編輯方法。`onTrackChange` 僅在 `commit`、`undo`、`redo`、`setTrack` 後送出 `structuredClone` 快照，拖曳期間與取消時不觸發。
- **`MaskDocument`**（`mask-document.svelte.ts`）：管理方塊名單（`block_mode`：`off`／`blacklist`／`whitelist` 與正規化 `blocks` 清單）與區域遮罩（`mode` 與遮罩盒清單，含座標、啟用狀態與錄影時間區間 `[from_ms, to_ms)`），以共用 `hasActiveMask()` 判斷是否生效，內建 undo/redo 與 dirty 追蹤，由 `EditorView` 與 `CameraDocument` 交錯協調復原順序並合併 `onDirtyChange`。隨錄影檔以 `mcreplay/mask.json` 存取，編輯後經 150 ms 防抖推送至 `/api/preview/mask`，並回報舊版 bridge 不支援方塊名單或未知方塊 ID 警告。
- **`ExportState`**（`export-state.svelte.ts`）：管理「算繪動畫…」對話框表單（輸出路徑、解析度預設與自訂、FPS、時間區間）與非同步輸出流程（寫回路徑與遮罩 → `/api/preview/reopen` → 推送遮罩 → `POST /api/preview/export` → 每 500 ms 輪詢進度／取消），輸出期間暫停即時預覽並於狀態列顯示可點擊進度徽章。
- **`Playback`**（`playback.svelte.ts`）：持有 `playhead`、`playing`、`autoKey` 與播放 RAF 迴圈。
- **`CurveView`**（`curve-view.svelte.ts`）：持有 `activeChannel`、`SvelteSet` 的 `visibleChannels`、`normalize` 與通道預設組合。
- **`ReplayData`**（`replay-data.svelte.ts`）：持有 `backendOnline`、`summary`、`markers`、`liveEntities`，衍生 `backendBadge`/`initialMarkerCount`/`events`/`contextCount`/`playerTargets`，負責實體插值與節流請求。
- **`FollowSettings`**（`follow-settings.svelte.ts`）：持有跟隨參數、手動鏡頭清單、衍生 `targets`/`rangeLabel`，以及自動規劃與烘焙非同步流程。
- **`ViewportSettings`**（`viewport-settings.svelte.ts`）：持有視埠著色、工具模式、疊加開關、視野距離／迷霧／光影（經 `editorStorage` 持久化，獨立頁使用 `mcReplay.viewSettings`，嵌入頁加 `<storageKey>.` 前綴）與地形／光影狀態訊息。
- **`PreviewState`**（`preview-state.svelte.ts`）：持有預覽 `badge`、`url`、`status` 與 4 秒輪詢及連線／索引轉態失效判斷。
- **`EditorView`**（`editor-view.svelte.ts`）：組合上述 7 個狀態類別，提供所有 UI 衍生值（`replayDuration`、`timeline`、`availability`、`keyLabel`、`tangent`、`fields`、`channels`、`normalizeCurves`）與元件直接呼叫的協調方法，並持有純 UI 狀態（目前分頁、存檔表單、DOM `refs`）。

## 資料流與命令式繪圖同步

1. **元件 → 狀態**：元件直接綁定或呼叫 `EditorView` 與各狀態類別／`recording-actions.js` 的方法（無全域 singleton，無 `actions` proxy）。
2. **狀態 → DOM**：所有時鐘、按鈕啟用狀態、檢視器欄位、通道列與摘要均由 `$derived` 自動重算。
3. **狀態 → 命令式繪圖器**：`editor-controller.svelte.js`（339 行）建立 `viewport3d`、`editors2d`、`preview-controller`、`terrain-controller` 並以 `$effect.root` 驅動更新：
   - `$effect.pre`：當 `cameraDocument.duration` 縮小時夾限 `playback.playhead`。
   - 3D 視埠 `$effect`：依軌道、選取、播放頭、錄影、實體與疊加設定於 `untrack` 內呼叫 `terrain.request()` 與 `viewport.update()`。
   - 2D 編輯器 `$effect`：依軌道、播放頭、標記與曲線通道（含 `visibleChannels.size`）於 `untrack` 內呼叫 `editors2d.update()`。
   - 即時預覽 `$effect`：依軌道、播放頭、播放狀態、著色與畫面設定於 `untrack` 內呼叫 `requestPreview()`（newest-only 合併、互動 225p、停止後補送單次 450p 高解析）。
   - `viewport3d.js` 與 `editors2d.js` 需於事件回呼後同步讀取內部狀態的少數路徑使用 `flushSync` 立即刷出當次 effect。
4. **卸載清理**：`dispose()` 中止所有 `AbortController`、清除 `$effect.root`／輪詢／計時器／播放 RAF、撤銷影片與下載 object URL、釋放 WebGL context 與 canvas listener，確保重複 mount／unmount 無洩漏。

## 後端 API（`EditorBackend`）

所有網路請求均經注入的 `EditorBackend`（支援 `AbortSignal`），對應 Rust 端 `src/editor_server.rs`：

| 端點 | 用途 |
| --- | --- |
| `GET /api/status` | 查詢後端連線狀態與目前錄影摘要 |
| `POST /api/replay/upload?name=…` | 上傳 `.mcpr`／Flashback `.zip` 原始位元組並解析 |
| `POST /api/replay/open` | 依本機路徑開啟錄影檔或資料夾 |
| `GET /api/replay/entities?time_ms=…` | 取得指定錄影時間的實體位置（節流查詢） |
| `GET /api/replay/entity-path?id=…&start_ms=…&end_ms=…` | 取得密集玩家軌跡供跟隨規劃／烘焙 |
| `GET /api/replay/occupancy` | 取得方塊佔用格供跟隨避障 |
| `POST /api/replay/terrain.mesh` | 依中心區塊、視野距離與已持有 chunk 清單增量串流地形 mesh |
| `GET /api/preview/status` | 4 秒輪詢 Minecraft 預覽客戶端與 Iris 光影狀態 |
| `POST /api/preview/reopen` | 強制指示預覽客戶端重新開啟目前錄影（寫回後重載最新攝影機路徑） |
| `GET /api/blocks` | 依目前開啟錄影的協定版本回傳排序、去重且排除空氣的方塊 ID 清單（供遮罩方塊名單搜尋；無錄影或未知協定回傳最新內建表且 `protocol: null`） |
| `GET / POST /api/preview/mask` | 代理預覽客戶端 `/mask`（含選填 `blocks` 過濾條件；原樣轉傳 HTTP 狀態碼與 JSON，含 400／404／409） |
| `GET / POST /api/preview/export` | 代理預覽客戶端 `/export` 啟動影片算繪（202）與查詢進度（200） |
| `POST /api/preview/export/cancel` | 代理預覽客戶端 `/export/cancel` 中止進行中的影片輸出 |
| `POST /api/replay/frame` | 向預覽客戶端請求 BMP 或含深度之 MCRF v1 畫格（輸出中回傳 409） |
| `POST /api/convert/import` / `export` | 攝影機路徑與標記點格式轉換 |
| `POST /api/replay/save` / `download` | 寫回或打包下載修改／裁切後的錄影檔（含 `mcreplay/mask.json`） |
| `GET /demo/camera_free_12s.json` | 載入示範 3D 攝影機路徑 |

## 驗證方式

1. **單元測試與型別／建置**：在 `editor/` 執行 `pnpm test`、`pnpm check`、`pnpm package`、`pnpm exec svelte-check --tsconfig ./examples/host/tsconfig.json`、`pnpm build`（皆須 0 錯誤、0 警告）。
2. **語意 E2E 行為基準**：啟動 Rust 後端（載入指定錄影於 7878）與 `pnpm dev` 後，執行 `node scripts/e2e.mjs [launcher node_modules] [URL] [--shots <dir>]`（涵蓋初始狀態與自動聚焦、時間軸拖曳、插入／復原、檢視器輸入、單次拖曳單筆 undo、Space 播放與停止單次高解析補圖、分頁切換、跟隨手動規劃、存檔裁切、選單與 dialog 的外點／Esc 關閉、雙實例與宿主焦點隔離）。
3. **隔離與資源回收壓測**：執行 `node scripts/check-ui-isolation.mjs <launcher node_modules> <URL>`（雙實例狀態／快捷鍵／storage 隔離與 20 次 mount／unmount 資源歸零）及 `node scripts/check-host.mjs <launcher node_modules> <URL>/examples/host/`。
4. **Standalone 與 Preflight 視覺一致性**：以 `node scripts/compare-ui.mjs <launcher node_modules> <URL> <前綴> --software-webgl` 搭配 `--preflight` 比對獨立頁與注入 Tailwind 4 Preflight 後的畫面，要求 0 差異像素。

## 演進摘要與現行進度

- **Svelte 5 遷移與 Runes 重構（2026-12-10 完成）**：將舊版單檔 `app.js`/`index.html` 遷移為 Svelte 5 元件與可嵌入套件（`dist-lib`），Rust server 模組化為 `src/editor_server.rs`（支援 `port: 0`、CORS／PNA、`/editor/` 靜態資源與純 API 模式），實作 WebGL context lost/restored 恢復與宿主範例；隨後完成 R1–R4 Runes 重構，以 7 個 runes 狀態類別、`$derived` 衍生欄位與 `$effect` 取代閉包狀態、`renderAll()` 與 `actions` proxy，新增 `autofocus` 與深複製快照的 `onTrackChange` API。
- **Shadcn 步驟 S1 · 清理與建立行為基準（2026-12-10 完成）**：
  - 刪除根目錄遺留相容轉出檔與診斷產物：`model.js`、`math3d.js`、`follow.js`、`terrain-live.js`、`client-preview.js`、`viewport3d.js`、`editors2d.js`、`preview.js`、`depth-webgl-check.html`、`debug.log`、`ui-comparison/` 與 `MIGRATION.md`（保留 README 引用的 `screenshot.png`；不動非本專案的 `.github/modernize/`）。測試匯入改為直接指向 `src/lib/...`，`tests/preview.test.mjs` 移除舊 `preview.js` 的 1 項測試，保留 3 項有效測試（`viewport3d.js` 深度重投影與 `preview-controller.js`）。
  - 清理 `src/lib/` 死碼與多餘匯出：
    - `src/lib/core/follow.js`：刪除未使用的 `EYE_HEIGHT`、`poseForward` 與 `forward` 匯入；移除 8 個僅內部使用函式／常數的 `export`（`RENDER_LAG_MS`、`followSettings`、`smoothSeries`、`offsetVector`、`anglesOf`、`subjectSamples`、`desiredRigs`、`avoidObstacles`）。
    - `src/lib/core/model.js`：移除 3 個僅內部使用函式的 `export`（`unwrapAngleNear`、`slerp`、`segmentParameter`）。
    - `src/lib/core/terrain-live.js`：移除僅內部使用函式 `fallbackColour` 的 `export`。
    - `src/lib/rendering/editors2d.js`：僅移除行 19 `CHANNEL_MAP` 的 `export` 關鍵字（無任何繪圖行為變更）；`viewport3d.js` 0 變更。
    - `src/lib/styles/editor.css`：移除未使用的 `.outliner` 選擇器。
    - `src/lib/state/editor-shortcuts.js`：補上 `Escape` 關閉已展開的 `details.menu[open]`。
    - `src/lib/state/editor-view.svelte.ts`：context key 改為 `Symbol.for('mc-replay-editor.EditorView')`，避免宿主經打包入口重載時產生雙份模組 Symbol 不符（元件子樹隔離不變）。
  - 建立無寫死座標的語意 E2E 腳本 `scripts/e2e.mjs`（支援參數 `--url`／位置參數或環境變數 `EDITOR_URL`/`BASE_URL`、`HOST_NODE_MODULES`，以及 `--shots <dir>`），以全新 `pnpm dev --host 127.0.0.1 --port 5180 --strictPort` 跑通全部驗證：
    - `pnpm test`：16 檔 **64 項通過**；`pnpm check` 與 host `svelte-check` **0 錯誤、0 警告**；`pnpm package`、`pnpm build` 成功。
    - `node scripts/e2e.mjs --url http://127.0.0.1:5180/`：11 組行為斷言全部通過、0 pageerror。
    - `node scripts/check-ui-isolation.mjs` 與 `node scripts/check-host.mjs`：全數通過（含 20 次 mount／unmount、跨 origin 地形與 WebGL context 恢復）。
    - `node scripts/compare-ui.mjs ... --software-webgl` 與 `--preflight` 比對：6 張整圖皆 **0 差異像素**。
  - S1 結束時繪圖檔基準 SHA-256（S2–S4 須維持 0 diff）：
    - `src/lib/rendering/viewport3d.js`：`AD0C63F2F86B2C062FCFA0CDF7D8C673FEA558E7C92C8DC9D2BCC50BE7309481`
    - `src/lib/rendering/editors2d.js`：`286FB827DAD9793C01DBAD41E3AF38AB626FE24EC82E2404EC94F5FFB6580265`
- **Shadcn 步驟 S2 · Tailwind 4 + shadcn-svelte 基礎建設與試點（2026-12-10 完成）**：
  - 安裝 `bits-ui`、`tailwind-variants`、`clsx`、`tailwind-merge`、`@lucide/svelte`、`@tailwindcss/vite`、`@tailwindcss/cli`。
  - 建立 [theme.css](src/lib/styles/theme.css)（`@import "tailwindcss/theme.css" layer(theme) prefix(mcr)` 與 `utilities.css`，不載入 preflight，將舊 `editor.css` 置於 `@layer components`，於 `.mcr-editor` 定義 HexoLauncher 對應的 `--mcr-*` 語意主題變數與 scoped base reset）與 [utils.ts](src/lib/utils.ts)（`cn()` 搭配 `extendTailwindMerge({ prefix: 'mcr' })`）。
  - `package.json` 匯出 `"./styles.css": "./dist-lib/styles.css"`，新增 [scripts/build-styles.mjs](scripts/build-styles.mjs) 於 `pnpm package` 編譯獨立 CSS 並將 Tailwind 產生的 `:root, :host` 與 universal fallback 限縮在 `.mcr-editor` 內，打包後的 `ReplayEditor.svelte` 直接匯入 `../styles.css`。
  - 於 `ReplayEditor.svelte` 根節點內新增 `.mcr-portal-root` 容器（`editor.portalTarget`），所有 portaled 元件（`DropdownMenu`、`Select`、`Dialog`、`Tooltip`）皆以 `<Portal to={portalTarget} disabled={!portalTarget}>` 留在編輯器範圍內並於 unmount 一併移除；`DropdownMenu` 與 `Select` 預設 `preventScroll={false}` 避免鎖定宿主 `document.body` 指標事件。
  - 建立全部 15 組 shadcn-svelte 元件於 `src/lib/components/ui/`：`button`、`badge`、`input`、`label`、`separator`、`checkbox`、`switch`、`toggle-group`、`tabs`、`dropdown-menu`、`select`、`dialog`、`tooltip`、`scroll-area`、`slider`。
  - 完成試點改寫：[TopBar.svelte](src/lib/components/TopBar.svelte)（`DropdownMenu`、`Button`、`Badge`）與 [StatusBar.svelte](src/lib/components/StatusBar.svelte)（`Badge` 與 `mcr:` utilities），保留全部 `data-control` 屬性與 `.online`/`.offline` 掛鉤。
  - 驗證結果（以 `pnpm dev --host 127.0.0.1 --port 5180 --strictPort` 執行後關閉）：`pnpm test` 18 檔 **67 項通過**（新增 `cn.test.ts`、`styles-isolation.test.ts`）；`pnpm check` 與 host `svelte-check` **0 錯誤、0 警告**；`pnpm package`、`pnpm build` 成功；`e2e.mjs` 11 組全過；`check-ui-isolation.mjs`（含 portal 留於 `.mcr-portal-root` 且 unmount 清除）通過；`check-host.mjs`（含宿主工具列樣式不受編輯器 CSS 影響）通過；`compare-ui.mjs --software-webgl` 獨立頁對 `--preflight` 6 張整圖皆 **0 差異像素**；`viewport3d.js` 與 `editors2d.js` SHA-256 與 S1 完全相同（0 diff）。
- **Shadcn 步驟 S3 · 周邊介面全面改寫與 HexoLauncher 主題（2026-12-10 完成）**：
  - 補齊 [kbd.svelte](src/lib/components/ui/kbd.svelte) 快捷鍵樣式與 [tip.svelte](src/lib/components/ui/tooltip/tip.svelte) 提示包裝，並在 [ReplayEditor.svelte](src/lib/components/ReplayEditor.svelte) 掛載 `<TooltipProvider delayDuration={350}>`。全面移除所有元件的原生 `title=` 屬性，改以 `<Tip>`（含 `<Kbd>` 快捷鍵徽章）呈現；工具列與面板圖示全面換用 `@lucide/svelte`。
  - 全面改寫所有周邊介面元件為 shadcn-svelte + HexoLauncher `--mcr-*` 色階（高密度 26–28px 控制項、12–13px 字級、`popover`/`card`/`muted`/`row` 層次分隔、無大面積純黑，brand 紅 `--mcr-primary` 嚴格限用於主要 CTA、作用中分頁／工具與焦點環）：
    - [TopBar.svelte](src/lib/components/TopBar.svelte)：匯出格式改用 shadcn `Select`，所有提示與快捷鍵改用 `<Tip>` 與 `<Kbd>`。
    - [StatusBar.svelte](src/lib/components/StatusBar.svelte) 與 [SplitHandle.svelte](src/lib/components/SplitHandle.svelte)：改用 `<Tip>` 與 `<Kbd>`，維持既有 splitter 拖曳與雙擊重設行為。
    - [PreviewArea.svelte](src/lib/components/PreviewArea.svelte)：改用 `Badge`、`mcr:bg-popover` 標頭與 `mcr:bg-row` 畫布底色，保留 `renderStatus` 與 `data-state`。
    - [Viewport3D.svelte](src/lib/components/Viewport3D.svelte)：`視圖`／`疊加`／`著色選項` 改用 `DropdownMenu`、`Checkbox`、`Slider`、`ToggleGroup`（`shadingPopOpen` 搭配 `forceMount` 確保 `terrainInfo` 常駐 DOM），左側浮動工具列改用 Lucide 圖示與 `Button` + `<Tip>`。
    - [Timeline.svelte](src/lib/components/Timeline.svelte) 與 [GraphEditor.svelte](src/lib/components/GraphEditor.svelte)：標頭改用 `Button`、`Checkbox`、`DropdownMenu` 與緊湊時間錶格；時間軸雙排軌道欄對齊畫布高度，曲線編輯器通道列保留色塊與 `Eye`/`EyeOff` 切換。
    - [PropertiesPanel.svelte](src/lib/components/PropertiesPanel.svelte)、[FollowPanel.svelte](src/lib/components/FollowPanel.svelte) 與 [ReplayContext.svelte](src/lib/components/ReplayContext.svelte)：左側垂直 `Tabs`（常駐三頁 DOM 確保參考影片與 `videoFile` 不卸載）、`ToggleGroup`（插值手把／側邊／規劃模式）、`Select`（目標玩家與手動鏡頭）、左標籤右輸入數值欄（保留 X/Y/Z 軸向色塊）、摺疊卡片與 `烘焙跟隨鏡頭` 主要動作按鈕。
    - [OpenPathDialog.svelte](src/lib/components/OpenPathDialog.svelte) 與 [ArchiveDialog.svelte](src/lib/components/ArchiveDialog.svelte)：改用 shadcn `Dialog`（經 `EditorView.pathDialogOpen`／`archiveDialogOpen` 與 `recording-actions.js` 控制，`preventScroll={false}`、`preventBodyPointerEvents={false}` 與 `mcr:data-[state=closed]:hidden` 確保不污染宿主 `body` 且 `Escape` 立即關閉）。
  - 精簡 [editor.css](src/lib/styles/editor.css) 移除與 shadcn 衝突的舊 Blender 元件樣式，保留 `.app` 網格配置、`.splitter`、`.canvas-wrap`、捲軸與數字輸入微調規則並改為 `--mcr-*` 變數。
  - 驗證結果（以 `pnpm dev --host 127.0.0.1 --port 5180 --strictPort` 執行後關閉）：`pnpm package`、`pnpm test` 18 檔 **67 項通過**（含 `styles-isolation.test.ts` 確認 `dist-lib/styles.css` 無全域規則）、`pnpm check` 與 host `svelte-check` **0 錯誤、0 警告**、`pnpm build` 成功；`e2e.mjs` 11 組行為全過（0 pageerror）；`check-ui-isolation.mjs`（含 20 次 mount／unmount 與 portal 隔離）通過；`check-host.mjs` 通過；`compare-ui.mjs --software-webgl` 獨立頁對 `--preflight` 6 張整圖 `pixels_with_delta>1 = 0`（僅 3 張在 SVG 反鋸齒邊緣有 1/255 通道進位差異，0 排版／樣式差異）；`viewport3d.js` 與 `editors2d.js` SHA-256 與 S1 完全相同（0 diff）；全元件 `title=` 稽核為 0 筆；8 張 1600×900 檢視截圖已完成產出與目視確認。
- **Shadcn 步驟 S4 · 收尾、文件、宿主範例與 E2E 穩定化（2026-12-10 完成）**：
  - **E2E 穩定化**：更新 [scripts/e2e.mjs](scripts/e2e.mjs)，把寫死 `waitForTimeout` 改為等待具體條件（canvas 尺寸與 `keyCount` 就緒、時鐘／欄位／影格數變更、Space 播放期收到 225p 互動請求、停止後收到最後一筆 450p 高解析請求、選單與 dialog 顯隱狀態，以及宿主雙實例按鍵更新），不放寬任何斷言；並在 [vite.config.ts](vite.config.ts) `server.watch.ignored` 排除 `dist/`、`ui-comparison/` 與 `dist-lib/styles/`（保留其餘 `dist-lib/` 監看使 `examples/host/` 即時取得打包結果），同時在 `e2e.mjs` 測試前對 `/` 與 `/examples/host/` 暖機至 `networkidle`，偵測到 Vite `full-reload`／導覽中斷時自動重試一次。
  - **樣式與死碼最終清理**：精簡並註解 [src/lib/styles/editor.css](src/lib/styles/editor.css) 的 6 段必要結構規則（根容器與拖曳游標、捲軸與原生控制項微調、CSS Grid 版面、`splitter` 擴大命中區、`canvas-wrap` 疊層、980px 響應式）；清除 [editor-shortcuts.js](src/lib/state/editor-shortcuts.js) 遺留的 `details.menu` 監聽器，以及 [editor-view.svelte.ts](src/lib/state/editor-view.svelte.ts)／[recording-actions.js](src/lib/state/recording-actions.js) 未使用的舊 `<dialog>` DOM `refs`。
  - **文件與宿主範例更新**：
    - [INTEGRATION.md](INTEGRATION.md) 新增「樣式匯入與主題覆寫（`--mcr-*`）」章節，包含 `mc-replay-editor/styles.css` 匯入方式、全部 `--mcr-*` token 對照表、Portal 繼承與隔離說明，以及將 `.mcr-editor` 的 `--mcr-*` 直接映射到 HexoLauncher `src/app.css` `--color-*`／`--radius-md` 的完整範例。
    - 更新 [examples/host/](examples/host/)（`main.ts` 顯式匯入 `mc-replay-editor/styles.css`、`Host.svelte` 與 `host.css` 新增「覆寫 `--mcr-*` 主題」即時切換按鈕與 `onTrackChange` 提交計數）。
  - **更新 README 截圖**：重新產生 1600×900 的 [screenshot.png](screenshot.png)（載入 26.1.2 錄影 `2026-12-03T21_33_27.zip`）。
  - **最終驗證結果**（以 `pnpm dev --host 127.0.0.1 --port 5180 --strictPort` 執行後關閉）：`pnpm package`、`pnpm test`（18 檔 67 項通過）、`pnpm check` 與 host `svelte-check`（0 錯誤、0 警告）、`pnpm build` 全部通過；在常駐 Vite dev server 下連續 3 次執行「`pnpm package` 立刻接 `node scripts/e2e.mjs`」全數通過（3/3，每次 11 組行為 0 pageerror）；`check-ui-isolation.mjs` 與 `check-host.mjs` 通過；`compare-ui.mjs --software-webgl` 獨立頁對 `--preflight` 6 張整圖 `delta > 1` 像素數皆為 0；`viewport3d.js` 與 `editors2d.js` SHA-256 與 S1 基準完全一致（0 diff）。
