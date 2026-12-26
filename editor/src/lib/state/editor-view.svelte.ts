import { getContext, setContext } from 'svelte';
import type { EditorBackend } from '../backend.js';
import {
  clamp,
  clone,
  fromMinecraftAngles,
  fromYawPitchRoll,
  getKeyTangentMode,
  insertKey,
  markersToTrackLocal,
  movePositionKey,
  sampleTrack,
  toMinecraftAngles,
  toYawPitchRoll,
} from '../core/model.js';
import { CHANNELS } from '../rendering/editors2d.js';
import type { CameraTrack, Quaternion, Vec3 } from '../types.js';
import { CameraDocument } from './camera-document.svelte.js';
import { clock } from './clock.js';
import { CurveView } from './curve-view.svelte.js';
import { ExportState } from './export-state.svelte.js';
import { FollowSettings } from './follow-settings.svelte.js';
import { MaskDocument } from './mask-document.svelte.js';
import { Playback } from './playback.svelte.js';
import { StatusState } from './status-state.svelte.js';
import { PreviewState } from './preview-state.svelte.js';
import type { createRecordingActions } from './recording-actions.js';
import { ReplayData } from './replay-data.svelte.js';
import { ViewportSettings } from './viewport-settings.svelte.js';

const key = Symbol.for('mc-replay-editor.EditorView');

export interface InspectorField {
  label: string;
  name: string;
  value: number;
  step: string;
  color?: string;
}

export interface InspectorFieldGroup {
  label: string;
  detail?: string;
  fields: InspectorField[];
}

export interface CurveChannelItem {
  id: string;
  label: string;
  color: string;
  active: boolean;
  visible: boolean;
}

export interface EditorRuntime {
  backend: EditorBackend;
  signal: AbortSignal;
  viewport: {
    setCameraView: () => void;
    setLockCameraToView: (locked: boolean) => void;
    alignActiveCameraToView: () => void;
    setTransformMode: (mode: string) => void;
    startFlyModal: () => void;
    toggleOrtho: () => void;
    snapAxisView: (axis: string) => void;
    setShadingMode: (mode: string) => void;
    frameAll: () => void;
  };
  editors2d: {
    frameAll: (curveOnly?: boolean) => void;
  };
  reloadTerrain: () => void;
  scheduleEntityFetch: () => void;
  setTrack: (track: CameraTrack, source: string) => void;
  status: (message: string) => void;
}

export type RecordingActions = ReturnType<typeof createRecordingActions>;

export class EditorView {
  readonly cameraDocument: CameraDocument;
  readonly maskDocument: MaskDocument;
  readonly exportState = new ExportState();
  readonly playback: Playback;
  readonly curveView = new CurveView();
  readonly replayData = new ReplayData();
  readonly follow: FollowSettings;
  readonly viewport = new ViewportSettings();
  readonly preview = new PreviewState();
  readonly statusLine = new StatusState();

  snap = $state(true);
  selectionKind = $state<'keyframe' | 'mask'>('keyframe');
  exportFormat = $state<'free_camera' | 'replaymod_timelines' | 'replaymod_markers' | 'flashback_editor'>('free_camera');
  panel = $state({
    tab: 'viewKeyPane',
  });
  archive = $state({
    trim: false,
    trimStart: '0' as string | number,
    trimEnd: '10' as string | number,
    outputPath: '',
    rename: '',
    writeTrack: true,
    writeMarkers: true,
    writeMask: true,
  });
  pathDialogOpen = $state(false);
  archiveDialogOpen = $state(false);
  localPath = $state('');
  recordings = $state.raw<RecordingActions | null>(null);
  portalTarget = $state.raw<HTMLElement | undefined>(undefined);
  viewportResetEpoch = $state(0);
  curveResetEpoch = $state(0);
  previewRefreshEpoch = $state(0);

  readonly refs: {
    viewport3d?: HTMLCanvasElement;
    viewportHud?: HTMLCanvasElement;
    viewportRenderedBg?: HTMLImageElement;
    timelineCanvas?: HTMLCanvasElement;
    curveCanvas?: HTMLCanvasElement;
    replayFile?: HTMLInputElement;
    trackFile?: HTMLInputElement;
    downloadLink?: HTMLAnchorElement;
  } = {};

  #runtime = $state.raw<EditorRuntime | null>(null);
  #onDirtyChange?: (dirty: boolean) => void;
  #lastNotifiedDirty = false;
  #undoKinds = $state.raw<('track' | 'mask')[]>([]);
  #redoKinds = $state.raw<('track' | 'mask')[]>([]);

  readonly currentReplayMs = $derived.by(() => {
    this.cameraDocument.revision;
    return sampleTrack(this.cameraDocument.track, this.playback.playhead)?.replay_ms ?? 0;
  });

