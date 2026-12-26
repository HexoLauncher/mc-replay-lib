# 將 Replay Editor 嵌入 HexoLauncher

## 先跑宿主範例

從 `mc-replay-lib` 根目錄啟動後端，並在另一個終端執行 pnpm 指令。`<recording>` 換成要驗證的錄影路徑。

```powershell
cargo run --release --offline --bin mc-replay-editor -- --port 7878 "<recording>"
```

```powershell
pnpm --dir editor install
pnpm --dir editor package
pnpm --dir editor dev --host 127.0.0.1 --port 5175 --strictPort
```

在瀏覽器開啟 `http://127.0.0.1:5175/examples/host/`。範例從 `dist-lib` 的套件入口載入編輯器與 `mc-replay-editor/styles.css`，套用 Tailwind 4 Preflight，並直接用 `createHttpBackend('http://127.0.0.1:7878')` 跨 origin 連線，因此能驗證 Rust 的 CORS。工具列提供掛載、卸載、雙實例、覆寫 `--mcr-*` 主題、路徑提交計數（`onTrackChange`）與宿主按鈕。雙實例共用同一錄影 session，兩邊各自保存前端狀態、焦點和版面。

## 套件依賴

以下相對路徑假設 `HexoLauncher` 和 `mc-replay-lib` 是同一層的目錄。先在編輯器執行 `pnpm install` 與 `pnpm package`，再從 HexoLauncher 根目錄安裝前端套件。

```powershell
pnpm add "mc-replay-editor@file:../mc-replay-lib/editor"
```

若兩個專案已移入同一個 pnpm workspace，可在 launcher 宣告 `"mc-replay-editor": "workspace:*"`，並在 launcher 建置前產生編輯器的 `dist-lib`。Svelte peer dependency 為 `^5.55.3`。

在 launcher 的 `src-tauri/Cargo.toml` 加上 Rust 依賴。

```toml
[dependencies]
mc-replay-lib = { path = "../../mc-replay-lib" }
```

## Tauri 行程內的後端

以 Tauri managed state 保存 handle。下列 command 首次呼叫時以 port 0 啟動 loopback server，往後回傳相同 port。由於編輯器畫面由 SvelteKit 提供，範例使用 `static_root: None`。在既有 builder 加上 `.manage(ReplayEditorServer::default())`，並在現有 `tauri::generate_handler![…]` 登記 `replay_editor_port`。[Tauri State Management](https://v2.tauri.app/develop/state-management/)

```rust
use std::sync::Mutex;

use mc_replay_lib::editor_server::{EditorServerConfig, EditorServerHandle, spawn};
use tauri::{AppHandle, Manager, State};

#[derive(Default)]
struct ReplayEditorServer(Mutex<Option<EditorServerHandle>>);

#[tauri::command]
fn replay_editor_port(state: State<'_, ReplayEditorServer>) -> Result<u16, String> {
    let mut running = state.inner().0.lock().map_err(|error| error.to_string())?;
    if let Some(server) = running.as_ref() {
        return Ok(server.port());
    }
    let server = spawn(EditorServerConfig {
        port: 0,
        static_root: None,
        ..EditorServerConfig::default()
    }).map_err(|error| error.to_string())?;
    let port = server.port();
    *running = Some(server);
    Ok(port)
}

fn stop_replay_editor(app: &AppHandle) {
    let state = app.state::<ReplayEditorServer>();
    let running = state.inner().0.lock().ok().and_then(|mut slot| slot.take());
    if let Some(mut server) = running {
        let _ = server.stop();
    }
}
```

從既有 `background::on_run_event` 的 `RunEvent::Exit` 分支呼叫 `stop_replay_editor(app)`。關閉單一編輯器視窗時保留 server，重新開窗時沿用該錄影 session。純 API 模式（`static_root: None`、`demo_root: None`）下，`createHttpBackend` 的 `demoTrack` 在 `/demo/camera_free_12s.json` 回傳 404 時會自動改用套件內建的示範軌跡，宿主無需自行複製示範 JSON。

## SvelteKit 路由和單視窗入口

新增 `src/routes/(window)/replay-editor/+page.svelte`。直接以 `createHttpBackend('http://127.0.0.1:' + port)` 建立後端（無需覆寫 `demoTrack`），傳入 `recordingPath` 讓編輯器自動開啟指定錄影檔，並透過 `onDirtyChange` 追蹤未存檔修改：

```svelte
<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { onMount } from 'svelte';
  import { ReplayEditor, createHttpBackend, type EditorBackend } from 'mc-replay-editor';
  import { closeSelf } from '$lib/windows';

  let backend = $state.raw<EditorBackend>();
  let dirty = $state(false);
  let error = $state('');

  onMount(() => {
    let active = true;
    void invoke<number>('replay_editor_port').then(port => {
      if (!active) return;
      backend = createHttpBackend(`http://127.0.0.1:${port}`);
    }).catch(reason => {
      if (active) error = String(reason);
    });
    return () => { active = false; };
  });
