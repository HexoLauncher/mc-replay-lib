import {
  clamp,
  clone,
  duplicateKey,
  fromYawPitchRoll,
  insertKey,
  moveOutputKey,
  movePositionKey,
  setChannelValue,
  setKeyTangentMode,
  toYawPitchRoll,
  validateTrack,
} from '../core/model.js';
import type { CameraTrack, Quaternion, Vec3 } from '../types.js';

const fallback: CameraTrack = {
  keyframes: [
    { output_ms: 0, replay_ms: 0, pose: { position: [0, 80, 0], rotation: [0, 0, 0, 1], fov_deg: 70 } },
    { output_ms: 10000, replay_ms: 10000, pose: { position: [12, 84, -14], rotation: [0, 0, 0, 1], fov_deg: 70 } },
  ],
};

interface HistoryEntry {
  track: CameraTrack;
  stateId: number;
}

export class CameraDocument {
  track = $state.raw<CameraTrack>(clone(fallback));
  #revision = $state(0);
  #currentStateId = $state(0);
  #savedStateId = $state(0);
  #nextStateId = 1;
  #lastNotifiedDirty = false;
  selected = $state(0);
  selectedSet = $state.raw(new Set([0]));
  #past = $state.raw<HistoryEntry[]>([]);
  #future = $state.raw<HistoryEntry[]>([]);

  get revision() {
    return this.#revision;
  }