  readonly replayDuration = $derived.by(() => {
    this.cameraDocument.revision;
    return this.replayData.durationMs(this.cameraDocument.track.keyframes);
  });

  readonly timeline = $derived.by(() => {
    this.cameraDocument.revision;
    const sample = sampleTrack(this.cameraDocument.track, this.playback.playhead);
    const repMs = sample?.replay_ms ?? 0;
    const summary = this.replayData.summary;
    return {
      outputClock: clock(this.playback.playhead),
      replayClock: clock(repMs),
      overrun: Boolean(summary && repMs > summary.duration_ms),
      replayClockSub: '錄影',
      replayClockTip: summary
        ? `此時鏡頭對應的錄影時間（${Math.round(repMs / 50)}t / ${(summary.duration_ms / 1000).toFixed(1)}s）${repMs > summary.duration_ms ? '，已超出錄影長度' : ''}`
        : `此時鏡頭對應的錄影時間（${Math.round(repMs / 50)}t）`,
      keySummary: `${this.cameraDocument.track.keyframes.length} 個關鍵影格 · 總長 ${(this.cameraDocument.duration / 1000).toFixed(1)}s`,
      replaySummary: `來源 ${(this.replayDuration / 1000).toFixed(1)}s · 標記 ${this.replayData.markers.length}`,
      playing: this.playback.playing,
      autoKey: this.playback.autoKey,
    };
  });

  readonly availability = $derived.by(() => {
    this.cameraDocument.revision;
    this.maskDocument.revision;
    return {
      undo: this.cameraDocument.canUndo || this.maskDocument.canUndo,
      redo: this.cameraDocument.canRedo || this.maskDocument.canRedo,
      deleteKey: this.cameraDocument.track.keyframes.length > 1,
      archive: this.replayData.backendOnline && Boolean(this.replayData.summary),
      markersToTrack: this.replayData.markers.length > 0,
    };
  });

  readonly keyLabel = $derived.by(() => {
    this.cameraDocument.revision;
    const keys = this.cameraDocument.track.keyframes;
    if (!keys[this.cameraDocument.selected]) return '';
    const multiNote = this.cameraDocument.selectedSet.size > 1 ? ` (已選 ${this.cameraDocument.selectedSet.size})` : '';
    return `#${this.cameraDocument.selected + 1} / ${keys.length}${multiNote}`;
  });

  readonly tangent = $derived.by(() => {
    this.cameraDocument.revision;
    const key = this.cameraDocument.track.keyframes[this.cameraDocument.selected];
    return key ? getKeyTangentMode(key) : '';
  });

  readonly fields = $derived.by<InspectorFieldGroup[]>(() => {
    this.cameraDocument.revision;
    const key = this.cameraDocument.track.keyframes[this.cameraDocument.selected];
    if (!key) return [];
    const [yaw, pitch, roll] = toYawPitchRoll(key.pose.rotation);
    const [mcYaw] = toMinecraftAngles(key.pose.rotation);
    const field = (label: string, name: string, n: number, step: string, color?: string): InspectorField => ({
      label, name, value: Number(n.toFixed(4)), step, color,
    });
    return [
      {
        label: '時間', detail: `tick ${Math.round(key.replay_ms / 50)}`, fields: [
          field('輸出（秒）', 'output', key.output_ms / 1000, '0.05'),
          field('錄影（秒）', 'replay', key.replay_ms / 1000, '0.05'),
        ],
      },
      {
        label: '位置', detail: '方塊', fields: [
          field('位置 X', 'x', key.pose.position[0], '0.2', '#ff3352'),
          field('Y', 'y', key.pose.position[1], '0.2', '#8bdc00'),
          field('Z', 'z', key.pose.position[2], '0.2', '#2890ff'),
        ],
      },
      {
        label: '旋轉與鏡頭', detail: `MC yaw ${mcYaw.toFixed(1)}°`, fields: [
          field('偏航 Yaw', 'yaw', yaw, '0.5'),
          field('俯仰 Pitch', 'pitch', pitch, '0.5'),
          field('翻滾 Roll', 'roll', roll, '0.5'),
        ],
      },
      { label: '鏡頭', fields: [field('視野 FOV°', 'fov', key.pose.fov_deg, '0.5')] },
    ];
  });

  readonly channels = $derived<CurveChannelItem[]>(CHANNELS.map(channel => ({
    ...channel,
    active: channel.id === this.curveView.activeChannel,
    visible: this.curveView.visibleChannels.has(channel.id),
  })));

  readonly normalizeCurves = $derived(this.curveView.normalize);

