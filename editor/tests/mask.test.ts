import { describe, expect, it } from 'vitest';
import {
  activeBoxes,
  classifyMaskError,
  formatBlockDisplay,
  hasActiveMask,
  inspectBridgeMaskResponse,
  isBoxActiveAt,
  normalizeBlockId,
  normalizeBlockList,
  normalizeMaskBox,
  normalizeMaskSchedule,
  searchBlocks,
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

  it('classifies 404/400 as unsupported client and 409 as export conflict', () => {
    const e404 = Object.assign(new Error('not found'), { status: 404 });
    const e400 = Object.assign(new Error('bad box'), { status: 400 });
    const e409 = Object.assign(new Error('exporting'), { status: 409 });

    expect(classifyMaskError(e404).unsupported).toBe(true);
    expect(classifyMaskError(e400).unsupported).toBe(true);
    expect(classifyMaskError(e409).conflict).toBe(true);
  });
});

describe('block-type list normalisation', () => {
  it('trims, lowercases, prefixes minecraft:, drops invalid ids, dedupes preserving order', () => {
    expect(normalizeBlockId('  Stone  ')).toBe('minecraft:stone');
    expect(normalizeBlockId('Create:Brass_Casing')).toBe('create:brass_casing');
    expect(normalizeBlockId('mod-1.2:path/to_block-3')).toBe('mod-1.2:path/to_block-3');
    expect(normalizeBlockId('')).toBeNull();
    expect(normalizeBlockId('   ')).toBeNull();
    expect(normalizeBlockId('bad id with space')).toBeNull();
    expect(normalizeBlockId('mod:')).toBeNull();
    expect(normalizeBlockId(':stone')).toBeNull();
    expect(normalizeBlockId('mod:a:b')).toBeNull();
    expect(normalizeBlockId('mod:block!')).toBeNull();

    expect(normalizeBlockList([
      '  STONE ',
      'minecraft:stone',
      'oak_planks',
      'bad block!',
      'create:Brass_Casing',
      'MINECRAFT:oak_planks',
      'create:brass_casing',
    ])).toEqual([
      'minecraft:stone',
      'minecraft:oak_planks',
      'create:brass_casing',
    ]);
  });

  it('defaults missing block_mode/blocks on legacy schedules', () => {
    const legacy = normalizeMaskSchedule({ mode: 'blacklist', boxes: [box()] });
    expect(legacy.block_mode).toBe('off');
    expect(legacy.blocks).toEqual([]);
  });

  it('strips minecraft: prefix for display while preserving other namespaces', () => {
    expect(formatBlockDisplay('minecraft:stone_bricks')).toBe('stone_bricks');
    expect(formatBlockDisplay('create:brass_casing')).toBe('create:brass_casing');
  });
});

