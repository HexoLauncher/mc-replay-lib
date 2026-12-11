import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  QUAD_BYTES, TerrainStore, VERTEX_BYTES, buildChunkMesh, createTerrainLoader, parseTerrainMesh, quadIndices,
} from '../src/lib/core/terrain-live.js';

const UP = 1, DOWN = 0;

/** Builds an MCRM payload; chunks are { x, z, key, quads: [{lx, lz, y, face, shape, rgb, light}] | null }. */
function payload(chunks, coloursKnown = true) {
  const size = 12 + chunks.reduce((n, c) => n + 16 + (c.quads ? c.quads.length * QUAD_BYTES : 0), 0);
  const buffer = new ArrayBuffer(size);
  const view = new DataView(buffer);
  new Uint8Array(buffer).set([77, 67, 82, 77]);
  view.setUint16(4, 1, true);
  view.setUint16(6, coloursKnown ? 1 : 0, true);
  view.setUint32(8, chunks.length, true);
  let at = 12;
  for (const c of chunks) {
    view.setInt32(at, c.x, true);
    view.setInt32(at + 4, c.z, true);
    view.setUint32(at + 8, c.key, true);
    view.setUint32(at + 12, c.quads ? c.quads.length : 0xffffffff, true);
    at += 16;
    for (const q of c.quads ?? []) {
      view.setUint8(at, (q.lx << 4) | q.lz);
      view.setInt16(at + 1, q.y, true);
      view.setUint8(at + 3, q.face | ((q.shape ?? 0) << 3));
      new Uint8Array(buffer, at + 4, 3).set(q.rgb ?? [112, 112, 112]);
      view.setUint8(at + 7, q.light ?? 15);
      at += QUAD_BYTES;
    }
  }
  return buffer;
}

test('parses meshes and keeps unchanged chunks the client already holds', () => {
  const store = new TerrainStore();
  let changes = store.apply(parseTerrainMesh(payload([
    { x: 0, z: 0, key: 7, quads: [{ lx: 3, lz: 5, y: 64, face: UP }, { lx: 3, lz: 5, y: 80, face: DOWN }] },
    { x: -1, z: 2, key: 9, quads: [{ lx: 15, lz: 0, y: -10, face: UP }] },
  ])));
  assert.deepEqual(changes, { dirty: ['0,0', '-1,2'], removed: [], missing: [] });
  assert.equal(store.heightAt(3.5, 5.2), 64);
  assert.equal(store.heightAt(-1, 32), -10);
  assert.equal(store.heightAt(100, 100), null);
  assert.equal(store.minY, -10);
  assert.deepEqual(store.knownList(), [[0, 0, 7], [-1, 2, 9]]);

  changes = store.apply(parseTerrainMesh(payload([{ x: 0, z: 0, key: 7, quads: null }])));
  assert.deepEqual(changes, { dirty: [], removed: ['-1,2'], missing: [] });
  assert.equal(store.heightAt(3, 5), 64);

  // The server thinks we hold a mesh we do not: reported so the caller can reload.
  changes = store.apply(parseTerrainMesh(payload([{ x: 4, z: 4, key: 1, quads: null }])));
  assert.deepEqual(changes.missing, ['4,4']);
  assert.equal(parseTerrainMesh(new ArrayBuffer(12)), null);
});

