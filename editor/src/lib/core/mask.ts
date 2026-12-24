import type { HttpApiError } from '../backend.js';
import type {
  BridgeMaskRequest,
  BridgeMaskStatus,
  MaskBox,
  MaskMode,
  MaskSchedule,
  NormalizedMaskSchedule,
  Vec3,
} from '../types.js';

const VALID_MODES = new Set<MaskMode>(['off', 'blacklist', 'whitelist']);
const BLOCK_ID_RE = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;
const WORD_DELIMITERS = new Set(['_', ':', '.', '/', '-']);

export function emptyMaskSchedule(): NormalizedMaskSchedule {
  return { mode: 'off', boxes: [], block_mode: 'off', blocks: [] };
}

export function normalizeBlockId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let id = raw.trim().toLowerCase();
  if (!id) return null;
  if (!id.includes(':')) id = `minecraft:${id}`;
  return BLOCK_ID_RE.test(id) ? id : null;
}

export function normalizeBlockList(blocks: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(blocks)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of blocks) {
    const id = normalizeBlockId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function formatBlockDisplay(id: string): string {
  return id.startsWith('minecraft:') ? id.slice('minecraft:'.length) : id;
}

export interface BlockSearchResult {
  matches: string[];
  total: number;
  customCandidate: string | null;
}

function hasWordStartMatch(text: string, query: string): boolean {
  let idx = text.indexOf(query);
  while (idx !== -1) {
    if (idx > 0 && WORD_DELIMITERS.has(text[idx - 1])) return true;
    idx = text.indexOf(query, idx + 1);
  }
  return false;
}

function matchRank(id: string, query: string): number {
  const full = id.toLowerCase();
  const display = formatBlockDisplay(full);
  if (display === query || full === query) return 0;
  if (display.startsWith(query) || full.startsWith(query)) return 1;
  if (hasWordStartMatch(display, query) || hasWordStartMatch(full, query)) return 2;
  if (display.includes(query) || full.includes(query)) return 3;
  return -1;
}

export function searchBlocks(
  catalog: readonly string[],
  rawQuery: string,
  limit = 100,
): BlockSearchResult {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) {
    return {
      matches: catalog.slice(0, limit),
      total: catalog.length,
      customCandidate: null,
    };
  }
  const query = trimmed.replace(/\s+/g, '_');
  const buckets: [string[], string[], string[], string[]] = [[], [], [], []];
  for (const id of catalog) {
    const rank = matchRank(id, query);
    if (rank >= 0) buckets[rank].push(id);
  }
  const all = [...buckets[0], ...buckets[1], ...buckets[2], ...buckets[3]];
  if (all.length > 0) {
    return {
      matches: all.slice(0, limit),
      total: all.length,
      customCandidate: null,
    };
  }
  return {
    matches: [],
    total: 0,
    customCandidate: normalizeBlockId(query),
  };
}

export function cloneMaskSchedule(schedule: MaskSchedule): NormalizedMaskSchedule {
  return {
    mode: schedule.mode,
    boxes: schedule.boxes.map(box => ({
      id: box.id,
      name: box.name,
      min: [box.min[0], box.min[1], box.min[2]],
      max: [box.max[0], box.max[1], box.max[2]],
      from_ms: box.from_ms,
      to_ms: box.to_ms,
      enabled: box.enabled,
    })),
    block_mode: VALID_MODES.has(schedule.block_mode as MaskMode) ? (schedule.block_mode as MaskMode) : 'off',
    blocks: Array.isArray(schedule.blocks) ? [...schedule.blocks] : [],
  };
}

function toIntCoord(value: number): number {
  return Number.isFinite(value) ? Math.round(value) : 0;
}

function toOptionalMs(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

export function normalizeMaskBox(box: Partial<MaskBox> & { min: Vec3; max: Vec3 }, fallbackIndex = 0): MaskBox {
  const min: Vec3 = [toIntCoord(box.min[0]), toIntCoord(box.min[1]), toIntCoord(box.min[2])];
  const max: Vec3 = [toIntCoord(box.max[0]), toIntCoord(box.max[1]), toIntCoord(box.max[2])];
  for (let i = 0; i < 3; i++) {
    if (min[i] > max[i]) {
      const tmp = min[i];
      min[i] = max[i];
      max[i] = tmp;
    }
  }
  let fromMs = toOptionalMs(box.from_ms);
  let toMs = toOptionalMs(box.to_ms);
  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    const tmp = fromMs;
    fromMs = toMs;
    toMs = tmp;
  }
  const id = typeof box.id === 'string' && box.id.trim() ? box.id.trim() : `mask-${fallbackIndex + 1}`;
  const name = typeof box.name === 'string' && box.name.trim() ? box.name.trim() : `遮罩盒 ${fallbackIndex + 1}`;
  return {
    id,
    name,
    min,
    max,
    from_ms: fromMs,
    to_ms: toMs,
    enabled: box.enabled !== false,
  };
}

export function normalizeMaskSchedule(schedule: Partial<MaskSchedule> | null | undefined): NormalizedMaskSchedule {
  if (!schedule || typeof schedule !== 'object') return emptyMaskSchedule();
  const mode: MaskMode = VALID_MODES.has(schedule.mode as MaskMode) ? (schedule.mode as MaskMode) : 'off';
  const rawBoxes = Array.isArray(schedule.boxes) ? schedule.boxes : [];
  const boxes = rawBoxes
    .filter((b): b is MaskBox => Boolean(b && Array.isArray(b.min) && Array.isArray(b.max) && b.min.length === 3 && b.max.length === 3))
    .map((b, idx) => normalizeMaskBox(b, idx));
  const block_mode: MaskMode = VALID_MODES.has(schedule.block_mode as MaskMode) ? (schedule.block_mode as MaskMode) : 'off';
  const blocks = normalizeBlockList(schedule.blocks);
  return { mode, boxes, block_mode, blocks };
}