</script>

<div class="h-full min-h-0">
  {#if backend}
    <ReplayEditor
      {backend}
      storageKey="nolauncher.replay-editor"
      onDirtyChange={next => (dirty = next)}
      onClose={() => void closeSelf()}
    />
  {:else}
    <p role="status">{error || '正在連線本地後端…'}</p>
  {/if}
</div>
```

`openAppWindow()` 以路徑衍生 label。所有錄影都使用固定的 `/replay-editor`，與既有 hash router 及二級視窗路由相容。第一次開窗前先用同一個 backend 開錄影。如果視窗已開，呼叫 `openAppWindow()` 將焦點切回去，可在編輯器內切換錄影，讓畫面和後端 session 同步。

```ts
import { invoke } from '@tauri-apps/api/core';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { createHttpBackend } from 'mc-replay-editor';
import { openAppWindow, type WindowSpec } from '$lib/windows';

const replayEditorWindow: WindowSpec = {
  path: '/replay-editor',
  title: 'MC Replay · 攝影機編輯器',
  width: 1440,
  height: 900
};

export async function openReplayEditor(recordingPath: string) {
  if (!(await WebviewWindow.getByLabel(replayEditorWindow.path))) {
    const port = await invoke<number>('replay_editor_port');
    await createHttpBackend(`http://127.0.0.1:${port}`).openReplay(recordingPath);
  }
  await openAppWindow(replayEditorWindow);
}
```

## 公開 API 與匯出型別

`mc-replay-editor` 匯出 `ReplayEditor`、`createHttpBackend`、`defaultDemoTrack`，以及完整 TypeScript 型別（`ReplayEditorProps`、`EditorBackend`、`CameraTrack`、`CameraKeyframe`、`CameraPose`、`MaskMode`、`MaskBox`、`MaskSchedule`、`BridgeMaskRequest`、`BridgeMaskStatus`、`ExportRequest`、`ExportStatus`、`ReplaySummary`、`ReplayMarker`、`TrackExportFormat` 等）。

```ts
export interface ReplayEditorProps {
  backend: EditorBackend;
  recordingPath?: string;
  storageKey?: string;
  autofocus?: boolean;
  onStatus?: (message: string) => void;
  onTrackChange?: (track: CameraTrack) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onClose?: () => void;
}
```

- `backend`：與本地 Rust server 溝通的介面，可用 `createHttpBackend(baseUrl)` 建立；內含預覽遮罩、方塊清單與影片輸出代理方法（`getMask`、`setMask`、`getBlocks`、`blockIconUrl`、`reopenPreview`、`startExport`、`exportStatus`、`cancelExport`）。`getBlocks`、`blockIconUrl` 與 `demoTrack` 為可選方法：未實作或請求失敗時，方塊名單仍支援手動輸入方塊 ID，且方塊圖示槽位會保持空白對齊；`createHttpBackend` 的 `blockIconUrl(id, version?)` 會指向本地端點 `GET /api/blocks/icon?id=<ns:block>&v=<mc_version>`（由本機已安裝的 Minecraft client JAR 即時繪製自含式 SVG 並快取，找不到或無可繪模型時回傳 404），`demoTrack` 在 `/demo/camera_free_12s.json` 回傳 404（例如 `demo_root: None`）時會自動改用套件內建的 `camera_free_12s.json`。另提供可選的 `pickSavePath?(suggestedPath: string): Promise<string | null>`，宿主（例如 Tauri 透過 `@tauri-apps/plugin-dialog`）覆寫後，「算繪動畫…」對話框的輸出路徑欄會顯示「瀏覽…」按鈕。
- `recordingPath?`：掛載時自動呼叫後端開啟指定錄影檔；省略時沿用後端既有 session 摘要。
- `storageKey?`：版面與視埠設定的 `localStorage` 前綴；省略時使用該實例記憶體設定。
- `autofocus?`：預設為 `true`，掛載後以 `preventScroll: true` 聚焦編輯器根節點，使載入完成即可按 `Space` 等快捷鍵操作；多實例並排時設為 `false` 以免搶奪焦點。宿主焦點於外部控制項時仍不攔截快捷鍵。
- `onStatus?`：編輯器狀態列訊息更新時通知宿主。
- `onTrackChange?`：攝影機路徑在**提交變更、復原（undo）、重做（redo）或載入新路徑（setTrack）**後觸發，傳入深複製（`structuredClone`）後的 `CameraTrack` 快照，避免宿主修改污染編輯器內部狀態或受後續原地拖曳影響。拖曳關鍵影格或手把期間不會觸發，放開並提交後才觸發一次；取消拖曳或無實際變更時不觸發。
- `onDirtyChange?`：當未存檔狀態改變時通知宿主（`true`／`false`）。由 `CameraDocument` 與 `MaskDocument` 共同以提交 stateId 比對目前狀態與最近一次存檔點：開啟錄影／載入完成、寫回錄影檔、下載新錄影檔、匯出攝影機路徑或啟動影片輸出（自動寫回路徑與遮罩）後歸零為 `false`；`commit` 後變為 `true`，`undo`／`redo` 回到存檔點對應狀態時會自動變回 `false`。
- `onClose?`：保留給宿主關閉視窗的回呼介面。

## 樣式匯入與主題覆寫（`--mcr-*`）

`mc-replay-editor` 透過 `"./styles.css"` 匯出已預先編譯完成的獨立樣式表（Tailwind 4 `prefix(mcr)`，全部規則皆限縮於 `.mcr-editor`，不含任何 `:root`／`html`／`body`／`*` 全域規則或 Preflight）。

- **開箱即用**：打包後的 `ReplayEditor` 元件本身已直接匯入這份 CSS，掛載即可使用，宿主無需在 Tailwind 4 設定把 `node_modules/mc-replay-editor` 加入 `@source`。
- **顯式匯入**：若宿主想自行控制樣式載入順序（例如在宿主樣式表之前載入以便覆寫 `--mcr-*`），可在入口直接匯入：

```ts
import 'mc-replay-editor/styles.css';
import { ReplayEditor, createHttpBackend } from 'mc-replay-editor';
```

- **Portal 隔離**：下拉選單（`DropdownMenu`）、`Select`、`Combobox`、`Dialog` 與 `Tooltip` 都會掛載在編輯器根節點內的 `.mcr-portal-root`，自動繼承 `.mcr-editor` 上的 `--mcr-*` 變數覆寫，並在元件卸載時一併清除，不污染宿主 `document.body`。

### 覆寫主題變數

預設配色採中性深灰調（無偏色、低裝飾、2px 扁平圓角）。若要在特定宿主或頁面調整色系，只需在 `.mcr-editor`（或外層容器指定 `.my-host .mcr-editor`）覆寫以下 `--mcr-*` 變數：

| 變數 | 用途 | 預設值 |
| --- | --- | --- |
| `--mcr-background` / `--mcr-foreground` | 主底色（頂列、狀態列、溝槽）與主文字 | `#141416` / `#d2d2d4` |
| `--mcr-card` / `--mcr-card-foreground` | 區域面板底色與文字 | `#212124` / `#d2d2d4` |
| `--mcr-popover` / `--mcr-popover-foreground` | 標頭列、浮動選單與對話框底色 | `#28282c` / `#d2d2d4` |
| `--mcr-muted` / `--mcr-muted-foreground` / `--mcr-faint` | 次要表面、次要與最淡文字 | `#212124` / `#929298` / `#77777d` |
| `--mcr-surface-row` / `--mcr-input` | 列表列／空舞台底色與輸入框底色 | `#18181a` / `#18181a` |
| `--mcr-secondary` / `--mcr-secondary-hover` / `--mcr-secondary-active` | 一般按鈕與控制項表面 | `#323236` / `#3c3c41` / `#2a2a2e` |
| `--mcr-accent` / `--mcr-accent-foreground` | 選取／作用中項目之中性強調填色 | `#3a3a40` / `#d2d2d4` |
| `--mcr-border` / `--mcr-border-strong` | 區塊邊框與強調邊框 | `#0e0e10` / `#46464c` |
| `--mcr-primary` / `--mcr-primary-hover` / `--mcr-primary-active` / `--mcr-primary-soft` / `--mcr-primary-foreground` | 錄製鍵、對話框主要確認鍵與錯誤／破壞性強調色 | `#d9443c` / `#e0554d` / `#b83730` / `rgb(217 68 60 / 0.14)` / `#f4f4f6` |
| `--mcr-ring` | 鍵盤焦點 1px 中性外框色 | `#8a8a92` |
| `--mcr-destructive` / `--mcr-destructive-foreground` / `--mcr-warning` / `--mcr-success` | 錯誤、警告與連線狀態點色 | `#d9443c` / `#f4f4f6` / `#d4963c` / `#46c878` |
| `--mcr-radius` | 基準圓角 | `2px` |

### 在 HexoLauncher 動態跟隨 `--color-*` 主題

若 HexoLauncher 支援動態切換主題或使用者自訂色盤，可在 `src/app.css`（或 `/replay-editor` 路由樣式）把 `.mcr-editor` 的 `--mcr-*` 直接映射到 HexoLauncher 的 `--color-*` token，編輯器就會即時跟著換色：

```css
.mcr-editor {
  --mcr-background: var(--color-window);
  --mcr-foreground: var(--color-ink);
  --mcr-card: var(--color-card);
  --mcr-card-foreground: var(--color-ink);
  --mcr-popover: var(--color-raised);
  --mcr-popover-foreground: var(--color-ink);
  --mcr-surface-row: var(--color-row);
  --mcr-muted: var(--color-group);
  --mcr-muted-foreground: var(--color-muted);
  --mcr-faint: var(--color-faint);
  --mcr-input: var(--color-input-off);

  --mcr-secondary: var(--color-btn);
  --mcr-secondary-hover: var(--color-btn-hi);
  --mcr-secondary-active: var(--color-btn-lo);
  --mcr-secondary-foreground: var(--color-ink);
  --mcr-accent: var(--color-btn-hi);
  --mcr-accent-foreground: var(--color-ink);

  --mcr-border: var(--color-line);
  --mcr-border-strong: var(--color-line-hi);

  --mcr-primary: var(--color-brand);
  --mcr-primary-hover: var(--color-brand-hi);
  --mcr-primary-active: var(--color-brand-lo);
  --mcr-primary-soft: var(--color-brand-soft);
  --mcr-primary-foreground: var(--color-brand-ink);
  --mcr-ring: var(--color-brand-line);

  --mcr-destructive: var(--color-danger);
  --mcr-destructive-foreground: var(--color-danger-ink);
  --mcr-warning: var(--color-warn);
  --mcr-radius: var(--radius-md);
}
```

## Tailwind、storage 和 loopback 設定

- 保留 launcher 的 `src/app.css` 內 `@import 'tailwindcss'` 與現有 Vite plugin。路由裡的 `h-full`、`min-h-0` 等 utility 由 Tailwind 4 掃描 launcher 的 `src/routes`。編輯器使用以 `.mcr-editor` 為範圍的預編譯 CSS（`mc-replay-editor/styles.css`），與宿主 Tailwind Preflight 完全相容，不會互相覆寫。如果 launcher 關閉自動掃描，可從 `src/app.css` 用 `@source "./routes";` 明確登記路由。[Tailwind 來源掃描](https://tailwindcss.com/docs/detecting-classes-in-source-files)
- `storageKey` 是版面與視埠設定前綴。範例固定為 `nolauncher.replay-editor`。同頁的額外測試實例應使用各自的 key。
- 目前 `openAppWindow()` 使用 `useHttpsScheme: true`。Rust 預設白名單包含 Windows 的 `https://tauri.localhost`，以及 `http://tauri.localhost`、`tauri://localhost` 和 HTTP loopback 至任意 port。保留預設的 `127.0.0.1` bind。如果 launcher 啟用 CSP，將 `http://127.0.0.1:*` 加入 `connect-src`。現有 capability 應涵蓋 `/replay-editor` 並允許依 label 建立、聚焦與關閉視窗。[Tauri CSP](https://v2.tauri.app/security/csp/) · [Tauri WebviewWindow 權限](https://v2.tauri.app/reference/javascript/api/namespacewebviewwindow/)
- 桌面驗收可依序開啟錄影、確認地形回應與可讀標頭、重複開窗確認 label 去重、關窗後再開確認版面復原，並確認完整退出 launcher 時後端 port 已關閉。實際 WebView2 的 loopback 行為需在 launcher 內驗證。
