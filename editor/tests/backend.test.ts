import { afterEach, expect, test, vi } from 'vitest';
import { createHttpBackend, defaultDemoTrack } from '../src/lib/backend.js';
import type { FrameRequest } from '../src/lib/types.js';

afterEach(() => vi.unstubAllGlobals());

test('joins loopback and same-origin URLs and preserves JSON and upload bodies', async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true, summary: null }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  const backend = createHttpBackend('http://127.0.0.1:7878/');
  const path = 'C:\\Replay Files\\world.mcpr';
  const data = Uint8Array.of(0x50, 0x4b).buffer;

  await backend.openReplay(path, signal);
  await backend.uploadReplay('錄影 #1.zip', data, signal);
  await createHttpBackend('').demoTrack?.(signal);

  expect(fetch).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:7878/api/replay/open', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, radius: 6 }), signal,
  });
  expect(fetch).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:7878/api/replay/upload?name=%E9%8C%84%E5%BD%B1%20%231.zip', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data, signal,
  });
  expect(fetch).toHaveBeenNthCalledWith(3, '/demo/camera_free_12s.json', { signal });
});

test('preserves frame and terrain headers, bytes and request payloads', async () => {
  const frameBytes = Uint8Array.of(77, 67, 82, 70);
  const meshBytes = Uint8Array.of(77, 67, 82, 80);
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(frameBytes, {
      headers: { 'Content-Type': 'application/x-mcreplay-frame', 'X-Bridge-Depth': 'true' },
    }))
    .mockResolvedValueOnce(new Response(meshBytes, { headers: { 'X-Terrain-Loaded-Chunks': '3' } }));
  vi.stubGlobal('fetch', fetch);
  const backend = createHttpBackend('');
  const pose: FrameRequest = {
    replay_ms: 450, position: [1, 2, 3], forward: [0, 0, -1],
    roll_deg: 0, fov_deg: 70, width: 800, height: 450, depth: true,
  };
  const frame = await backend.frame(pose);
  const terrain = { time_ms: 450, center: null, radius: 6, known: [] };
  const mesh = await backend.terrainMesh(terrain);

  expect(fetch).toHaveBeenNthCalledWith(1, '/api/replay/frame', expect.objectContaining({ body: JSON.stringify(pose) }));
  expect(fetch).toHaveBeenNthCalledWith(2, '/api/replay/terrain.mesh', expect.objectContaining({ body: JSON.stringify(terrain) }));
  expect(frame.headers.get('Content-Type')).toBe('application/x-mcreplay-frame');
  expect(frame.headers.get('X-Bridge-Depth')).toBe('true');
  expect(await frame.arrayBuffer()).toEqual(frameBytes.buffer);
  expect(mesh.headers.get('X-Terrain-Loaded-Chunks')).toBe('3');
  expect(await mesh.arrayBuffer()).toEqual(meshBytes.buffer);
});

test('passes occupancy bounds, and surfaces server and HTTP errors', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(Uint8Array.of(0, 1, 2)))
    .mockResolvedValueOnce(Response.json({ ok: false, error: '尚未載入任何錄影檔' }, { status: 400 }))
    .mockResolvedValueOnce(new Response('offline', { status: 502 }));
  vi.stubGlobal('fetch', fetch);
  const backend = createHttpBackend('');
  const { signal } = new AbortController();

  expect(await backend.occupancy({ timeMs: 75, min: [-2, 64, 3], max: [0, 64, 3] }, signal))
    .toEqual(Uint8Array.of(0, 1, 2).buffer);
  expect(fetch).toHaveBeenCalledWith('/api/replay/occupancy?time_ms=75&min_x=-2&min_y=64&min_z=3&max_x=0&max_y=64&max_z=3', { signal });
  await expect(backend.entities(50)).rejects.toThrow('尚未載入任何錄影檔');
  await expect(backend.previewStatus()).rejects.toThrow('HTTP 502');
});

