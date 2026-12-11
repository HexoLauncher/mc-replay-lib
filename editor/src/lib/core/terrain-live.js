/**
 * Live block mesh for the 3D viewport's Solid shading.
 *
 * The backend (`POST /api/replay/terrain.mesh`, built by `src/voxel.rs`) sends the
 * visible faces of every loaded chunk at the requested replay time, with vanilla map
 * colours and a sky-light level per face. Overhangs, bridges and roofs keep their
 * shape. The client says which chunk meshes it already holds, so only changed chunks
 * come back with faces; this module keeps them and turns each into a vertex buffer.
 */

const FACE_DOWN = 0, FACE_UP = 1, FACE_NORTH = 2, FACE_SOUTH = 3, FACE_WEST = 4, FACE_EAST = 5;
const SHAPE_TOP = [1, 2 / 16, 14 / 16]; // full block, thin cover, fluid surface
/** Minecraft-like directional shading per face. */
const FACE_SHADE = [0.5, 1.0, 0.8, 0.8, 0.62, 0.62];
const UNCHANGED = 0xffffffff;
const EMPTY = -32768;
export const QUAD_BYTES = 8;

/** Parses the `MCRM` payload. Returns null for anything else. */
export function parseTerrainMesh(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 12 || String.fromCharCode(...bytes.subarray(0, 4)) !== 'MCRM') return null;
  const view = new DataView(buffer);
  if (view.getUint16(4, true) !== 1) return null;
  const coloursKnown = (view.getUint16(6, true) & 1) === 1;
  const count = view.getUint32(8, true);
  const chunks = [];
  let at = 12;
  for (let i = 0; i < count; i++) {
    if (at + 16 > bytes.length) return null;
    const x = view.getInt32(at, true), z = view.getInt32(at + 4, true);
    const key = view.getUint32(at + 8, true), quadCount = view.getUint32(at + 12, true);
    at += 16;
    let quads = null;
    if (quadCount !== UNCHANGED) {
      const end = at + quadCount * QUAD_BYTES;
      if (end > bytes.length) return null;
      quads = bytes.slice(at, end);
      at = end;
    }
    chunks.push({ x, z, key, quads });
  }
  return { coloursKnown, chunks };
}

const keyOf = (x, z) => `${x},${z}`;

/** Top face height per column of a chunk mesh, for keyframe stalks and the floor grid. */
function columnTops(quads) {
  const top = new Int16Array(256).fill(EMPTY);
  for (let at = 0; at < quads.length; at += QUAD_BYTES) {
    if ((quads[at + 3] & 7) !== FACE_UP) continue;
    const column = (quads[at] & 15) * 16 + (quads[at] >> 4);
    const y = (quads[at + 1] | (quads[at + 2] << 8)) << 16 >> 16;
    if (y > top[column]) top[column] = y;
  }
  return top;
}

/** The chunk meshes currently shown, with change tracking for GPU uploads. */
export class TerrainStore {
  constructor() {
    this.chunks = new Map();
    this.coloursKnown = true;
    this.minY = Infinity;
    this.maxY = -Infinity;
  }

  /**
   * Applies a parsed response. Returns the chunk keys whose buffers must be rebuilt and
   * the keys that went away. Chunks marked unchanged that this store does not hold are
   * reported in `missing`; the caller should invalidate and ask again.
   */
  apply(parsed) {
    const dirty = [];
    const removed = [];
    const missing = [];
    const next = new Map();
    const recolour = parsed.coloursKnown !== this.coloursKnown;
    this.coloursKnown = parsed.coloursKnown;
    for (const chunk of parsed.chunks) {
      const key = keyOf(chunk.x, chunk.z);
      const old = this.chunks.get(key);
      if (chunk.quads === null) {
        if (old && old.key === chunk.key) {
          next.set(key, old);
          if (recolour) dirty.push(key);
        } else {
          missing.push(key);
        }
        continue;
      }
      next.set(key, { ...chunk, top: columnTops(chunk.quads) });
      dirty.push(key);
    }
    for (const key of this.chunks.keys()) if (!next.has(key)) removed.push(key);
    this.chunks = next;
    let minY = Infinity, maxY = -Infinity;
    for (const chunk of next.values()) {
      for (const h of chunk.top) {
        if (h === EMPTY) continue;
        if (h < minY) minY = h;
        if (h > maxY) maxY = h;
      }
    }
    this.minY = minY;
    this.maxY = maxY;
    return { dirty, removed, missing };
  }