test('builds four lit vertices per face, with thin covers and lowered water', () => {
  const store = new TerrainStore();
  store.apply(parseTerrainMesh(payload([{ x: 1, z: 0, key: 1, quads: [
    { lx: 0, lz: 0, y: 64, face: UP, light: 15, rgb: [200, 200, 200] },
    { lx: 1, lz: 0, y: 64, face: UP, light: 4, rgb: [200, 200, 200] },
    { lx: 2, lz: 0, y: 64, face: UP, shape: 1 },
    { lx: 3, lz: 0, y: 62, face: UP, shape: 2 },
  ] }])));
  const mesh = buildChunkMesh(store, store.chunks.get('1,0'));
  assert.equal(mesh.quads, 4);
  assert.equal(mesh.data.byteLength, 4 * 4 * VERTEX_BYTES);
  const f32 = new Float32Array(mesh.data);
  const u8 = new Uint8Array(mesh.data);
  const vertex = i => ({ pos: [...f32.subarray(i * 4, i * 4 + 3)], rgb: [...u8.subarray(i * 16 + 12, i * 16 + 15)] });
  assert.deepEqual(vertex(0).pos, [16, 65, 0]);
  assert.ok(vertex(4).rgb[0] < vertex(0).rgb[0], 'less sky light is darker');
  assert.equal(vertex(8).pos[1], 64 + 2 / 16);
  assert.equal(vertex(12).pos[1], 62 + 14 / 16);
  assert.deepEqual([...quadIndices(2)], [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
});

test('loader posts the known chunks and keeps only the newest request in flight', async () => {
  const bodies = [];
  let release;
  const loadMesh = async body => {
    bodies.push(body);
    await new Promise(resolve => { release = resolve; });
    return new Response(payload([{ x: 0, z: 0, key: 1, quads: [] }]), { headers: { 'X-Terrain-Loaded-Chunks': '9' } });
  };
  const results = [];
  const loader = createTerrainLoader({ loadMesh, known: () => [[0, 0, 1]], onMesh: (parsed, info) => results.push(info) });
  loader.request(0, [0, 0], 8);
  loader.request(100, [0, 0], 8);
  loader.request(200, [0, 0], 8);
  await new Promise(resolve => setTimeout(resolve, 0));
  release();
  await new Promise(resolve => setTimeout(resolve, 10));
  release();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1], { time_ms: 200, center: [0, 0], radius: 8, known: [[0, 0, 1]] });
  assert.deepEqual(results.map(r => r.timeMs), [0, 200]);
  assert.equal(results[0].loadedChunks, 9);
  loader.request(200, [0, 0], 8); // unchanged view: no new request
  assert.equal(bodies.length, 2);
});

test('loader debounces rapid scrubs and aborts superseded in-flight requests without error', async () => {
  const calls = [];
  const errors = [];
  const results = [];
  const loadMesh = (body, signal) => new Promise((resolve, reject) => {
    const entry = { body, signal, aborted: false };
    calls.push(entry);
    const onAbort = () => {
      entry.aborted = true;
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.finish = () => {
      signal?.removeEventListener('abort', onAbort);
      resolve(new Response(payload([{ x: 0, z: 0, key: 1, quads: [] }]), {
        headers: { 'X-Terrain-Loaded-Chunks': '4' },
      }));
    };
  });

  const loader = createTerrainLoader({
    loadMesh,
    known: () => [],
    debounceMs: 40,
    abortInflight: true,
    onMesh: (_parsed, info) => results.push(info),
    onError: err => errors.push(err),
  });

  // First load starts immediately (no initial debounce delay)
  loader.request(0, [0, 0], 8);
  assert.equal(calls.length, 1);
  calls[0].finish();
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(results.map(r => r.timeMs), [0]);

  // Rapid scrub coalesces to only the newest target after debounceMs
  loader.request(1000, [0, 0], 8);
  loader.request(2000, [0, 0], 8);
  loader.request(3000, [0, 0], 8);
  assert.equal(calls.length, 1);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.time_ms, 3000);

  // New scrub while 3000ms is in flight aborts 3000ms and later fetches 5000ms
  loader.request(4000, [0, 0], 8);
  loader.request(5000, [0, 0], 8);
  assert.equal(calls[1].aborted, true);
  assert.equal(calls[1].signal.aborted, true);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.time_ms, 5000);
  calls[2].finish();
  await new Promise(resolve => setTimeout(resolve, 5));

  assert.deepEqual(errors, []);
  assert.deepEqual(results.map(r => r.timeMs), [0, 5000]);
});