  readonly duration = $derived.by(() => {
    this.revision;
    return Math.max(1000, this.track.keyframes.at(-1)?.output_ms ?? 1000);
  });
  readonly canUndo = $derived(this.#past.length > 0);
  readonly canRedo = $derived(this.#future.length > 0);
  readonly dirty = $derived(this.#currentStateId !== this.#savedStateId);

  constructor(
    private readonly onTrackChange?: (track: CameraTrack) => void,
    private readonly onDirtyChange?: (dirty: boolean) => void,
    private readonly onHistoryChange?: (event: 'push' | 'clear') => void,
  ) {}

  #notifyTrackChange() {
    if (!this.onTrackChange) return;
    this.onTrackChange(clone(this.track));
  }

  #notifyDirty() {
    const next = this.#currentStateId !== this.#savedStateId;
    if (next === this.#lastNotifiedDirty) return;
    this.#lastNotifiedDirty = next;
    this.onDirtyChange?.(next);
  }

  /** Identifies the current track state; pass it to `markSaved` once a save of that state completes. */
  get stateId() {
    return this.#currentStateId;
  }

  markSaved(stateId = this.#currentStateId) {
    this.#savedStateId = stateId;
    this.#notifyDirty();
  }

  markTrackMutated() {
    this.#revision++;
  }

  selectKey(index: number, additive = false, preserveMulti = false) {
    if (additive) {
      const next = new Set(this.selectedSet);
      if (next.has(index) && next.size > 1) next.delete(index);
      else next.add(index);
      this.selectedSet = next;
    } else if (!preserveMulti) {
      this.selectedSet = new Set([index]);
    }
    this.selected = index;
  }

  normalizeSelection() {
    const maxIdx = Math.max(0, this.track.keyframes.length - 1);
    this.selected = clamp(this.selected, 0, maxIdx);
    const next = new Set<number>();
    for (const idx of this.selectedSet) {
      if (idx >= 0 && idx <= maxIdx) next.add(idx);
    }
    next.add(this.selected);
    this.selectedSet = next;
  }

  setTrack(next: CameraTrack) {
    validateTrack(next);
    this.track = clone(next);
    this.selected = 0;
    this.selectedSet = new Set([0]);
    this.#past = [];
    this.#future = [];
    this.#currentStateId = ++this.#nextStateId;
    this.#savedStateId = this.#currentStateId;
    this.onHistoryChange?.('clear');
    this.#notifyTrackChange();
    this.#notifyDirty();
  }

  restoreTrack(snapshot: CameraTrack) {
    this.track = clone(snapshot);
    this.normalizeSelection();
  }

  commit(before: CameraTrack | null | undefined) {
    if (!before || JSON.stringify(before) === JSON.stringify(this.track)) return false;
    this.#past = [...this.#past.slice(-99), { track: before, stateId: this.#currentStateId }];
    this.#future = [];
    this.#currentStateId = ++this.#nextStateId;
    this.markTrackMutated();
    this.normalizeSelection();
    this.onHistoryChange?.('push');
    this.#notifyTrackChange();
    this.#notifyDirty();
    return true;
  }

  undo() {
    const entry = this.#past.at(-1);
    if (!entry) return false;
    this.#future = [...this.#future, { track: clone(this.track), stateId: this.#currentStateId }];
    this.#past = this.#past.slice(0, -1);
    this.track = entry.track;
    this.#currentStateId = entry.stateId;
    this.normalizeSelection();
    this.#notifyTrackChange();
    this.#notifyDirty();
    return true;
  }

  redo() {
    const entry = this.#future.at(-1);
    if (!entry) return false;
    this.#past = [...this.#past, { track: clone(this.track), stateId: this.#currentStateId }];
    this.#future = this.#future.slice(0, -1);
    this.track = entry.track;
    this.#currentStateId = entry.stateId;
    this.normalizeSelection();
    this.#notifyTrackChange();
    this.#notifyDirty();
    return true;
  }

  ensureEditableKey(playheadMs: number, autoKey: boolean, snapTime: (ms: number) => number) {
    if (!autoKey) return this.selected;
    const targetMs = snapTime(playheadMs);
    const existing = this.track.keyframes.findIndex(k => Math.abs(k.output_ms - targetMs) <= 25);
    if (existing >= 0) {
      this.selected = existing;
      this.selectedSet = new Set([existing]);
      return existing;
    }
    const idx = insertKey(this.track, targetMs);
    this.selected = idx;
    this.selectedSet = new Set([idx]);
    return idx;
  }

  moveSelected3D(nextPos: Vec3, delta: Vec3, playheadMs: number, autoKey: boolean, snapTime: (ms: number) => number) {
    if (this.selectedSet.size > 1) {
      for (const idx of this.selectedSet) {
        const p = this.track.keyframes[idx].pose.position;
        for (let ax = 0; ax < 3; ax++) movePositionKey(this.track, idx, ax, p[ax] + delta[ax]);
      }
    } else {
      const idx = this.ensureEditableKey(playheadMs, autoKey, snapTime);
      for (let ax = 0; ax < 3; ax++) movePositionKey(this.track, idx, ax, nextPos[ax]);
    }
    this.markTrackMutated();
  }

  moveHandle3D(index: number, side: 'in' | 'out', nextPos: Vec3) {
    const key = this.track.keyframes[index] as (CameraTrack['keyframes'][number] & { _tangentMode?: string }) | undefined;
    if (!key) return;
    key[`position_${side}`] = [...nextPos];
    key._tangentMode = (key._tangentMode === 'smooth' || key._tangentMode === 'aligned') ? 'aligned' : 'free';
    if (key._tangentMode === 'aligned') {
      const opp = side === 'out' ? 'in' : 'out';
      const oppNeighbor = this.track.keyframes[index + (opp === 'out' ? 1 : -1)];
      if (oppNeighbor) {
        const dir = key.pose.position.map((v, ax) => v - nextPos[ax]);
        key[`position_${opp}`] = key.pose.position.map((v, ax) => v + dir[ax]) as Vec3;
      }
    }
    this.markTrackMutated();
  }

  rotateSelected(rotation: Quaternion, playheadMs: number, autoKey: boolean, snapTime: (ms: number) => number) {
    const idx = this.ensureEditableKey(playheadMs, autoKey, snapTime);
    this.track.keyframes[idx].pose.rotation = rotation;
    this.markTrackMutated();
  }

  aimKeyAt(index: number, targetPos: Vec3) {
    const key = this.track.keyframes[index];
    if (!key) return false;
    const dx = targetPos[0] - key.pose.position[0];
    const dy = targetPos[1] - key.pose.position[1];
    const dz = targetPos[2] - key.pose.position[2];
    const horiz = Math.hypot(dx, dz);
    if (horiz < 1e-5 && Math.abs(dy) < 1e-5) return false;
    const yaw = Math.atan2(-dx, -dz) * 180 / Math.PI;
    const pitch = clamp(Math.atan2(-dy, horiz) * 180 / Math.PI, -89.5, 89.5);
    const [, , roll] = toYawPitchRoll(key.pose.rotation);
    key.pose.rotation = fromYawPitchRoll(yaw, pitch, roll);
    return true;
  }

  insertAt(outputMs: number) {
    const before = clone(this.track);
    this.selected = insertKey(this.track, outputMs);
    this.selectedSet = new Set([this.selected]);
    return this.commit(before);
  }

  duplicateSelected(offsetMs = 500) {
    const before = clone(this.track);
    this.selected = duplicateKey(this.track, this.selected, offsetMs);
    this.selectedSet = new Set([this.selected]);
    return this.commit(before);
  }

  deleteSelected() {
    if (this.track.keyframes.length <= 1) return false;
    const before = clone(this.track);
    const toDelete = [...this.selectedSet].sort((a, b) => b - a);
    for (const idx of toDelete) {
      if (this.track.keyframes.length <= 1) break;
      this.track.keyframes.splice(idx, 1);
    }
    this.selected = Math.min(this.selected, this.track.keyframes.length - 1);
    this.selectedSet = new Set([this.selected]);
    return this.commit(before);
  }

  setTangentModeForSelection(mode: string) {
    const before = clone(this.track);
    for (const idx of this.selectedSet) setKeyTangentMode(this.track, idx, mode);
    return this.commit(before);
  }

  setAllTangentMode(mode: string) {
    const before = clone(this.track);
    for (let i = 0; i < this.track.keyframes.length; i++) setKeyTangentMode(this.track, i, mode);
    return this.commit(before);
  }

  editField(field: string, value: number) {
    if (!Number.isFinite(value)) return false;
    const before = clone(this.track);
    if (field === 'output') moveOutputKey(this.track, this.selected, Math.max(0, value * 1000));
    else if (field === 'replay') setChannelValue(this.track, this.selected, 'replay', value * 1000);
    else if (['x', 'y', 'z', 'fov', 'yaw', 'pitch', 'roll'].includes(field)) {
      setChannelValue(this.track, this.selected, field, value);
    }
    try {
      validateTrack(this.track);
      return this.commit(before);
    } catch (error) {
      this.restoreTrack(before);
      throw error;
    }
  }
}