  clear() {
    const removed = [...this.chunks.keys()];
    this.chunks = new Map();
    this.minY = Infinity;
    this.maxY = -Infinity;
    return removed;
  }

  /** `[[cx, cz, key], ...]` for the next request. */
  knownList() {
    return [...this.chunks.values()].map(c => [c.x, c.z, c.key]);
  }

  /** Highest top face at a world column, or null where nothing is loaded. */
  heightAt(x, z) {
    const bx = Math.floor(x), bz = Math.floor(z);
    const chunk = this.chunks.get(keyOf(Math.floor(bx / 16), Math.floor(bz / 16)));
    if (!chunk) return null;
    const h = chunk.top[(((bz % 16) + 16) % 16) * 16 + (((bx % 16) + 16) % 16)];
    return h === EMPTY ? null : h;
  }

  get size() {
    return this.chunks.size;
  }
}

/** Height-banded colour for versions without block colours (0..1 RGB). */
function fallbackColour(y) {
  const norm = Math.min(1, Math.max(0, (y + 64) / 384));
  if (y <= 62) return [0.16 + norm * 0.08, 0.34 + norm * 0.14, 0.58 + norm * 0.16];
  if (y > 112) return [0.68 + norm * 0.18, 0.73 + norm * 0.18, 0.78 + norm * 0.16];
  if (y > 92) return [0.42 + norm * 0.16, 0.45 + norm * 0.15, 0.48 + norm * 0.14];
  return [0.21 + norm * 0.20, 0.42 + norm * 0.22, 0.24 + norm * 0.12];
}

/** Bytes per vertex in a chunk buffer: xyz float32 + rgba uint8. */
export const VERTEX_BYTES = 16;

/**
 * Expands a chunk's faces into 4 vertices each. Brightness combines the face
 * direction with the face's sky light, so the space under overhangs reads darker.
 * Returns `{ data: ArrayBuffer, quads }`.
 */
export function buildChunkMesh(store, chunk) {
  const quads = chunk.quads.length / QUAD_BYTES;
  const data = new ArrayBuffer(quads * 4 * VERTEX_BYTES);
  const f32 = new Float32Array(data);
  const u8 = new Uint8Array(data);
  const ox = chunk.x * 16, oz = chunk.z * 16;
  let v = 0;
  const vertex = (x, y, z, r, g, b) => {
    const at = v * VERTEX_BYTES;
    f32[at / 4] = x;
    f32[at / 4 + 1] = y;
    f32[at / 4 + 2] = z;
    u8[at + 12] = r;
    u8[at + 13] = g;
    u8[at + 14] = b;
    u8[at + 15] = 255;
    v++;
  };
  const q = chunk.quads;
  for (let at = 0; at < q.length; at += QUAD_BYTES) {
    const x0 = ox + (q[at] >> 4), z0 = oz + (q[at] & 15);
    const y = (q[at + 1] | (q[at + 2] << 8)) << 16 >> 16;
    const face = q[at + 3] & 7, shape = (q[at + 3] >> 3) & 3;
    const light = q[at + 7];
    const x1 = x0 + 1, z1 = z0 + 1, y0 = y, y1 = y + (SHAPE_TOP[shape] ?? 1);
    let rgb;
    if (store.coloursKnown) rgb = [q[at + 4], q[at + 5], q[at + 6]];
    else rgb = fallbackColour(y).map(c => c * 255);
    const k = FACE_SHADE[face] * (0.32 + 0.68 * Math.pow(light / 15, 1.3));
    const r = Math.min(255, rgb[0] * k), g = Math.min(255, rgb[1] * k), b = Math.min(255, rgb[2] * k);
    switch (face) {
      case FACE_UP:
        vertex(x0, y1, z0, r, g, b); vertex(x0, y1, z1, r, g, b); vertex(x1, y1, z1, r, g, b); vertex(x1, y1, z0, r, g, b);
        break;
      case FACE_DOWN:
        vertex(x0, y0, z0, r, g, b); vertex(x1, y0, z0, r, g, b); vertex(x1, y0, z1, r, g, b); vertex(x0, y0, z1, r, g, b);
        break;
      case FACE_NORTH:
        vertex(x0, y0, z0, r, g, b); vertex(x0, y1, z0, r, g, b); vertex(x1, y1, z0, r, g, b); vertex(x1, y0, z0, r, g, b);
        break;
      case FACE_SOUTH:
        vertex(x0, y0, z1, r, g, b); vertex(x1, y0, z1, r, g, b); vertex(x1, y1, z1, r, g, b); vertex(x0, y1, z1, r, g, b);
        break;
      case FACE_WEST:
        vertex(x0, y0, z0, r, g, b); vertex(x0, y0, z1, r, g, b); vertex(x0, y1, z1, r, g, b); vertex(x0, y1, z0, r, g, b);
        break;
      default: // FACE_EAST
        vertex(x1, y0, z0, r, g, b); vertex(x1, y1, z0, r, g, b); vertex(x1, y1, z1, r, g, b); vertex(x1, y0, z1, r, g, b);
    }
  }
  return { data, quads };
}

