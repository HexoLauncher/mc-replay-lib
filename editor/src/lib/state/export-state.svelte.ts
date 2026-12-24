import type { EditorBackend, HttpApiError } from '../backend.js';
import {
  classifyMaskError,
  cloneMaskSchedule,
  emptyMaskSchedule,
  hasActiveMask,
  inspectBridgeMaskResponse,
  toBridgeMaskPayload,
} from '../core/mask.js';
import { cleanTrackForExport, cubic } from '../core/model.js';
import type {
  ArchiveEdits,
  BridgeMaskStatus,
  CameraTrack,
  ExportStatus,
  MaskSchedule,
  ReplayMarker,
} from '../types.js';

export type ResolutionPreset = '720p' | '1080p' | '1440p' | '2160p' | 'custom';
export type ExportRangeMode = 'track' | 'trim' | 'custom';
export type ExportMaskMode = 'masked' | 'unmasked' | 'both';
export type ExportPhase = 'idle' | 'saving' | 'reopening' | 'pushing_mask' | 'starting' | 'polling' | 'restoring_mask';

export interface ExportCompletedOutput {
  label: string | null;
  path: string;
}

export interface ExportSettingsStorage {
  read(): Record<string, unknown>;
  write(value: { lastDir: string }): void;
}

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

/** Splits a Windows or POSIX file path into its parent folder and base file name. */
export function splitOutputPath(fullPath: string | null | undefined): { dir: string; fileName: string } {
  const raw = (fullPath ?? '').trim();
  if (!raw) return { dir: '', fileName: '' };
  const slashIdx = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
  if (slashIdx < 0) return { dir: '', fileName: raw };
  const fileName = raw.slice(slashIdx + 1);
  let dir = raw.slice(0, slashIdx);
  if (!dir && raw.startsWith('/')) {
    dir = '/';
  } else if (/^[A-Za-z]:$/.test(dir)) {
    dir = `${dir}\\`;
  }
  return { dir, fileName };
}

/** Joins an output folder and file name using the folder's separator (Windows or POSIX) and ensures `.mp4`. */
export function joinOutputPath(dir: string | null | undefined, fileName: string | null | undefined): string {
  const cleanDir = (dir ?? '').trim();
  let cleanName = (fileName ?? '').trim().replace(/^[\\/]+/, '');
  if (!cleanName) return '';
  if (!/\.mp4$/i.test(cleanName)) cleanName += '.mp4';
  if (!cleanDir) return cleanName;

  if (cleanDir === '/') return `/${cleanName}`;
  if (/^[A-Za-z]:[\\/]*$/.test(cleanDir)) {
    return `${cleanDir.slice(0, 2)}\\${cleanName}`;
  }
  const isWindows = cleanDir.includes('\\') || /^[A-Za-z]:/.test(cleanDir);
  const sep = isWindows ? '\\' : '/';
  const trimmedDir = cleanDir.replace(/[\\/]+$/, '');
  return `${trimmedDir}${sep}${cleanName}`;
}

/** Inserts a suffix (e.g. `_mask` or `_full`) before `.mp4` (or appends `.mp4` if absent). */
export function withOutputSuffix(fullPath: string, suffix: string): string {
  const raw = fullPath.trim();
  if (!raw) return '';
  if (/\.mp4$/i.test(raw)) {
    return raw.replace(/\.mp4$/i, `${suffix}.mp4`);
  }
  return `${raw}${suffix}.mp4`;
}

export function buildDefaultOutputParts(
  recordingPath: string | null | undefined,
  savedDir?: string | null,
  now = new Date(),
): { dir: string; fileName: string } {
  const stamp = formatTimestamp(now);
  const preferredDir = (savedDir ?? '').trim();
  const raw = (recordingPath ?? '').trim();
  if (!raw) return { dir: preferredDir, fileName: `render-${stamp}.mp4` };
  const clean = raw.replace(/[\\/]+$/, '');
  const { dir: recDir, fileName: base } = splitOutputPath(clean);
  const stem = base.replace(/\.(mcpr|zip)$/i, '') || 'replay';
  return {
    dir: preferredDir || recDir,
    fileName: `${stem}-${stamp}.mp4`,
  };
}

export function buildDefaultOutputPath(recordingPath: string | null | undefined, now = new Date()): string {
  const { dir, fileName } = buildDefaultOutputParts(recordingPath, null, now);
  return joinOutputPath(dir, fileName);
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
  shaderPack?: { name: string; enabled: boolean };
  pollIntervalMs?: number;
  onSaved?: () => void;
  onStatus?: (message: string) => void;
  onQuickIndexing?: () => void;
  onFinished?: () => void;
}

