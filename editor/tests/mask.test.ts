import { describe, expect, it } from 'vitest';
import {
  activeBoxes,
  classifyMaskError,
  isBoxActiveAt,
  normalizeMaskBox,
  toBridgeMaskPayload,
} from '../src/lib/core/mask.js';
import type { MaskBox, MaskSchedule } from '../src/lib/types.js';

function box(overrides: Partial<MaskBox> = {}): MaskBox {
  return {
    id: 'b1',
    name: 'Box 1',
    min: [0, 64, 0],
    max: [10, 72, 10],
    from_ms: null,
    to_ms: null,
    enabled: true,
    ...overrides,
  };
}

describe('activeBoxes and time-range boundaries', () => {
  it('uses half-open [from, to) semantics', () => {
    const b = box({ from_ms: 1000, to_ms: 3000 });
    expect(isBoxActiveAt(b, 0)).toBe(false);
    expect(isBoxActiveAt(b, 999)).toBe(false);
    expect(isBoxActiveAt(b, 1000)).toBe(true);
    expect(isBoxActiveAt(b, 2000)).toBe(true);
    expect(isBoxActiveAt(b, 2999)).toBe(true);
    expect(isBoxActiveAt(b, 3000)).toBe(false);
    expect(isBoxActiveAt(b, 5000)).toBe(false);
  });

  it('handles open start, open end, and both-open ranges', () => {
    const openStart = box({ id: 's', from_ms: null, to_ms: 2000 });
    expect(isBoxActiveAt(openStart, 0)).toBe(true);
    expect(isBoxActiveAt(openStart, 1999)).toBe(true);
    expect(isBoxActiveAt(openStart, 2000)).toBe(false);

    const openEnd = box({ id: 'e', from_ms: 2000, to_ms: null });
    expect(isBoxActiveAt(openEnd, 1999)).toBe(false);
    expect(isBoxActiveAt(openEnd, 2000)).toBe(true);
    expect(isBoxActiveAt(openEnd, 999999)).toBe(true);

    const always = box({ id: 'a', from_ms: null, to_ms: null });
    expect(isBoxActiveAt(always, 0)).toBe(true);
    expect(isBoxActiveAt(always, 500000)).toBe(true);
  });

  it('returns empty list when schedule mode is off or box is disabled', () => {
    const b1 = box({ id: 'b1', enabled: true, from_ms: 0, to_ms: 5000 });
    const b2 = box({ id: 'b2', enabled: false, from_ms: 0, to_ms: 5000 });
    expect(activeBoxes({ mode: 'off', boxes: [b1, b2] }, 1000)).toEqual([]);
    expect(activeBoxes({ mode: 'blacklist', boxes: [b1, b2] }, 1000).map(b => b.id)).toEqual(['b1']);
    expect(activeBoxes({ mode: 'whitelist', boxes: [b1, b2] }, 6000)).toEqual([]);
  });

  it('normalizes inverted coordinates and time bounds to integers', () => {
    const n = normalizeMaskBox({
      id: 'inv',
      name: 'Inverted',
      min: [10.4, 80.6, -2.2],
      max: [-4.6, 63.8, 5.1],
      from_ms: 4000,
      to_ms: 1500,
      enabled: true,
    });
    expect(n.min).toEqual([-5, 64, -2]);
    expect(n.max).toEqual([10, 81, 5]);
    expect(n.from_ms).toBe(1500);
    expect(n.to_ms).toBe(4000);
  });

  it('serializes bridge mask payload omitting disabled boxes and clearing on off', () => {
    const schedule: MaskSchedule = {
      mode: 'blacklist',
      boxes: [
        box({ id: 'b1', min: [1, 64, 2], max: [5, 70, 8], from_ms: 1000, to_ms: null, enabled: true }),
        box({ id: 'b2', min: [9, 64, 9], max: [12, 70, 12], enabled: false }),
      ],
    };
    expect(toBridgeMaskPayload(schedule)).toEqual({
      mode: 'blacklist',
      boxes: [{ box: [1, 64, 2, 5, 70, 8], from_ms: 1000, to_ms: null }],
    });
    expect(toBridgeMaskPayload({ ...schedule, mode: 'off' })).toEqual({
      mode: 'off',
      boxes: [],
    });
  });

  it('classifies 404/400 as unsupported client and 409 as export conflict', () => {
    const e404 = Object.assign(new Error('not found'), { status: 404 });
    const e400 = Object.assign(new Error('bad box'), { status: 400 });
    const e409 = Object.assign(new Error('exporting'), { status: 409 });

    expect(classifyMaskError(e404).unsupported).toBe(true);
    expect(classifyMaskError(e400).unsupported).toBe(true);
    expect(classifyMaskError(e409).conflict).toBe(true);
  });
});