  constructor(
    private readonly prefix: string,
    onTrackChange?: (track: CameraTrack) => void,
    onDirtyChange?: (dirty: boolean) => void,
  ) {
    this.#onDirtyChange = onDirtyChange;
    const recordHistory = (kind: 'track' | 'mask') => (event: 'push' | 'clear') => {
      if (event === 'push') {
        this.#undoKinds = [...this.#undoKinds.slice(-199), kind];
        this.#redoKinds = [];
      } else {
        this.#undoKinds = this.#undoKinds.filter(k => k !== kind);
        this.#redoKinds = this.#redoKinds.filter(k => k !== kind);
      }
    };
    this.cameraDocument = new CameraDocument(
      onTrackChange,
      () => this.#notifyDirty(),
      recordHistory('track'),
    );
    this.maskDocument = new MaskDocument(
      () => this.#notifyDirty(),
      recordHistory('mask'),
    );
    this.playback = new Playback(() => this.cameraDocument.duration);
    this.follow = new FollowSettings(this.cameraDocument, this.replayData);
  }

  #notifyDirty() {
    const next = this.dirty;
    if (next === this.#lastNotifiedDirty) return;
    this.#lastNotifiedDirty = next;
    this.#onDirtyChange?.(next);
  }

  get dirty() {
    return this.cameraDocument.dirty || this.maskDocument.dirty;
  }

  id(name: string) {
    return `${this.prefix}-${name}`;
  }

  attachRuntime(runtime: EditorRuntime, recordings: RecordingActions) {
    this.#runtime = runtime;
    this.recordings = recordings;
  }

  detachRuntime() {
    this.#runtime = null;
    this.recordings = null;
  }

  requestViewportReset() {
    this.viewportResetEpoch++;
    this.curveResetEpoch++;
  }

  requestPreviewRefresh() {
    this.previewRefreshEpoch++;
  }

  /** Current transient status message ('' when none is shown). */
  get status() {
    return this.statusLine.message;
  }

  /** Shows a pending long-running operation in the status bar until the returned function is called. */
  beginOperation(text: string) {
    return this.statusLine.begin(text);
  }

  #status(message: string) {
    if (this.#runtime) this.#runtime.status(message);
    else this.statusLine.post(message);
  }

  commitTrack(before: CameraTrack | null | undefined, label = '路徑已修改 · 尚未儲存') {
    if (!this.cameraDocument.commit(before)) return false;
    this.#status(label);
    return true;
  }

  snapTime(ms: number) {
    const clamped = Math.max(0, ms);
    return this.snap ? Math.round(clamped / 50) * 50 : Math.round(clamped);
  }

  snapDelta(deltaMs: number) {
    return this.snap ? Math.round(deltaMs / 50) * 50 : Math.round(deltaMs);
  }

  // ---------- Properties ----------

  selectPropertyTab(name: string) {
    this.panel.tab = name;
  }

  // ---------- Playback & Navigation ----------

