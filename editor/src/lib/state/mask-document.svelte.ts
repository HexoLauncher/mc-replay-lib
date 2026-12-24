import {
  activeBoxes,
  cloneMaskSchedule,
  emptyMaskSchedule,
  hasActiveMask,
  normalizeBlockId,
  normalizeBlockList,
  normalizeMaskBox,
  normalizeMaskSchedule,
} from '../core/mask.js';
import type { MaskBox, MaskMode, MaskSchedule, NormalizedMaskSchedule, Vec3 } from '../types.js';

interface MaskHistoryEntry {
  schedule: NormalizedMaskSchedule;
  selectedId: string | null;
  stateId: number;
}

export class MaskDocument {
  schedule = $state.raw<NormalizedMaskSchedule>(emptyMaskSchedule());
  selectedId = $state<string | null>(null);
  #revision = $state(0);
  #currentStateId = $state(0);
  #savedStateId = $state(0);
  #nextStateId = 1;
  #nextBoxSeq = 1;
  #lastNotifiedDirty = false;
  #past = $state.raw<MaskHistoryEntry[]>([]);
  #future = $state.raw<MaskHistoryEntry[]>([]);

  /** Live push feedback from `/api/preview/mask`. */
  bridgeError = $state<string | null>(null);
  bridgeUnsupported = $state(false);
  bridgeHidden = $state<number | null>(null);

  get revision() {
    return this.#revision;
  }

  get stateId() {
    return this.#currentStateId;
  }