/** Index buffer contents for `quads` quads (two triangles each). */
export function quadIndices(quads) {
  const indices = new Uint32Array(quads * 6);
  for (let q = 0; q < quads; q++) {
    const v = q * 4, i = q * 6;
    indices[i] = v;
    indices[i + 1] = v + 1;
    indices[i + 2] = v + 2;
    indices[i + 3] = v;
    indices[i + 4] = v + 2;
    indices[i + 5] = v + 3;
  }
  return indices;
}

/**
 * Fetches terrain for the newest requested view only: while one request is in flight,
 * later requests replace the queued one. `known()` supplies the chunk keys the client
 * holds; `onMesh(parsed, info)` gets each result.
 *
 * When `debounceMs > 0`, subsequent updates (after the initial load) wait briefly so
 * timeline scrubbing coalesces onto the newest view. When `abortInflight` is true, an
 * in-flight request is aborted via its `AbortSignal` as soon as a newer view arrives.
 */
export function createTerrainLoader({
  loadMesh,
  known = () => [],
  onMesh,
  onError,
  debounceMs = 0,
  abortInflight = false,
}) {
  let queued = null;
  let busy = false;
  let inflightKey = '';
  let inflightController = null;
  let debounceTimer = null;
  let lastKey = '';
  let generation = 0;

  function clearDebounce() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  async function pump() {
    if (busy || !queued) return;
    const job = queued;
    queued = null;
    if (job.key === lastKey) return;
    busy = true;
    inflightKey = job.key;
    const controller = new AbortController();
    inflightController = controller;
    const requestedGeneration = generation;
    try {
      const res = await loadMesh({
        time_ms: job.timeMs, center: job.center ?? null, radius: job.radius, known: known(),
      }, controller.signal);
      if (controller.signal.aborted || requestedGeneration !== generation) return;
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw Error(err.error || `HTTP ${res.status}`);
      }
      const parsed = parseTerrainMesh(await res.arrayBuffer());
      if (controller.signal.aborted || requestedGeneration !== generation) return;
      if (!parsed) throw Error('地形資料格式不正確');
      lastKey = job.key;
      onMesh?.(parsed, {
        timeMs: job.timeMs,
        loadedChunks: Number(res.headers.get('X-Terrain-Loaded-Chunks')) || parsed.chunks.length,
        quads: Number(res.headers.get('X-Terrain-Quads')) || 0,
        elapsedMs: Number(res.headers.get('X-Terrain-Elapsed-Ms')) || 0,
      });
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError' || requestedGeneration !== generation) return;
      lastKey = '';
      onError?.(error);
    } finally {
      if (inflightController === controller) {
        busy = false;
        inflightKey = '';
        inflightController = null;
        if (queued && debounceTimer === null) pump();
      }
    }
  }

  return {
    /** Asks for the terrain at a replay time; repeated identical requests are skipped. */
    request(timeMs, center, radius) {
      const t = Math.max(0, Math.round(timeMs));
      const key = `${t}|${center?.join(',') ?? ''}|${radius}`;
      if (key === (busy ? inflightKey : lastKey)) {
        queued = null;
        clearDebounce();
        return;
      }
      queued = { timeMs: t, center, radius, key };
      if (busy && abortInflight && inflightController) {
        inflightController.abort();
      }
      if (debounceMs > 0 && (lastKey !== '' || busy)) {
        clearDebounce();
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          pump();
        }, debounceMs);
      } else {
        clearDebounce();
        pump();
      }
    },
    /** Forget the last result so the next request always loads. */
    invalidate() {
      generation++;
      clearDebounce();
      queued = null;
      inflightKey = '';
      lastKey = '';
      inflightController?.abort();
      inflightController = null;
      busy = false;
    },
  };
}