/**
 * Shared predicate for whether a `MaskSchedule` can hide any blocks under the
 * contract semantics (accounting for both region boxes and the block-type list).
 */
export function hasActiveMask(schedule: Partial<MaskSchedule> | null | undefined): boolean {
  const normalized = normalizeMaskSchedule(schedule);
  if (normalized.block_mode !== 'off' && normalized.blocks.length === 0) {
    return false;
  }
  const effectiveMode: MaskMode = normalized.boxes.length === 0 ? 'off' : normalized.mode;
  if (effectiveMode === 'off') {
    return normalized.block_mode !== 'off' && normalized.blocks.length > 0;
  }
  return normalized.boxes.some(box => box.enabled);
}

/**
 * Returns whether `box` is active at replay timestamp `tMs`.
 * Half-open interval: `from <= t < to`, with `null` meaning an open end.
 */
export function isBoxActiveAt(box: MaskBox, tMs: number): boolean {
  if (!box.enabled) return false;
  if (box.from_ms !== null && tMs < box.from_ms) return false;
  if (box.to_ms !== null && tMs >= box.to_ms) return false;
  return true;
}

/**
 * Returns the boxes from `schedule` that are active at replay timestamp `tMs`.
 * When `schedule.mode === 'off'`, returns an empty list.
 */
export function activeBoxes(schedule: MaskSchedule, tMs: number): MaskBox[] {
  if (schedule.mode === 'off') return [];
  return schedule.boxes.filter(box => isBoxActiveAt(box, tMs));
}

/**
 * Converts an editor `MaskSchedule` into the bridge `POST /mask` payload:
 * - No boxes exist at all -> send `mode: "off"`, `boxes: []`.
 * - Boxes exist but all disabled -> keep `mode` and send `boxes: []`.
 * - Block filter active (`block_mode !== 'off'`) -> attach `blocks: { mode, ids }`.
 */
export function toBridgeMaskPayload(schedule: MaskSchedule): BridgeMaskRequest {
  const normalized = normalizeMaskSchedule(schedule);
  const mode: MaskMode = normalized.boxes.length === 0 ? 'off' : normalized.mode;
  const boxes = mode === 'off'
    ? []
    : normalized.boxes
      .filter(box => box.enabled)
      .map(box => ({
        box: [box.min[0], box.min[1], box.min[2], box.max[0], box.max[1], box.max[2]] as [
          number, number, number, number, number, number,
        ],
        from_ms: box.from_ms,
        to_ms: box.to_ms,
      }));
  const payload: BridgeMaskRequest = { mode, boxes };
  if (normalized.block_mode !== 'off') {
    payload.blocks = {
      mode: normalized.block_mode,
      ids: [...normalized.blocks],
    };
  }
  return payload;
}

export interface MaskResponseFeedback {
  error: string | null;
  unsupported: boolean;
  hidden: number | null;
}

/**
 * Checks a `POST /mask` response against the sent payload:
 * - If a block filter was sent and the response lacks a `blocks` object (old bridge),
 *   marks `unsupported: true` with an upgrade message.
 * - If `blocks.unknown` is non-empty, reports the unknown block IDs.
 */
export function inspectBridgeMaskResponse(
  payload: BridgeMaskRequest,
  response: BridgeMaskStatus | null | undefined,
): MaskResponseFeedback {
  const hidden = typeof response?.hidden === 'number' ? response.hidden : null;
  if (payload.blocks) {
    if (!response || typeof response.blocks !== 'object' || response.blocks === null) {
      return {
        error: '此預覽客戶端不支援方塊名單，請更新 mc-replay-bridge',
        unsupported: true,
        hidden,
      };
    }
    if (Array.isArray(response.blocks.unknown) && response.blocks.unknown.length > 0) {
      return {
        error: `此版本沒有這些方塊：${response.blocks.unknown.join(', ')}`,
        unsupported: false,
        hidden,
      };
    }
  }
  return { error: null, unsupported: false, hidden };
}

export interface MaskPushErrorInfo {
  unsupported: boolean;
  conflict: boolean;
  offline: boolean;
  message: string;
}

export function classifyMaskError(error: unknown): MaskPushErrorInfo {
  const err = error as HttpApiError | undefined;
  const status = err?.status;
  if (status === 404) {
    return {
      unsupported: true,
      conflict: false,
      offline: false,
      message: '此預覽客戶端尚未支援方塊遮罩功能，請更新預覽客戶端（mc-replay-bridge）',
    };
  }
  if (status === 400) {
    return {
      unsupported: true,
      conflict: false,
      offline: false,
      message: '此預覽客戶端不支援遮罩時間區間格式，請更新預覽客戶端（mc-replay-bridge）',
    };
  }
  if (status === 409) {
    return {
      unsupported: false,
      conflict: true,
      offline: false,
      message: '影片輸出進行中，暫時無法更新遮罩',
    };
  }
  if (status === 503 || err?.offline || err?.unsupported) {
    return {
      unsupported: false,
      conflict: false,
      offline: true,
      message: err?.message || '預覽客戶端未連線',
    };
  }
  return {
    unsupported: false,
    conflict: false,
    offline: false,
    message: err?.message || String(error),
  };
}

export function maskBoxDimensions(box: MaskBox): [number, number, number] {
  return [
    Math.abs(box.max[0] - box.min[0]) + 1,
    Math.abs(box.max[1] - box.min[1]) + 1,
    Math.abs(box.max[2] - box.min[2]) + 1,
  ];
}