  readonly canUndo = $derived(this.#past.length > 0);
  readonly canRedo = $derived(this.#future.length > 0);
  readonly dirty = $derived(this.#currentStateId !== this.#savedStateId);

  readonly selectedBox = $derived.by<MaskBox | null>(() => {
    this.#revision;
    if (!this.selectedId) return null;
    return this.schedule.boxes.find(b => b.id === this.selectedId) ?? null;
  });

  readonly enabledCount = $derived.by(() => {
    this.#revision;
    return this.schedule.boxes.filter(b => b.enabled).length;
  });

  readonly isActive = $derived.by(() => {
    this.#revision;
    return hasActiveMask(this.schedule);
  });

  constructor(
    private readonly onDirtyChange?: (dirty: boolean) => void,
    private readonly onHistoryChange?: (event: 'push' | 'clear') => void,
  ) {}

  #notifyDirty() {
    const next = this.#currentStateId !== this.#savedStateId;
    if (next === this.#lastNotifiedDirty) return;
    this.#lastNotifiedDirty = next;
    this.onDirtyChange?.(next);
  }

  #normalizeSelection() {
    if (this.selectedId && this.schedule.boxes.some(b => b.id === this.selectedId)) return;
    this.selectedId = this.schedule.boxes[0]?.id ?? null;
  }

  #allocateId(): string {
    const existing = new Set(this.schedule.boxes.map(b => b.id));
    while (existing.has(`mask-${this.#nextBoxSeq}`)) this.#nextBoxSeq++;
    return `mask-${this.#nextBoxSeq++}`;
  }

  markSaved(stateId = this.#currentStateId) {
    this.#savedStateId = stateId;
    this.#notifyDirty();
  }

  markMutated() {
    this.#revision++;
  }

  setBridgeFeedback(info: { error?: string | null; unsupported?: boolean; hidden?: number | null }) {
    this.bridgeError = info.error ?? null;
    this.bridgeUnsupported = Boolean(info.unsupported);
    if (info.hidden !== undefined) this.bridgeHidden = info.hidden;
  }

  activeAt(replayMs: number): MaskBox[] {
    this.#revision;
    return activeBoxes(this.schedule, replayMs);
  }

  snapshot(): NormalizedMaskSchedule {
    return cloneMaskSchedule(this.schedule);
  }

  restore(snapshot: MaskSchedule) {
    this.schedule = cloneMaskSchedule(snapshot);
    this.#normalizeSelection();
    this.markMutated();
  }

  load(next: Partial<MaskSchedule> | null | undefined) {
    this.schedule = normalizeMaskSchedule(next);
    this.#nextBoxSeq = Math.max(this.#nextBoxSeq, this.schedule.boxes.length + 1);
    this.selectedId = this.schedule.boxes[0]?.id ?? null;
    this.#past = [];
    this.#future = [];
    this.#currentStateId = ++this.#nextStateId;
    this.#savedStateId = this.#currentStateId;
    this.bridgeError = null;
    this.bridgeUnsupported = false;
    this.bridgeHidden = null;
    this.markMutated();
    this.onHistoryChange?.('clear');
    this.#notifyDirty();
  }

  commit(before: MaskSchedule | null | undefined): boolean {
    if (!before) return false;
    const normalized = normalizeMaskSchedule(this.schedule);
    if (JSON.stringify(before) === JSON.stringify(normalized)) return false;
    this.schedule = normalized;
    this.#past = [
      ...this.#past.slice(-99),
      { schedule: cloneMaskSchedule(before), selectedId: this.selectedId, stateId: this.#currentStateId },
    ];
    this.#future = [];
    this.#currentStateId = ++this.#nextStateId;
    this.#normalizeSelection();
    this.markMutated();
    this.onHistoryChange?.('push');
    this.#notifyDirty();
    return true;
  }

  undo(): boolean {
    const entry = this.#past.at(-1);
    if (!entry) return false;
    this.#future = [
      ...this.#future,
      { schedule: cloneMaskSchedule(this.schedule), selectedId: this.selectedId, stateId: this.#currentStateId },
    ];
    this.#past = this.#past.slice(0, -1);
    this.schedule = entry.schedule;
    this.selectedId = entry.selectedId;
    this.#currentStateId = entry.stateId;
    this.#normalizeSelection();
    this.markMutated();
    this.#notifyDirty();
    return true;
  }

  redo(): boolean {
    const entry = this.#future.at(-1);
    if (!entry) return false;
    this.#past = [
      ...this.#past,
      { schedule: cloneMaskSchedule(this.schedule), selectedId: this.selectedId, stateId: this.#currentStateId },
    ];
    this.#future = this.#future.slice(0, -1);
    this.schedule = entry.schedule;
    this.selectedId = entry.selectedId;
    this.#currentStateId = entry.stateId;
    this.#normalizeSelection();
    this.markMutated();
    this.#notifyDirty();
    return true;
  }

  select(id: string | null) {
    if (id === null) {
      this.selectedId = null;
      return;
    }
    if (this.schedule.boxes.some(b => b.id === id)) {
      this.selectedId = id;
    }
  }

  setMode(mode: MaskMode): boolean {
    if (this.schedule.mode === mode) return false;
    const before = this.snapshot();
    this.schedule = { ...this.schedule, mode };
    return this.commit(before);
  }

  setBlockMode(mode: MaskMode): boolean {
    if (this.schedule.block_mode === mode) return false;
    const before = this.snapshot();
    this.schedule = { ...this.schedule, block_mode: mode };
    return this.commit(before);
  }

  addBlock(rawId: string): boolean {
    const id = normalizeBlockId(rawId);
    if (!id || this.schedule.blocks.includes(id)) return false;
    const before = this.snapshot();
    const nextBlockMode: MaskMode = this.schedule.block_mode === 'off' ? 'blacklist' : this.schedule.block_mode;
    this.schedule = {
      ...this.schedule,
      block_mode: nextBlockMode,
      blocks: [...this.schedule.blocks, id],
    };
    return this.commit(before);
  }

  removeBlock(rawId: string): boolean {
    const id = normalizeBlockId(rawId) ?? rawId;
    if (!this.schedule.blocks.includes(id)) return false;
    const before = this.snapshot();
    this.schedule = {
      ...this.schedule,
      blocks: this.schedule.blocks.filter(b => b !== id),
    };
    return this.commit(before);
  }

  setBlocks(nextIds: readonly string[]): boolean {
    const normalized = normalizeBlockList(nextIds);
    const before = this.snapshot();
    const addingFirst = this.schedule.block_mode === 'off' && this.schedule.blocks.length === 0 && normalized.length > 0;
    const nextBlockMode: MaskMode = addingFirst ? 'blacklist' : this.schedule.block_mode;
    this.schedule = {
      ...this.schedule,
      block_mode: nextBlockMode,
      blocks: normalized,
    };
    return this.commit(before);
  }

  clearBlocks(): boolean {
    if (this.schedule.blocks.length === 0) return false;
    const before = this.snapshot();
    this.schedule = { ...this.schedule, blocks: [] };
    return this.commit(before);
  }

  addBox(init: { min: Vec3; max: Vec3; name?: string; from_ms?: number | null; to_ms?: number | null }): MaskBox {
    const before = this.snapshot();
    const id = this.#allocateId();
    const index = this.schedule.boxes.length;
    const box = normalizeMaskBox({
      id,
      name: init.name ?? `遮罩盒 ${index + 1}`,
      min: init.min,
      max: init.max,
      from_ms: init.from_ms ?? null,
      to_ms: init.to_ms ?? null,
      enabled: true,
    }, index);
    // Auto-switch from 'off' to 'blacklist' when adding the first mask box so the user sees an effect.
    const nextMode: MaskMode = this.schedule.mode === 'off' ? 'blacklist' : this.schedule.mode;
    this.schedule = {
      ...this.schedule,
      mode: nextMode,
      boxes: [...this.schedule.boxes, box],
    };
    this.selectedId = box.id;
    this.commit(before);
    return box;
  }

  /** Mutates a box in place during an interactive drag without creating an undo entry yet. */
  mutateBoxLive(id: string, patch: Partial<Omit<MaskBox, 'id'>>): boolean {
    const idx = this.schedule.boxes.findIndex(b => b.id === id);
    if (idx < 0) return false;
    const nextBoxes = this.schedule.boxes.slice();
    nextBoxes[idx] = normalizeMaskBox({ ...nextBoxes[idx], ...patch, id }, idx);
    this.schedule = { ...this.schedule, boxes: nextBoxes };
    this.markMutated();
    return true;
  }

  updateBox(id: string, patch: Partial<Omit<MaskBox, 'id'>>): boolean {
    const idx = this.schedule.boxes.findIndex(b => b.id === id);
    if (idx < 0) return false;
    const before = this.snapshot();
    const nextBoxes = this.schedule.boxes.slice();
    nextBoxes[idx] = normalizeMaskBox({ ...nextBoxes[idx], ...patch, id }, idx);
    this.schedule = { ...this.schedule, boxes: nextBoxes };
    return this.commit(before);
  }

  deleteBox(id: string): boolean {
    const idx = this.schedule.boxes.findIndex(b => b.id === id);
    if (idx < 0) return false;
    const before = this.snapshot();
    const nextBoxes = this.schedule.boxes.filter(b => b.id !== id);
    this.schedule = { ...this.schedule, boxes: nextBoxes };
    if (this.selectedId === id) {
      this.selectedId = nextBoxes[Math.min(idx, nextBoxes.length - 1)]?.id ?? null;
    }
    return this.commit(before);
  }

  toggleBox(id: string): boolean {
    const box = this.schedule.boxes.find(b => b.id === id);
    if (!box) return false;
    return this.updateBox(id, { enabled: !box.enabled });
  }

  renameBox(id: string, name: string): boolean {
    const trimmed = name.trim();
    if (!trimmed) return false;
    return this.updateBox(id, { name: trimmed });
  }

  setBoxCoord(id: string, corner: 'min' | 'max', axis: 0 | 1 | 2, value: number): boolean {
    if (!Number.isFinite(value)) return false;
    const box = this.schedule.boxes.find(b => b.id === id);
    if (!box) return false;
    const nextCorner: Vec3 = [...box[corner]] as Vec3;
    nextCorner[axis] = Math.round(value);
    return this.updateBox(id, { [corner]: nextCorner });
  }

  setBoxRange(id: string, fromMs: number | null, toMs: number | null): boolean {
    return this.updateBox(id, { from_ms: fromMs, to_ms: toMs });
  }
}