describe('bridge payload mapping and hasActiveMask', () => {
  it('omits disabled boxes and clears boxes when mode is off', () => {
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

  it('maps no boxes -> mode off, all disabled -> keep mode with empty boxes, and filter only', () => {
    // No boxes exist at all -> send mode "off" even if schedule.mode was blacklist/whitelist
    expect(toBridgeMaskPayload({
      mode: 'blacklist',
      boxes: [],
      block_mode: 'blacklist',
      blocks: ['minecraft:stone'],
    })).toEqual({
      mode: 'off',
      boxes: [],
      blocks: { mode: 'blacklist', ids: ['minecraft:stone'] },
    });

    // Boxes exist but all disabled -> keep the mode and send boxes []
    expect(toBridgeMaskPayload({
      mode: 'blacklist',
      boxes: [box({ enabled: false })],
      block_mode: 'blacklist',
      blocks: ['minecraft:stone'],
    })).toEqual({
      mode: 'blacklist',
      boxes: [],
      blocks: { mode: 'blacklist', ids: ['minecraft:stone'] },
    });

    // Filter only (mode off, no boxes, whitelist of blocks)
    expect(toBridgeMaskPayload({
      mode: 'off',
      boxes: [],
      block_mode: 'whitelist',
      blocks: ['stone', 'oak_planks'],
    })).toEqual({
      mode: 'off',
      boxes: [],
      blocks: { mode: 'whitelist', ids: ['minecraft:stone', 'minecraft:oak_planks'] },
    });

    // block_mode off omits blocks field even if blocks array is non-empty
    expect(toBridgeMaskPayload({
      mode: 'blacklist',
      boxes: [box()],
      block_mode: 'off',
      blocks: ['minecraft:stone'],
    })).toEqual({
      mode: 'blacklist',
      boxes: [{ box: [0, 64, 0, 10, 72, 10], from_ms: null, to_ms: null }],
    });
  });

  it('evaluates hasActiveMask consistently across box and block-list combinations', () => {
    expect(hasActiveMask({ mode: 'off', boxes: [], block_mode: 'off', blocks: [] })).toBe(false);
    expect(hasActiveMask({ mode: 'blacklist', boxes: [], block_mode: 'off', blocks: [] })).toBe(false);
    expect(hasActiveMask({ mode: 'blacklist', boxes: [box({ enabled: false })], block_mode: 'off', blocks: [] })).toBe(false);
    expect(hasActiveMask({ mode: 'blacklist', boxes: [box({ enabled: true })], block_mode: 'off', blocks: [] })).toBe(true);
    expect(hasActiveMask({ mode: 'off', boxes: [], block_mode: 'blacklist', blocks: ['minecraft:stone'] })).toBe(true);
    expect(hasActiveMask({ mode: 'blacklist', boxes: [], block_mode: 'whitelist', blocks: ['minecraft:stone'] })).toBe(true);
    expect(hasActiveMask({ mode: 'blacklist', boxes: [box({ enabled: false })], block_mode: 'blacklist', blocks: ['minecraft:stone'] })).toBe(false);
    expect(hasActiveMask({ mode: 'blacklist', boxes: [box({ enabled: true })], block_mode: 'blacklist', blocks: [] })).toBe(false);
    expect(hasActiveMask({ mode: 'off', boxes: [box({ enabled: true })], block_mode: 'off', blocks: [] })).toBe(false);
    expect(hasActiveMask({ mode: 'off', boxes: [box({ enabled: true })], block_mode: 'off', blocks: ['minecraft:stone'] })).toBe(false);
    expect(hasActiveMask({ mode: 'off', boxes: [box({ enabled: true })], block_mode: 'blacklist', blocks: ['minecraft:stone'] })).toBe(true);
  });

  it('inspects bridge mask responses for old bridges and unknown blocks', () => {
    const withFilter = toBridgeMaskPayload({
      mode: 'off',
      boxes: [],
      block_mode: 'blacklist',
      blocks: ['minecraft:stone', 'mod:missing'],
    });
    const withoutFilter = toBridgeMaskPayload({
      mode: 'blacklist',
      boxes: [box()],
    });

    // Old bridge omits blocks object when a filter was sent
    expect(inspectBridgeMaskResponse(withFilter, { ok: true, mode: 'off', boxes: [], hidden: 0 })).toEqual({
      error: '此預覽客戶端不支援方塊名單，請更新 mc-replay-bridge',
      unsupported: true,
      hidden: 0,
    });

    // Old bridge without filter is fine
    expect(inspectBridgeMaskResponse(withoutFilter, { ok: true, mode: 'blacklist', boxes: [], hidden: 42 })).toEqual({
      error: null,
      unsupported: false,
      hidden: 42,
    });

    // New bridge reports unknown blocks
    expect(inspectBridgeMaskResponse(withFilter, {
      ok: true,
      mode: 'off',
      boxes: [],
      blocks: { mode: 'blacklist', ids: 1, unknown: ['mod:missing', 'mod:other'] },
      hidden: 12,
    })).toEqual({
      error: '此版本沒有這些方塊：mod:missing, mod:other',
      unsupported: false,
      hidden: 12,
    });

    // New bridge with all known blocks succeeds cleanly
    expect(inspectBridgeMaskResponse(withFilter, {
      ok: true,
      mode: 'off',
      boxes: [],
      blocks: { mode: 'blacklist', ids: 2, unknown: [] },
      hidden: 64,
    })).toEqual({
      error: null,
      unsupported: false,
      hidden: 64,
    });
  });
});

describe('block search ranking', () => {
  const catalog = [
    'minecraft:cobblestone',
    'minecraft:cobblestone_slab',
    'minecraft:end_stone',
    'minecraft:oak_log',
    'minecraft:redstone_block',
    'minecraft:smooth_stone',
    'minecraft:stone',
    'minecraft:stone_bricks',
    'minecraft:stone_slab',
    'create:stone_pillar',
  ];

  it('ranks exact > prefix > word-start > substring and treats spaces as underscores', () => {
    const res = searchBlocks(catalog, 'stone');
    expect(res.customCandidate).toBeNull();
    expect(res.matches).toEqual([
      'minecraft:stone',          // exact
      'minecraft:stone_bricks',   // prefix
      'minecraft:stone_slab',     // prefix
      'minecraft:end_stone',      // word-start (_stone)
      'minecraft:smooth_stone',   // word-start (_stone)
      'create:stone_pillar',      // word-start (:stone)
      'minecraft:cobblestone',    // substring
      'minecraft:cobblestone_slab', // substring
      'minecraft:redstone_block', // substring
    ]);

    expect(searchBlocks(catalog, 'oak log').matches).toEqual(['minecraft:oak_log']);
    expect(searchBlocks(catalog, 'stone bricks').matches).toEqual(['minecraft:stone_bricks']);
  });

  it('caps rendered results and reports total remaining count', () => {
    const big = Array.from({ length: 150 }, (_, i) => `minecraft:block_${String(i).padStart(3, '0')}`);
    const res = searchBlocks(big, 'block', 100);
    expect(res.matches).toHaveLength(100);
    expect(res.total).toBe(150);
  });

  it('offers customCandidate for valid modded ids when nothing matches', () => {
    const valid = searchBlocks(catalog, 'create:brass_casing');
    expect(valid.matches).toEqual([]);
    expect(valid.customCandidate).toBe('create:brass_casing');

    const bare = searchBlocks(catalog, 'custom_block');
    expect(bare.matches).toEqual([]);
    expect(bare.customCandidate).toBe('minecraft:custom_block');

    const invalid = searchBlocks(catalog, 'bad block!!!');
    expect(invalid.matches).toEqual([]);
    expect(invalid.customCandidate).toBeNull();
  });
});