interface ExportPass {
  label: string | null;
  output: string;
  mask: MaskSchedule;
  clearsMask: boolean;
}

interface ActiveRun {
  ctx: StartExportContext;
  passes: ExportPass[];
  passIndex: number;
  width: number;
  height: number;
  fps: number;
  startMs: number;
  endMs: number;
  originalMask: MaskSchedule;
  maskModified: boolean;
  pollIntervalMs: number;
}

/** How long the done/cancelled chip stays in the status bar. */
export const CHIP_EXPIRY_MS = 10_000;

export class ExportState {
  dialogOpen = $state(false);
  outputDir = $state('');
  outputName = $state('');
  resolutionPreset = $state<ResolutionPreset>('1080p');
  width = $state(1920);
  height = $state(1080);
  fps = $state<24 | 30 | 60>(60);
  rangeMode = $state<ExportRangeMode>('track');
  maskMode = $state<ExportMaskMode>('both');
  customStartSec = $state('0');
  customEndSec = $state('10');

  phase = $state<ExportPhase>('idle');
  job = $state<ExportStatus>(idleJob());
  stepIndex = $state(0);
  stepTotal = $state(1);
  stepLabel = $state<string | null>(null);
  completedOutputs = $state<ExportCompletedOutput[]>([]);
  localError = $state<string | null>(null);
  quickIndexing = $state(false);
  quickIndexingDetail = $state<string | null>(null);
  cancelling = $state(false);
  /** Set ~10 s after a finished (done/cancelled) job so the status-bar chip disappears; failures stay. */
  chipExpired = $state(false);

  #pollTimer: ReturnType<typeof setTimeout> | null = null;
  #chipTimer: ReturnType<typeof setTimeout> | null = null;
  #storage: ExportSettingsStorage | null = null;
  #savedDir = '';
  #lastRecordingPath = '';
  #activeRun: ActiveRun | null = null;
  #disposed = false;

  get outputPath(): string {
    return joinOutputPath(this.outputDir, this.outputName);
  }

  set outputPath(value: string) {
    const { dir, fileName } = splitOutputPath(value);
    this.outputDir = dir;
    this.outputName = fileName;
    if (dir) this.#persistDir(dir);
  }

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

  readonly primaryOutput = $derived<string | null>(
    this.completedOutputs[0]?.path || this.job.output || this.outputPath || null,
  );

  readonly etaMs = $derived.by<number | null>(() => {
    if (this.job.frame <= 0 || this.job.frames <= this.job.frame || this.job.elapsed_ms <= 0) {
      return null;
    }
    const perFrame = this.job.elapsed_ms / this.job.frame;
    return Math.round(perFrame * (this.job.frames - this.job.frame));
  });

  readonly phaseLabel = $derived.by(() => {
    const stepPrefix = this.stepTotal > 1 && this.stepIndex > 0 && this.isRunning
      ? `${this.stepIndex}/${this.stepTotal}${this.stepLabel ? ` ${this.stepLabel}` : ''} · `
      : '';
    switch (this.phase) {
      case 'saving': return `${stepPrefix}正在儲存攝影機路徑與遮罩…`;
      case 'reopening': return `${stepPrefix}正在讓預覽客戶端重新載入錄影…`;
      case 'pushing_mask': return `${stepPrefix}正在套用方塊遮罩…`;
      case 'starting': return `${stepPrefix}正在啟動影片輸出…`;
      case 'restoring_mask': return '正在還原方塊遮罩設定…';
      default: break;
    }
    switch (this.job.state) {
      case 'preparing': return `${stepPrefix}正在準備算繪環境…`;
      case 'rendering': return `${stepPrefix}正在算繪影格…`;
      case 'encoding': return `${stepPrefix}正在編碼影片…`;
      case 'done': return this.completedOutputs.length > 1 ? `影片輸出完成（共 ${this.completedOutputs.length} 個檔案）` : '影片輸出完成';
      case 'failed': return '影片輸出失敗';
      case 'cancelled': return '已取消影片輸出';
      default: return '待命';
    }
  });

  attachStorage(storage: ExportSettingsStorage) {
    this.#storage = storage;
    try {
      const saved = storage.read();
      this.#savedDir = typeof saved.lastDir === 'string' ? saved.lastDir.trim() : '';
    } catch {
      this.#savedDir = '';
    }
  }