test('demoTrack falls back to the bundled demo track on HTTP 404 (pure API mode)', async () => {
  const fetch = vi.fn(async () => new Response('Not Found', { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  const backend = createHttpBackend('http://127.0.0.1:7878');

  const track = await backend.demoTrack?.();
  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:7878/demo/camera_free_12s.json', { signal: undefined });
  expect(track).toEqual(defaultDemoTrack());
  expect(track?.keyframes.length).toBeGreaterThanOrEqual(2);
});

test('mask, reopen, and export endpoints preserve status codes on errors', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: true, mode: 'blacklist', boxes: [], hidden: 12 }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ok: true, state: 'preparing' }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ state: 'rendering', frame: 5, frames: 60, output: 'out.mp4', error: null, elapsed_ms: 500 }))
    .mockResolvedValueOnce(Response.json({ ok: true, state: 'cancelled' }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: 'not found' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: 'exporting' }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  const backend = createHttpBackend('http://127.0.0.1:7878');

  const maskRes = await backend.setMask?.({
    mode: 'blacklist',
    boxes: [{ box: [0, 64, 0, 5, 70, 5], from_ms: 1000, to_ms: 3000 }],
  });
  expect(maskRes?.hidden).toBe(12);
  await backend.reopenPreview?.();
  await backend.startExport?.({
    output: 'C:\\tmp\\out.mp4',
    width: 1920,
    height: 1080,
    fps: 60,
    start_ms: 0,
    end_ms: 2000,
  });
  const st = await backend.exportStatus?.();
  expect(st?.state).toBe('rendering');
  expect(st?.frame).toBe(5);
  await backend.cancelExport?.();

  await expect(backend.getMask?.()).rejects.toMatchObject({ status: 404 });
  await expect(backend.setMask?.({ mode: 'off', boxes: [] })).rejects.toMatchObject({ status: 409 });
});

test('revealPath posts JSON path to /api/reveal and surfaces errors', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ok: false, error: '找不到路徑' }, { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  const backend = createHttpBackend('http://127.0.0.1:7878');

  await backend.revealPath?.('C:\\Videos\\clip_mask.mp4');
  expect(fetch).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:7878/api/reveal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'C:\\Videos\\clip_mask.mp4' }),
    signal: undefined,
  });

  await expect(backend.revealPath?.('C:\\Videos\\missing.mp4')).rejects.toMatchObject({
    message: '找不到路徑',
    status: 404,
  });
});

test('getBlocks fetches /api/blocks catalog', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({
    protocol: 775,
    blocks: ['minecraft:acacia_button', 'minecraft:stone'],
  }));
  vi.stubGlobal('fetch', fetch);
  const backend = createHttpBackend('http://127.0.0.1:7878');
  const { signal } = new AbortController();

  const res = await backend.getBlocks?.(signal);
  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:7878/api/blocks', { signal });
  expect(res).toEqual({
    protocol: 775,
    blocks: ['minecraft:acacia_button', 'minecraft:stone'],
  });
});

test('blockIconUrl formats /api/blocks/icon URLs with encoded id and optional version', () => {
  const loopback = createHttpBackend('http://127.0.0.1:7878/');
  const sameOrigin = createHttpBackend('');

  expect(loopback.blockIconUrl?.('minecraft:stone', '1.21.4'))
    .toBe('http://127.0.0.1:7878/api/blocks/icon?id=minecraft%3Astone&v=1.21.4');
  expect(loopback.blockIconUrl?.('mod_a:sub/block', '26.1.2'))
    .toBe('http://127.0.0.1:7878/api/blocks/icon?id=mod_a%3Asub%2Fblock&v=26.1.2');
  expect(loopback.blockIconUrl?.('minecraft:grass_block', null))
    .toBe('http://127.0.0.1:7878/api/blocks/icon?id=minecraft%3Agrass_block');
  expect(sameOrigin.blockIconUrl?.('minecraft:oak_planks'))
    .toBe('/api/blocks/icon?id=minecraft%3Aoak_planks');
  expect(sameOrigin.blockIconUrl?.('minecraft:oak_planks', '1.20.1'))
    .toBe('/api/blocks/icon?id=minecraft%3Aoak_planks&v=1.20.1');
});
