import type { EditorBackend, HttpApiError } from '../backend.js';
import { classifyMaskError, toBridgeMaskPayload } from '../core/mask.js';
import { cleanTrackForExport, cubic } from '../core/model.js';
import type {
  ArchiveEdits,
  CameraTrack,
  ExportStatus,
  MaskSchedule,
  ReplayMarker,
} from '../types.js';

export type ResolutionPreset = '720p' | '1080p' | '1440p' | '2160p' | 'custom';
export type ExportRangeMode = 'track' | 'trim' | 'custom';
export type ExportPhase = 'idle' | 'saving' | 'reopening' | 'pushing_mask' | 'starting' | 'polling';

export const RESOLUTION_PRESETS: Record<Exclude<ResolutionPreset, 'custom'>, [number, number]> = {
  '720p': [1280, 720],
  '1080p': [1920, 1080],
  '1440p': [2560, 1440],
  '2160p': [3840, 2160],
};

function idleJob(): ExportStatus {
  return {
    state: 'idle',
    frame: 0,
    frames: 0,
    output: null,
    error: null,
    elapsed_ms: 0,
  };
}

function formatTimestamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function buildDefaultOutputPath(recordingPath: string | null | undefined, now = new Date()): string {
  const stamp = formatTimestamp(now);
  const raw = (recordingPath ?? '').trim();
  if (!raw) return `render-${stamp}.mp4`;
  const sep = raw.includes('\\') ? '\\' : '/';
  const clean = raw.replace(/[\\/]+$/, '');
  const slashIdx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  const dir = slashIdx >= 0 ? clean.slice(0, slashIdx) : '';
  const base = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  const stem = base.replace(/\.(mcpr|zip)$/i, '') || 'replay';
  const fileName = `${stem}-${stamp}.mp4`;
  return dir ? `${dir}${sep}${fileName}` : fileName;
}

