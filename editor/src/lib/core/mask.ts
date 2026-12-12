import type { HttpApiError } from '../backend.js';
import type {
  BridgeMaskRequest,
  MaskBox,
  MaskMode,
  MaskSchedule,
  Vec3,
} from '../types.js';

const VALID_MODES = new Set<MaskMode>(['off', 'blacklist', 'whitelist']);

export function emptyMaskSchedule(): MaskSchedule {
  return { mode: 'off', boxes: [] };
}

export function cloneMaskSchedule(schedule: MaskSchedule): MaskSchedule {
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

export function normalizeMaskSchedule(schedule: Partial<MaskSchedule> | null | undefined): MaskSchedule {
  if (!schedule || typeof schedule !== 'object') return emptyMaskSchedule();
  const mode: MaskMode = VALID_MODES.has(schedule.mode as MaskMode) ? (schedule.mode as MaskMode) : 'off';
  const rawBoxes = Array.isArray(schedule.boxes) ? schedule.boxes : [];
  const boxes = rawBoxes
    .filter((b): b is MaskBox => Boolean(b && Array.isArray(b.min) && Array.isArray(b.max) && b.min.length === 3 && b.max.length === 3))
    .map((b, idx) => normalizeMaskBox(b, idx));
  return { mode, boxes };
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
 * Converts an editor `MaskSchedule` into the bridge `POST /mask` payload.
 * Disabled boxes are omitted; when `mode === 'off'`, an empty box list is sent.
 */
export function toBridgeMaskPayload(schedule: MaskSchedule): BridgeMaskRequest {
  const normalized = normalizeMaskSchedule(schedule);
  if (normalized.mode === 'off') {
    return { mode: 'off', boxes: [] };
  }
  return {
    mode: normalized.mode,
    boxes: normalized.boxes
      .filter(box => box.enabled)
      .map(box => ({
        box: [box.min[0], box.min[1], box.min[2], box.max[0], box.max[1], box.max[2]],
        from_ms: box.from_ms,
        to_ms: box.to_ms,
      })),
  };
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