  #persistDir(dir: string) {
    const clean = dir.trim();
    if (!clean) return;
    this.#savedDir = clean;
    this.#storage?.write({ lastDir: clean });
  }

  setOutputDir(dir: string) {
    this.outputDir = dir;
    if (dir.trim()) this.#persistDir(dir);
  }

  resolvedOutputs(hasMaskBoxes: boolean): ExportCompletedOutput[] {
    const base = this.outputPath;
    if (!base) return [];
    if (!hasMaskBoxes) return [{ label: null, path: base }];
    if (this.maskMode === 'both') {
      return [
        { label: '套用遮罩', path: withOutputSuffix(base, '_mask') },
        { label: '無遮罩', path: withOutputSuffix(base, '_full') },
      ];
    }
    return [{ label: this.maskMode === 'masked' ? '套用遮罩' : '無遮罩', path: base }];
  }

  openDialog(
    recordingPath: string | null | undefined,
    track: CameraTrack,
    trackDurationMs: number,
    trimStartSec: string | number,
    trimEndSec: string | number,
  ) {
    const rec = (recordingPath ?? '').trim();
    if (!this.isRunning && (!this.outputName || rec !== this.#lastRecordingPath)) {
      const [replayStartMs, replayEndMs] = trackReplayRangeMs(track, trackDurationMs);
      const { dir, fileName } = buildDefaultOutputParts(rec, this.#savedDir);
      this.outputDir = dir;
      this.outputName = fileName;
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
    this.stepIndex = 0;
    this.stepTotal = 1;
    this.stepLabel = null;
    this.completedOutputs = [];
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

  async pickDirectory(backend: EditorBackend) {
    if (!backend.pickDirectory) return;
    try {
      const chosen = await backend.pickDirectory(this.outputDir || '');
      if (chosen) this.setOutputDir(chosen);
    } catch (err) {
      this.localError = (err as Error).message || '無法開啟資料夾對話框';
    }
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

  async #restoreOriginalMask(run: ActiveRun) {
    if (!run.maskModified || !run.ctx.backend.setMask || this.#disposed) return;
    run.maskModified = false;
    this.phase = 'restoring_mask';
    try {
      const payload = toBridgeMaskPayload(run.originalMask);
      await run.ctx.backend.setMask(payload, run.ctx.signal.aborted ? undefined : run.ctx.signal);
    } catch {
      // Best-effort restore; do not mask original export error or cancellation.
    }
  }

  async start(ctx: StartExportContext) {
    if (this.isRunning) return;
    const { backend, signal, track, markers, maskSchedule, trackDurationMs, trimStartSec, trimEndSec } = ctx;
    if (!backend.startExport || !backend.exportStatus || !backend.reopenPreview) {
      this.localError = '目前的後端未支援影片輸出介面';
      return;
    }

    const output = this.outputPath;
    if (!output) {
      this.localError = '請輸入輸出檔案名稱';
      return;
    }
    if (this.outputDir.trim()) this.#persistDir(this.outputDir);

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

    const originalMask: MaskSchedule = cloneMaskSchedule(maskSchedule);
    const clearedMask: MaskSchedule = emptyMaskSchedule();
    const maskActive = hasActiveMask(originalMask);
    const passes: ExportPass[] = !maskActive
      ? [{ label: null, output, mask: originalMask, clearsMask: false }]
      : this.maskMode === 'masked'
        ? [{ label: '套用遮罩', output, mask: originalMask, clearsMask: false }]
        : this.maskMode === 'unmasked'
          ? [{ label: '無遮罩', output, mask: clearedMask, clearsMask: true }]
          : [
              { label: '套用遮罩', output: withOutputSuffix(output, '_mask'), mask: originalMask, clearsMask: false },
              { label: '無遮罩', output: withOutputSuffix(output, '_full'), mask: clearedMask, clearsMask: true },
            ];

    this.localError = null;
    this.quickIndexing = false;
    this.quickIndexingDetail = null;
    this.cancelling = false;
    this.chipExpired = false;
    this.completedOutputs = [];
    this.stepTotal = passes.length;
    this.stepIndex = 1;
    this.stepLabel = passes[0].label;
    this.#clearChipTimer();
    this.job = { state: 'preparing', frame: 0, frames: 0, output: passes[0].output, error: null, elapsed_ms: 0 };

    const run: ActiveRun = {
      ctx,
      passes,
      passIndex: 0,
      width,
      height,
      fps,
      startMs,
      endMs,
      originalMask,
      maskModified: false,
      pollIntervalMs: ctx.pollIntervalMs ?? 500,
    };
    this.#activeRun = run;

    try {
      // Step 1: Save camera track + markers + original mask to the recording
      this.phase = 'saving';
      const edits: ArchiveEdits = {
        camera_track: cleanTrackForExport(track),
        markers,
        mask: originalMask,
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

      await this.#beginPass(run, 0);
    } catch (err) {
      await this.#handleRunError(run, err);
    }
  }

  async #beginPass(run: ActiveRun, passIndex: number) {
    const { backend, signal } = run.ctx;
    const pass = run.passes[passIndex];
    run.passIndex = passIndex;
    this.stepIndex = passIndex + 1;
    this.stepLabel = pass.label;
    this.job = { state: 'preparing', frame: 0, frames: 0, output: pass.output, error: null, elapsed_ms: 0 };

    // Push pass mask to bridge
    if (backend.setMask) {
      this.phase = 'pushing_mask';
      const payload = toBridgeMaskPayload(pass.mask);
      let maskResponse: BridgeMaskStatus | undefined;
      try {
        maskResponse = await backend.setMask(payload, signal);
        if (pass.clearsMask) run.maskModified = true;
      } catch (err) {
        const info = classifyMaskError(err);
        if (hasActiveMask(pass.mask) || pass.clearsMask) {
          throw new Error(info.message);
        }
        // When mask is off/empty, allow export on bridges that don't implement /mask yet.
      }
      signal.throwIfAborted();
      if (maskResponse !== undefined) {
        const feedback = inspectBridgeMaskResponse(payload, maskResponse);
        if (feedback.unsupported && feedback.error) {
          throw new Error(feedback.error);
        }
      }
    }

    // Start export on bridge
    this.phase = 'starting';
    await backend.startExport!({
      output: pass.output,
      width: run.width,
      height: run.height,
      fps: run.fps,
      start_ms: run.startMs,
      end_ms: run.endMs,
      ...(run.ctx.shaderPack ? { shader_pack: run.ctx.shaderPack.name, shaders: run.ctx.shaderPack.enabled } : {}),
    }, signal);
    signal.throwIfAborted();

    // Poll export status
    this.phase = 'polling';
    this.#schedulePoll(run, Math.min(200, run.pollIntervalMs));
  }

  async #handleRunError(run: ActiveRun, err: unknown) {
    const { ctx } = run;
    if (ctx.signal.aborted || this.#disposed) {
      await this.#restoreOriginalMask(run);
      this.#activeRun = null;
      return;
    }
    await this.#restoreOriginalMask(run);
    this.#activeRun = null;
    const msg = (err as Error).message || String(err);
    this.phase = 'idle';
    this.cancelling = false;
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

  #schedulePoll(run: ActiveRun, delayMs: number) {
    this.#stopPolling();
    const { backend, signal, onStatus, onFinished } = run.ctx;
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
          const pass = run.passes[run.passIndex];
          if (next.state === 'done' && !this.cancelling) {
            const finishedPath = next.output || pass.output;
            this.completedOutputs = [...this.completedOutputs, { label: pass.label, path: finishedPath }];
            if (run.passIndex + 1 < run.passes.length) {
              try {
                await this.#beginPass(run, run.passIndex + 1);
              } catch (err) {
                await this.#handleRunError(run, err);
              }
              return;
            }
            await this.#restoreOriginalMask(run);
            this.#activeRun = null;
            this.phase = 'idle';
            this.cancelling = false;
            this.#armChipExpiry();
            onStatus?.(
              this.completedOutputs.length > 1
                ? `雙軌影片輸出完成（共 ${this.completedOutputs.length} 個檔案）`
                : `影片輸出完成：${finishedPath}`,
            );
            onFinished?.();
            return;
          }

          await this.#restoreOriginalMask(run);
          this.#activeRun = null;
          this.phase = 'idle';
          const wasCancelling = this.cancelling;
          this.cancelling = false;
          if (next.state === 'cancelled' || wasCancelling) {
            this.job = { ...next, state: 'cancelled' };
            this.#armChipExpiry();
            onStatus?.('已取消影片輸出');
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
          }
          onFinished?.();
          return;
        }
        this.#schedulePoll(run, run.pollIntervalMs);
      } catch (err) {
        await this.#handleRunError(run, err);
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
    this.#activeRun = null;
    this.#stopPolling();
    this.#clearChipTimer();
  }
}