  #syncStoppedPlayback() {
    this.#runtime?.scheduleEntityFetch();
  }

  stopPlayback() {
    this.playback.stop();
    this.#syncStoppedPlayback();
  }

  togglePlayback() {
    this.playback.toggle(() => {
      this.#runtime?.scheduleEntityFetch();
    }, () => this.#syncStoppedPlayback());
  }

  toggleAutoKey() {
    this.playback.autoKey = !this.playback.autoKey;
    this.#status(
      this.playback.autoKey
        ? '已開啟自動插針 (Auto Keying)：移動或旋轉鏡頭將自動寫入關鍵影格'
        : '已關閉自動插針',
    );
  }

  jumpToKey(index: number) {
    this.cameraDocument.selected = clamp(index, 0, this.cameraDocument.track.keyframes.length - 1);
    this.cameraDocument.selectedSet = new Set([this.cameraDocument.selected]);
    this.playback.playhead = this.cameraDocument.track.keyframes[this.cameraDocument.selected].output_ms;
    this.stopPlayback();
    this.#runtime?.scheduleEntityFetch();
  }

  stepSelectedKey(delta: number) {
    const next = clamp(this.cameraDocument.selected + delta, 0, this.cameraDocument.track.keyframes.length - 1);
    this.cameraDocument.selected = next;
    this.cameraDocument.selectedSet = new Set([next]);
    this.playback.playhead = this.cameraDocument.track.keyframes[next].output_ms;
  }

  nudgePlayhead(deltaMs: number) {
    this.playback.seek(this.playback.playhead + deltaMs);
    this.stopPlayback();
    this.#runtime?.scheduleEntityFetch();
  }

  jumpToStart() {
    this.playback.playhead = 0;
    this.stopPlayback();
    this.#runtime?.scheduleEntityFetch();
  }

  jumpToEnd() {
    this.playback.playhead = this.cameraDocument.duration;
    this.stopPlayback();
    this.#runtime?.scheduleEntityFetch();
  }

  jumpToPrevKey() {
    const keys = this.cameraDocument.track.keyframes;
    let prev = -1;
    for (let i = keys.length - 1; i >= 0; i--) {
      if (keys[i].output_ms < this.playback.playhead - 1) {
        prev = i;
        break;
      }
    }
    this.jumpToKey(prev >= 0 ? prev : 0);
  }

  jumpToNextKey() {
    const next = this.cameraDocument.track.keyframes.findIndex(k => k.output_ms > this.playback.playhead + 1);
    this.jumpToKey(next >= 0 ? next : this.cameraDocument.track.keyframes.length - 1);
  }

  jumpToSelectedKey() {
    const key = this.cameraDocument.track.keyframes[this.cameraDocument.selected];
    if (!key) return;
    this.playback.playhead = key.output_ms;
    this.stopPlayback();
  }

  seekOutputForReplayTime(targetReplayMs: number) {
    let bestT = this.playback.playhead, bestDiff = Infinity;
    const span = this.cameraDocument.duration;
    const steps = Math.min(400, Math.max(40, Math.round(span / 25)));
    for (let s = 0; s <= steps; s++) {
      const t = Math.round((s / steps) * span);
      const rep = sampleTrack(this.cameraDocument.track, t)?.replay_ms ?? 0;
      const diff = Math.abs(rep - targetReplayMs);
      if (diff < bestDiff) { bestDiff = diff; bestT = t; }
    }
    this.playback.playhead = bestT;
    this.stopPlayback();
    this.#runtime?.scheduleEntityFetch();
  }

  // ---------- Keyframe & Document Editing ----------

  undo() {
    const kind = this.#undoKinds.at(-1);
    if (kind === 'mask') {
      this.#undoKinds = this.#undoKinds.slice(0, -1);
      if (this.maskDocument.undo()) {
        this.#redoKinds = [...this.#redoKinds, 'mask'];
        this.#status('已復原遮罩變更');
        return;
      }
    } else if (kind === 'track') {
      this.#undoKinds = this.#undoKinds.slice(0, -1);
      if (this.cameraDocument.undo()) {
        this.#redoKinds = [...this.#redoKinds, 'track'];
        this.#status('已復原');
        return;
      }
    }
    if (this.cameraDocument.undo()) {
      this.#status('已復原');
    } else if (this.maskDocument.undo()) {
      this.#status('已復原遮罩變更');
    }
  }

  redo() {
    const kind = this.#redoKinds.at(-1);
    if (kind === 'mask') {
      this.#redoKinds = this.#redoKinds.slice(0, -1);
      if (this.maskDocument.redo()) {
        this.#undoKinds = [...this.#undoKinds, 'mask'];
        this.#status('已重做遮罩變更');
        return;
      }
    } else if (kind === 'track') {
      this.#redoKinds = this.#redoKinds.slice(0, -1);
      if (this.cameraDocument.redo()) {
        this.#undoKinds = [...this.#undoKinds, 'track'];
        this.#status('已重做');
        return;
      }
    }
    if (this.cameraDocument.redo()) {
      this.#status('已重做');
    } else if (this.maskDocument.redo()) {
      this.#status('已重做遮罩變更');
    }
  }

  selectMaskBox(id: string | null, openTab = false) {
    this.maskDocument.select(id);
    if (id !== null) {
      this.selectionKind = 'mask';
      if (openTab) this.selectPropertyTab('viewMaskPane');
    } else if (this.selectionKind === 'mask') {
      this.selectionKind = 'keyframe';
    }
  }

  addMaskBoxNearCamera() {
    const sample = sampleTrack(this.cameraDocument.track, this.playback.playhead);
    const pos = sample?.pose?.position ?? [0, 64, 0];
    const cx = Math.floor(pos[0]);
    const cy = Math.floor(pos[1]) - 2;
    const cz = Math.floor(pos[2]);
    const box = this.maskDocument.addBox({
      min: [cx - 4, cy, cz - 4],
      max: [cx + 4, cy + 7, cz + 4],
    });
    this.selectionKind = 'mask';
    this.selectPropertyTab('viewMaskPane');
    this.#status(`已新增遮罩盒：${box.name}`);
    return box;
  }

  deleteSelectedMaskBox() {
    const id = this.maskDocument.selectedId;
    if (!id) return false;
    const name = this.maskDocument.selectedBox?.name ?? '遮罩盒';
    if (!this.maskDocument.deleteBox(id)) return false;
    if (!this.maskDocument.selectedId) this.selectionKind = 'keyframe';
    this.#status(`已刪除遮罩盒：${name}`);
    return true;
  }

  deleteActiveSelection() {
    if (this.selectionKind === 'mask' && this.maskDocument.selectedId) {
      this.deleteSelectedMaskBox();
      return;
    }
    this.deleteSelectedKeys();
  }

  openRenderDialog() {
    if (!this.replayData.backendOnline || !this.replayData.summary) {
      this.#status('請先開啟錄影檔後再輸出影片');
      return;
    }
    this.exportState.openDialog(
      this.replayData.summary.path,
      this.cameraDocument.track,
      this.cameraDocument.duration,
      this.archive.trimStart,
      this.archive.trimEnd,
    );
  }

  async startExport() {
    if (!this.#runtime) return;
    const savedTrackId = this.cameraDocument.stateId;
    const savedMaskId = this.maskDocument.stateId;
    await this.exportState.start({
      backend: this.#runtime.backend,
      signal: this.#runtime.signal,
      track: this.cameraDocument.track,
      markers: this.replayData.markers,
      maskSchedule: this.maskDocument.schedule,
      trackDurationMs: this.cameraDocument.duration,
      trimStartSec: this.archive.trimStart,
      trimEndSec: this.archive.trimEnd,
      previewQuickModePending: this.preview.quickModePending,
      shaderPack: this.viewport.requestedShaderPack
        ? { name: this.viewport.requestedShaderPack, enabled: this.viewport.shaders }
        : undefined,
      onSaved: () => {
        this.cameraDocument.markSaved(savedTrackId);
        this.maskDocument.markSaved(savedMaskId);
      },
      onStatus: msg => this.#status(msg),
      onQuickIndexing: () => {
        this.preview.pollNow();
      },
      onFinished: () => {
        this.requestPreviewRefresh();
      },
    });
  }

  async cancelExport() {
    if (!this.#runtime) return;
    await this.exportState.cancel(this.#runtime.backend, this.#runtime.signal, msg => this.#status(msg));
  }

  insertKeyAtPlayhead() {
    if (this.cameraDocument.insertAt(this.snapTime(this.playback.playhead))) {
      this.#status('已於播放頭插入關鍵影格');
    }
  }

  duplicateSelectedKey() {
    const committed = this.cameraDocument.duplicateSelected(500);
    const key = this.cameraDocument.track.keyframes[this.cameraDocument.selected];
    if (key) this.playback.playhead = key.output_ms;
    if (committed) {
      this.#status('已複製關鍵影格');
    }
  }

  deleteSelectedKeys() {
    if (this.cameraDocument.track.keyframes.length <= 1) return;
    if (this.cameraDocument.deleteSelected()) {
      this.#status('已刪除選取關鍵影格');
    }
  }

  applyTangentMode(mode: string) {
    if (this.cameraDocument.setTangentModeForSelection(mode)) {
      this.#status(`已切換關鍵影格手把類型為 ${mode.toUpperCase()}`);
    }
  }

  setAllTangents(mode: 'smooth' | 'linear') {
    const label = mode === 'smooth'
      ? '已將全軌關鍵影格設為 Auto Clamped 平滑切線'
      : '已將全軌關鍵影格設為直線 Vector 插值';
    if (this.cameraDocument.setAllTangentMode(mode)) {
      this.#status(label);
    }
  }

  editField(field: string, rawValue: string | number) {
    const n = Number(rawValue);
    if (!Number.isFinite(n)) return;
    try {
      if (this.cameraDocument.editField(field, n)) {
        this.#status('路徑已修改 · 尚未儲存');
      }
    } catch (error) {
      this.#status((error as Error).message);
    }
  }

  editCameraPose(
    position: Vec3,
    yaw: number,
    pitch: number,
    roll: number | null = null,
    beforeSnapshot: CameraTrack | null = null,
    forceInsertAtPlayhead = false,
    commitMsg: string | null = null,
  ) {
    let idx = this.cameraDocument.selected;
    if (forceInsertAtPlayhead || this.playback.autoKey) {
      const targetMs = this.snapTime(this.playback.playhead);
      const existing = this.cameraDocument.track.keyframes.findIndex(k => Math.abs(k.output_ms - targetMs) <= 25);
      idx = existing >= 0 ? existing : insertKey(this.cameraDocument.track, targetMs);
      this.cameraDocument.selected = idx;
      this.cameraDocument.selectedSet = new Set([idx]);
    } else {
      this.playback.playhead = this.cameraDocument.track.keyframes[idx].output_ms;
    }
    const curRoll = roll ?? toYawPitchRoll(this.cameraDocument.track.keyframes[idx].pose.rotation)[2];
    for (let ax = 0; ax < 3; ax++) movePositionKey(this.cameraDocument.track, idx, ax, position[ax]);
    this.cameraDocument.track.keyframes[idx].pose.rotation = fromYawPitchRoll(yaw, pitch, curRoll);
    if (commitMsg && beforeSnapshot) this.commitTrack(beforeSnapshot, commitMsg);
    else this.cameraDocument.markTrackMutated();
  }

  insertKeyframeFromViewport(cam: { position: Vec3; rotation: Quaternion }, isCamView: boolean) {
    const before = clone(this.cameraDocument.track);
    const idx = insertKey(this.cameraDocument.track, this.snapTime(this.playback.playhead));
    if (!isCamView) {
      const [yaw, pitch] = toYawPitchRoll(cam.rotation);
      this.cameraDocument.track.keyframes[idx].pose.position = [...cam.position];
      this.cameraDocument.track.keyframes[idx].pose.rotation = fromYawPitchRoll(yaw, pitch, 0);
    }
    this.cameraDocument.selected = idx;
    this.cameraDocument.selectedSet = new Set([idx]);
    this.commitTrack(before, isCamView ? '已於目前播放頭插入攝影機關鍵影格 (I)' : '已將目前 3D 視埠位置插入為關鍵影格 (I)');
  }

  clickEntity(ent: { id: number; uuid?: string; name?: string; is_player?: boolean; position: Vec3; yaw?: number; pitch?: number }, moveThere: boolean) {
    const followKey = ent.is_player ? (ent.uuid || `#${ent.id}`) : null;
    this.follow.selectTargetIfAvailable(followKey);
    const pos: Vec3 = [ent.position[0], ent.position[1] + 1.62, ent.position[2]];
    const before = clone(this.cameraDocument.track);
    const idx = this.cameraDocument.ensureEditableKey(this.playback.playhead, this.playback.autoKey, ms => this.snapTime(ms));
    if (moveThere) {
      this.cameraDocument.track.keyframes[idx].pose.position = pos;
      this.cameraDocument.track.keyframes[idx].pose.rotation = fromMinecraftAngles(ent.yaw ?? 0, ent.pitch ?? 0, 0);
      this.commitTrack(before, `已將關鍵影格移至 ${ent.name || '實體'} 視角`);
    } else {
      this.cameraDocument.aimKeyAt(idx, pos);
      this.commitTrack(before, `已讓關鍵影格對準 ${ent.name || '實體'}`);
    }
  }

  aimNearestPlayer() {
    const selectedKey = this.cameraDocument.track.keyframes[this.cameraDocument.selected];
    if (!selectedKey) return;
    const sample = sampleTrack(this.cameraDocument.track, selectedKey.output_ms);
    const ents = this.replayData.interpolateEntitiesAt(sample?.replay_ms ?? 0);
    const players = ents.filter(e => e.is_player);
    const pool = players.length ? players : ents;
    if (!pool.length) { this.#status('目前時間點找不到可對準的玩家或實體'); return; }
    const camPos = selectedKey.pose.position;
    pool.sort(
      (a, b) =>
        Math.hypot(a.position[0] - camPos[0], a.position[1] - camPos[1], a.position[2] - camPos[2]) -
        Math.hypot(b.position[0] - camPos[0], b.position[1] - camPos[1], b.position[2] - camPos[2]),
    );
    const target = pool[0];
    const before = clone(this.cameraDocument.track);
    this.cameraDocument.aimKeyAt(this.cameraDocument.selected, [
      target.position[0],
      target.position[1] + 1.62,
      target.position[2],
    ]);
    this.commitTrack(before, `已讓 3D 鏡頭看向 ${target.name || `實體 #${target.id}`}`);
  }

  aimAtPlayer(uuid: string) {
    const sample = sampleTrack(this.cameraDocument.track, this.playback.playhead);
    const ent = this.replayData.interpolateEntitiesAt(sample?.replay_ms ?? 0).find(e => e.uuid === uuid);
    if (!ent) { this.#status('該玩家在目前錄影時間點尚未出現'); return; }
    const before = clone(this.cameraDocument.track);
    this.cameraDocument.aimKeyAt(this.cameraDocument.selected, [
      ent.position[0],
      ent.position[1] + 1.62,
      ent.position[2],
    ]);
    this.commitTrack(before, `已對準玩家 ${ent.name || uuid}`);
  }

  // ---------- Markers & Replay Context ----------

  handleMarkerInteraction(idx: number, createKey: boolean) {
    const m = this.replayData.markers[idx];
    if (!m) return;
    if (createKey) {
      const before = clone(this.cameraDocument.track);
      const kIdx = insertKey(this.cameraDocument.track, this.snapTime(this.playback.playhead));
      this.cameraDocument.track.keyframes[kIdx].replay_ms = m.time_ms;
      if (m.position) this.cameraDocument.track.keyframes[kIdx].pose.position = [...m.position];
      if (m.yaw != null || m.pitch != null) {
        this.cameraDocument.track.keyframes[kIdx].pose.rotation = fromMinecraftAngles(
          m.yaw ?? 180,
          m.pitch ?? 0,
          m.roll ?? 0,
        );
      }
      this.cameraDocument.selected = kIdx;
      this.cameraDocument.selectedSet = new Set([kIdx]);
      this.commitTrack(before, `已從標記「${m.name || m.time_ms + 'ms'}」建立關鍵影格`);
    } else {
      this.seekOutputForReplayTime(m.time_ms);
      this.#status(`已跳至標記：${m.name || ''} (${clock(m.time_ms)})`);
    }
  }

  addMarkerFromCamera() {
    const sample = sampleTrack(this.cameraDocument.track, this.playback.playhead);
    if (!sample) return;
    const [yaw, pitch, roll] = toMinecraftAngles(sample.pose.rotation);
    this.replayData.addMarker({
      time_ms: Math.max(0, Math.round(sample.replay_ms)),
      name: `Marker ${this.replayData.markers.length + 1}`,
      position: sample.pose.position.map((v: number) => Number(v.toFixed(2))) as [number, number, number],
      yaw: Number(yaw.toFixed(2)),
      pitch: Number(pitch.toFixed(2)),
      roll: Number(roll.toFixed(2)),
    });
    this.#status('已從目前 3D 鏡頭位置新增標記點');
  }

  seekMarker(index: number) {
    const marker = this.replayData.markers[index];
    if (!marker) return;
    this.seekOutputForReplayTime(marker.time_ms);
  }

  keyFromMarker(index: number) {
    this.handleMarkerInteraction(index, true);
  }

  deleteMarker(index: number) {
    this.replayData.removeMarker(index);
  }

  markersToTrack() {
    try {
      const converted = markersToTrackLocal(
        this.replayData.markers,
        this.cameraDocument.track.keyframes[this.cameraDocument.selected]?.pose.fov_deg ?? 70,
      );
      this.#runtime?.setTrack(converted, '標記點轉換');
    } catch (error) {
      this.#status(`轉換失敗：${(error as Error).message}`);
    }
  }

  // ---------- Follow ----------

  generateFollowFromAuto() {
    if (!this.#runtime) return;
    void this.follow.generateFromAuto(this.#runtime.backend, this.#runtime.signal, msg => this.#status(msg));
  }

  bakeFollow() {
    if (!this.#runtime) return;
    void this.follow.bake(this.#runtime.backend, this.#runtime.signal, {
      stopPlayback: () => this.stopPlayback(),
      onStatus: msg => this.#status(msg),
      onCommit: (before, label) => { this.commitTrack(before, label); },
      onRollback: () => {},
    });
  }

  // ---------- Curve & Timeline View ----------

  toggleChannel(channel: string) {
    this.curveView.toggleVisibility(channel);
  }

  selectChannel(channel: string, add: boolean) {
    this.curveView.select(channel, add);
    this.curveResetEpoch++;
  }

  setNormalizeCurves(enabled: boolean) {
    this.curveView.normalize = enabled;
    this.curveResetEpoch++;
  }

  applyChannelPreset(preset: string) {
    this.curveView.applyPreset(preset);
    this.curveResetEpoch++;
  }

  frameTimeline() {
    this.#runtime?.editors2d.frameAll(false);
  }

  frameCurves() {
    this.#runtime?.editors2d.frameAll(true);
  }

  // ---------- 3D Viewport Controls ----------

  setViewportCameraView() {
    this.#runtime?.viewport.setCameraView();
  }

  setViewportLockCamera(locked: boolean) {
    this.#runtime?.viewport.setLockCameraToView(locked);
  }

  alignCameraToViewport() {
    this.#runtime?.viewport.alignActiveCameraToView();
  }

  setViewportTransformMode(mode: 'move' | 'rotate' | 'maskBox') {
    if (mode === 'rotate') this.viewport.setShowGizmo(true);
    if (mode === 'maskBox') this.viewport.setShowMasks(true);
    this.#runtime?.viewport.setTransformMode(mode);
  }

  startViewportFly() {
    this.#runtime?.viewport.startFlyModal();
  }

  toggleViewportOrtho() {
    this.#runtime?.viewport.toggleOrtho();
  }

  snapViewportAxis(axis: string) {
    this.#runtime?.viewport.snapAxisView(axis);
  }

  setViewportShading(mode: string) {
    this.#runtime?.viewport.setShadingMode(mode);
  }

  setShowTerrain(show: boolean) {
    this.viewport.setShowTerrain(show);
  }

  setShowEntities(show: boolean) {
    this.viewport.setShowEntities(show);
  }

  setShowGizmo(show: boolean) {
    this.viewport.setShowGizmo(show);
  }

  setShowMasks(show: boolean) {
    this.viewport.setShowMasks(show);
  }

  get canPickSavePath() {
    return Boolean(this.#runtime?.backend.pickSavePath);
  }

  get canPickDirectory() {
    return Boolean(this.#runtime?.backend.pickDirectory);
  }

  get canRevealPath() {
    return Boolean(this.#runtime?.backend.revealPath);
  }

  get canInstallShaderSupport() {
    return Boolean(this.#runtime?.backend.installShaderSupport);
  }

  get canImportShaderPacks() {
    return Boolean(this.#runtime?.backend.importShaderPacks);
  }

  blockIconUrl(id: string): string | null {
    const fn = this.#runtime?.backend.blockIconUrl;
    if (!fn) return null;
    return fn(id, this.replayData.summary?.mc_version ?? null);
  }

  async pickExportPath() {
    if (!this.#runtime) return;
    await this.exportState.pickPath(this.#runtime.backend);
  }

  async pickExportDirectory() {
    if (!this.#runtime) return;
    await this.exportState.pickDirectory(this.#runtime.backend);
  }

  async revealPath(path: string) {
    const trimmed = path.trim();
    if (!trimmed || !this.#runtime?.backend.revealPath) return;
    try {
      await this.#runtime.backend.revealPath(trimmed);
    } catch (error) {
      if (this.#runtime?.signal.aborted) return;
      this.#status(`開啟資料夾失敗：${(error as Error).message}`);
    }
  }

  async installShaderSupport() {
    const runtime = this.#runtime;
    if (!runtime?.backend.installShaderSupport || this.viewport.shaderActionBusy) return;
    this.viewport.shaderActionBusy = 'install';
    const endOperation = this.beginOperation('正在安裝 Iris 光影支援…');
    try {
      await runtime.backend.installShaderSupport();
      if (runtime.signal.aborted) return;
      this.#status('已安裝 Iris 光影支援，正在重新檢查預覽客戶端…');
      this.preview.pollNow();
      this.requestPreviewRefresh();
    } catch (error) {
      if (runtime.signal.aborted) return;
      this.#status(`安裝 Iris 失敗：${(error as Error).message}`);
    } finally {
      endOperation();
      this.viewport.shaderActionBusy = null;
    }
  }

  async importShaderPacks() {
    const runtime = this.#runtime;
    if (!runtime?.backend.importShaderPacks || this.viewport.shaderActionBusy) return;
    this.viewport.shaderActionBusy = 'import';
    const endOperation = this.beginOperation('正在匯入光影包…');
    try {
      const imported = await runtime.backend.importShaderPacks();
      if (runtime.signal.aborted) return;
      const list = Array.isArray(imported) ? imported.filter(Boolean) : [];
      const count = Array.isArray(imported) ? list.length : Number(imported) || 0;
      if (count > 0) {
        this.#status(list.length > 0 ? `已匯入 ${count} 個光影包：${list.join('、')}` : `已匯入 ${count} 個光影包`);
        this.preview.pollNow();
        this.requestPreviewRefresh();
      } else {
        this.#status('未匯入新的光影包');
      }
    } catch (error) {
      if (runtime.signal.aborted) return;
      this.#status(`匯入光影包失敗：${(error as Error).message}`);
    } finally {
      endOperation();
      this.viewport.shaderActionBusy = null;
    }
  }

  frameViewportPath() {
    this.#runtime?.viewport.frameAll();
  }

  reloadTerrain() {
    this.#runtime?.reloadTerrain();
  }

  setViewDistance(value: number, commitRender: boolean) {
    this.viewport.setDistance(value);
    if (commitRender) this.requestPreviewRefresh();
  }

  setViewFog(enabled: boolean) {
    this.viewport.setFog(enabled);
  }

  setViewShaders(enabled: boolean) {
    this.viewport.setShaders(enabled);
    this.#status(this.viewport.shaders ? '正在載入光影，第一張畫面需要幾秒…' : '已關閉光影');
  }
}

export function provideEditor(
  prefix: string,
  onTrackChange?: (track: CameraTrack) => void,
  onDirtyChange?: (dirty: boolean) => void,
) {
  return setContext(key, new EditorView(prefix, onTrackChange, onDirtyChange));
}

export function getEditor() {
  return getContext<EditorView>(key);
}