export function formatDurationCompact(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    return `${hrs}:${String(mins % 60).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function trackReplayRangeMs(track: CameraTrack | null | undefined, fallbackDurationMs = 0): [number, number] {
  const keys = track?.keyframes ?? [];
  let minMs = Infinity;
  let maxMs = -Infinity;
  for (const key of keys) {
    if (typeof key.replay_ms === 'number' && Number.isFinite(key.replay_ms)) {
      const clamped = Math.max(0, key.replay_ms);
      if (clamped < minMs) minMs = clamped;
      if (clamped > maxMs) maxMs = clamped;
    }
  }
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1];
    const b = keys[i];
    if (a.replay_out_ms == null && b.replay_in_ms == null) continue;
    const out = a.replay_out_ms ?? a.replay_ms + (b.replay_ms - a.replay_ms) / 3;
    const incoming = b.replay_in_ms ?? a.replay_ms + ((b.replay_ms - a.replay_ms) * 2) / 3;
    for (let step = 1; step < 16; step++) {
      const value = Math.max(0, cubic(a.replay_ms, out, incoming, b.replay_ms, step / 16));
      if (value < minMs) minMs = value;
      if (value > maxMs) maxMs = value;
    }
  }
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) {
    return [0, Math.max(50, Math.round(fallbackDurationMs))];
  }
  const start = Math.max(0, Math.round(minMs));
  const end = Math.round(maxMs);
  if (end <= start) {
    const outputSpan = keys.length >= 2
      ? Math.max(0, keys[keys.length - 1].output_ms - keys[0].output_ms)
      : fallbackDurationMs;
    return [start, start + Math.max(50, Math.round(outputSpan))];
  }
  return [start, end];
}

export function isQuickIndexingError(error: unknown, previewQuickModePending = false): boolean {
  const err = error as Partial<HttpApiError> | null | undefined;
  if (err?.quick_mode_pending) return true;
  const msg = typeof error === 'string'
    ? error
    : (typeof err?.message === 'string' ? err.message : String(error ?? ''));
  if (/快速跳轉索引|建立索引|quick[_ -]?mode|quick[_ -]?index|still indexing/i.test(msg)) {
    return true;
  }
  if (previewQuickModePending && (err?.status === 503 || err?.busy)) {
    return true;
  }
  return false;
}

export interface StartExportContext {
  backend: EditorBackend;
  signal: AbortSignal;
  track: CameraTrack;
  markers: ReplayMarker[];
  maskSchedule: MaskSchedule;
  trackDurationMs: number;
  trimStartSec: string | number;
  trimEndSec: string | number;
  previewQuickModePending?: boolean;
  onSaved?: () => void;
  onStatus?: (message: string) => void;
  onQuickIndexing?: () => void;
  onFinished?: () => void;
}

/** How long the done/cancelled chip stays in the status bar. */
export const CHIP_EXPIRY_MS = 10_000;

export class ExportState {
  dialogOpen = $state(false);
  outputPath = $state('');
  resolutionPreset = $state<ResolutionPreset>('1080p');
  width = $state(1920);
  height = $state(1080);
  fps = $state<24 | 30 | 60>(60);
  rangeMode = $state<ExportRangeMode>('track');
  customStartSec = $state('0');
  customEndSec = $state('10');

  phase = $state<ExportPhase>('idle');
  job = $state<ExportStatus>(idleJob());
  localError = $state<string | null>(null);
  quickIndexing = $state(false);
  quickIndexingDetail = $state<string | null>(null);
  cancelling = $state(false);
  /** Set ~10 s after a finished (done/cancelled) job so the status-bar chip disappears; failures stay. */
  chipExpired = $state(false);

  #pollTimer: ReturnType<typeof setTimeout> | null = null;
  #chipTimer: ReturnType<typeof setTimeout> | null = null;
  #lastRecordingPath = '';
  #disposed = false;

  readonly isRunning = $derived(
    this.phase !== 'idle'
    || this.job.state === 'preparing'
    || this.job.state === 'rendering'
    || this.job.state === 'encoding',
  );

  /** Status-bar chip: running, failed (sticky), or done/cancelled until it expires. */
  readonly showStatusChip = $derived(
    this.isRunning
    || this.job.state === 'failed'
    || ((this.job.state === 'done' || this.job.state === 'cancelled') && !this.chipExpired),
  );

  readonly progress = $derived(
    this.job.frames > 0 ? Math.min(1, Math.max(0, this.job.frame / this.job.frames)) : 0,
  );

  readonly etaMs = $derived.by<number | null>(() => {
    if (this.job.frame <= 0 || this.job.frames <= this.job.frame || this.job.elapsed_ms <= 0) {
      return null;
    }
    const perFrame = this.job.elapsed_ms / this.job.frame;
    return Math.round(perFrame * (this.job.frames - this.job.frame));
  });

  readonly phaseLabel = $derived.by(() => {
    switch (this.phase) {
      case 'saving': return '正在儲存攝影機路徑與遮罩…';
      case 'reopening': return '正在讓預覽客戶端重新載入錄影…';
      case 'pushing_mask': return '正在套用方塊遮罩…';
      case 'starting': return '正在啟動影片輸出…';
      default: break;
    }
    switch (this.job.state) {
      case 'preparing': return '正在準備算繪環境…';
      case 'rendering': return '正在算繪影格…';
      case 'encoding': return '正在編碼影片…';
      case 'done': return '影片輸出完成';
      case 'failed': return '影片輸出失敗';
      case 'cancelled': return '已取消影片輸出';
      default: return '待命';
    }
  });

  openDialog(
    recordingPath: string | null | undefined,
    track: CameraTrack,
    trackDurationMs: number,
    trimStartSec: string | number,
    trimEndSec: string | number,
  ) {
    const rec = (recordingPath ?? '').trim();
    if (!this.isRunning && (!this.outputPath || rec !== this.#lastRecordingPath)) {
      const [replayStartMs, replayEndMs] = trackReplayRangeMs(track, trackDurationMs);
      this.outputPath = buildDefaultOutputPath(rec);
      this.customStartSec = (replayStartMs / 1000).toFixed(2);
      this.customEndSec = (replayEndMs / 1000).toFixed(2);
      this.#lastRecordingPath = rec;
      void trimStartSec;
      void trimEndSec;
    }
    this.dialogOpen = true;
  }

  closeDialog() {
    this.dialogOpen = false;
  }

  resetResult() {
    if (this.isRunning) return;
    this.job = idleJob();
    this.localError = null;
    this.quickIndexing = false;
    this.quickIndexingDetail = null;
    this.phase = 'idle';
  }

  applyResolutionPreset(preset: ResolutionPreset) {
    this.resolutionPreset = preset;
    if (preset !== 'custom') {
      const [w, h] = RESOLUTION_PRESETS[preset];
      this.width = w;
      this.height = h;
    }
  }

  setCustomDimension(axis: 'width' | 'height', value: number) {
    if (!Number.isFinite(value)) return;
    const clamped = Math.max(16, Math.min(7680, Math.round(value)));
    this[axis] = clamped;
    const matched = (Object.entries(RESOLUTION_PRESETS) as [Exclude<ResolutionPreset, 'custom'>, [number, number]][])
      .find(([, [w, h]]) => w === this.width && h === this.height);
    this.resolutionPreset = matched ? matched[0] : 'custom';
  }

  resolveRangeMs(
    track: CameraTrack,
    trackDurationMs: number,
    trimStartSec: string | number,
    trimEndSec: string | number,
  ): [number, number] {
    if (this.rangeMode === 'track') {
      return trackReplayRangeMs(track, trackDurationMs);
    }
    if (this.rangeMode === 'trim') {
      const start = Math.max(0, Math.round(Number(trimStartSec) * 1000));
      const end = Math.max(0, Math.round(Number(trimEndSec) * 1000));
      return [start, end];
    }
    const start = Math.max(0, Math.round(Number(this.customStartSec) * 1000));
    const end = Math.max(0, Math.round(Number(this.customEndSec) * 1000));
    return [start, end];
  }

  async pickPath(backend: EditorBackend) {
    if (!backend.pickSavePath) return;
    try {
      const chosen = await backend.pickSavePath(this.outputPath || 'render.mp4');
      if (chosen) this.outputPath = chosen;
    } catch (err) {
      this.localError = (err as Error).message || '無法開啟儲存對話框';
    }
  }

  #armChipExpiry() {
    this.#clearChipTimer();
    this.#chipTimer = setTimeout(() => {
      this.#chipTimer = null;
      this.chipExpired = true;
    }, CHIP_EXPIRY_MS);
  }

  #clearChipTimer() {
    if (this.#chipTimer !== null) clearTimeout(this.#chipTimer);
    this.#chipTimer = null;
  }

  #stopPolling() {
    if (this.#pollTimer !== null) {
      clearTimeout(this.#pollTimer);
      this.#pollTimer = null;
    }
  }

  async start(ctx: StartExportContext) {
    if (this.isRunning) return;
    const { backend, signal, track, markers, maskSchedule, trackDurationMs, trimStartSec, trimEndSec } = ctx;
    if (!backend.startExport || !backend.exportStatus || !backend.reopenPreview) {
      this.localError = '目前的後端未支援影片輸出介面';
      return;
    }

    const output = this.outputPath.trim();
    if (!output) {
      this.localError = '請輸入輸出影片路徑';
      return;
    }
    const width = Math.round(Number(this.width));
    const height = Math.round(Number(this.height));
    const fps = Math.round(Number(this.fps));
    if (!Number.isFinite(width) || !Number.isFinite(height) || width < 16 || height < 16) {
      this.localError = '解析度必須為有效的正整數（至少 16×16）';
      return;
    }
    if (!Number.isFinite(fps) || fps <= 0) {
      this.localError = '影格率 (FPS) 必須大於 0';
      return;
    }
    const [startMs, endMs] = this.resolveRangeMs(track, trackDurationMs, trimStartSec, trimEndSec);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      this.localError = '結束時間必須大於起始時間';
      return;
    }

    this.localError = null;
    this.quickIndexing = false;
    this.quickIndexingDetail = null;
    this.cancelling = false;
    this.chipExpired = false;
    this.#clearChipTimer();
    this.job = { state: 'preparing', frame: 0, frames: 0, output, error: null, elapsed_ms: 0 };

    try {
      // Step 1: Save camera track + markers + mask to the recording
      this.phase = 'saving';
      const edits: ArchiveEdits = {
        camera_track: cleanTrackForExport(track),
        markers,
        mask: maskSchedule,
      };
      const saveResult = await backend.saveReplay(null, edits, signal);
      signal.throwIfAborted();
      ctx.onSaved?.();

      // Step 2: Re-open recording in preview client unless /api/replay/save already closed & reopened it.
      if (!saveResult?.bridge_reopened) {
        this.phase = 'reopening';
        await backend.reopenPreview(signal);
        signal.throwIfAborted();
      }

      // Step 3: Push current mask schedule to bridge
      if (backend.setMask) {
        this.phase = 'pushing_mask';
        const payload = toBridgeMaskPayload(maskSchedule);
        try {
          await backend.setMask(payload, signal);
        } catch (err) {
          const info = classifyMaskError(err);
          const hasActiveBoxes = maskSchedule.mode !== 'off' && maskSchedule.boxes.some(b => b.enabled);
          if (hasActiveBoxes) {
            throw new Error(info.message);
          }
          // When mask is off/empty, allow export on bridges that don't implement /mask yet.
        }
        signal.throwIfAborted();
      }

      // Step 4: Start export
      this.phase = 'starting';
      await backend.startExport({
        output,
        width,
        height,
        fps,
        start_ms: startMs,
        end_ms: endMs,
      }, signal);
      signal.throwIfAborted();

      // Step 5: Poll GET /api/preview/export every 500ms
      this.phase = 'polling';
      this.#schedulePoll(backend, signal, ctx.onStatus, ctx.onFinished, 200);
    } catch (err) {
      if (signal.aborted || this.#disposed) return;
      const msg = (err as Error).message || String(err);
      this.phase = 'idle';
      if (isQuickIndexingError(err, Boolean(ctx.previewQuickModePending))) {
        this.quickIndexing = true;
        this.quickIndexingDetail = msg;
        this.localError = null;
        this.job = idleJob();
        ctx.onStatus?.('Replay Mod 正在建立快速跳轉索引，完成後即可開始輸出影片');
        ctx.onQuickIndexing?.();
        ctx.onFinished?.();
        return;
      }
      this.localError = msg;
      this.job = { ...this.job, state: 'failed', error: msg };
      ctx.onStatus?.(`影片輸出失敗：${msg}`);
      ctx.onFinished?.();
    }
  }

  #schedulePoll(
    backend: EditorBackend,
    signal: AbortSignal,
    onStatus?: (message: string) => void,
    onFinished?: () => void,
    delayMs = 500,
  ) {
    this.#stopPolling();
    if (this.#disposed || signal.aborted) return;
    this.#pollTimer = setTimeout(async () => {
      this.#pollTimer = null;
      if (this.#disposed || signal.aborted || !backend.exportStatus) return;
      try {
        const next = await backend.exportStatus(signal);
        if (this.#disposed || signal.aborted) return;
        this.job = next;
        const terminal = next.state === 'done' || next.state === 'failed' || next.state === 'cancelled' || next.state === 'idle';
        if (terminal) {
          this.phase = 'idle';
          this.cancelling = false;
          if (next.state === 'done' || next.state === 'cancelled') this.#armChipExpiry();
          if (next.state === 'done') {
            onStatus?.(`影片輸出完成：${next.output || this.outputPath}`);
          } else if (next.state === 'failed') {
            if (isQuickIndexingError(next.error ?? '')) {
              this.quickIndexing = true;
              this.quickIndexingDetail = next.error || null;
              this.localError = null;
              this.job = idleJob();
              onStatus?.('Replay Mod 正在建立快速跳轉索引，完成後即可開始輸出影片');
            } else {
              onStatus?.(`影片輸出失敗：${next.error || '未知錯誤'}`);
            }
          } else if (next.state === 'cancelled') {
            onStatus?.('已取消影片輸出');
          }
          onFinished?.();
          return;
        }
        this.#schedulePoll(backend, signal, onStatus, onFinished, 500);
      } catch (err) {
        if (this.#disposed || signal.aborted) return;
        const msg = (err as Error).message || String(err);
        this.phase = 'idle';
        this.cancelling = false;
        this.localError = msg;
        this.job = { ...this.job, state: 'failed', error: msg };
        onStatus?.(`查詢輸出進度失敗：${msg}`);
        onFinished?.();
      }
    }, delayMs);
  }

  async cancel(backend: EditorBackend, signal: AbortSignal, onStatus?: (message: string) => void) {
    if (!backend.cancelExport || this.cancelling) return;
    this.cancelling = true;
    try {
      await backend.cancelExport(signal);
      onStatus?.('正在取消影片輸出…');
    } catch (err) {
      this.cancelling = false;
      this.localError = (err as Error).message || String(err);
    }
  }

  dispose() {
    this.#disposed = true;
    this.#stopPolling();
    this.#clearChipTimer();
  }
}
