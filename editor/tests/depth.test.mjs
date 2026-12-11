import { test } from 'vitest';
import assert from 'node:assert/strict';
import { frameRequestBody } from '../src/lib/state/preview-controller.js';
import { parseFrameContainer } from '../src/lib/core/client-preview.js';
import { renderedFrameCamera, unprojectDepthSample, projectDepthSample, depthQuadDiscontinuous } from '../src/lib/rendering/viewport3d.js';
import { add3, scale3 } from '../src/lib/core/math3d.js';

test('MCRF validates headers, lengths and unaligned little-endian depths', () => {
  const bytes = new ArrayBuffer(31), v = new DataView(bytes);
  v.setUint32(0, 0x4d435246); v.setUint32(4, 1, true); v.setUint32(8, 3, true);
  new Uint8Array(bytes, 12, 3).set([66, 77, 42]);
  v.setUint32(15, 2, true); v.setUint32(19, 1, true);
  v.setFloat32(23, 12.5, true); v.setFloat32(27, 0, true);
  const parsed = parseFrameContainer(bytes);
  assert.deepEqual([...parsed.bmp], [66, 77, 42]);
  assert.deepEqual(parsed.depth, { width: 2, height: 1, data: new Float32Array([12.5, 0]) });
  for (let length = 0; length < bytes.byteLength; length++) assert.throws(() => parseFrameContainer(bytes.slice(0, length)));
  for (const [offset, value] of [[0, 0], [4, 2], [8, 100], [15, 0], [19, 0xffffffff], [23, 0x7fc00000], [23, 0xbf800000]]) {
    const bad = bytes.slice(0); new DataView(bad).setUint32(offset, value, true);
    assert.throws(() => parseFrameContainer(bad));
  }
  assert.throws(() => parseFrameContainer(new Uint8Array([...new Uint8Array(bytes), 0]).buffer));
});

test('depth round trip, lateral parallax, sky and orthographic projection', () => {
  const c = renderedFrameCamera({ position: [10, 64, -5], forward: [0.2, -0.1, -1], roll_deg: 17, fov_deg: 70, width: 800, height: 450 });
  const moved = { ...c, position: add3(c.position, scale3(c.right, 2)) };
  for (const uv of [[0.1, 0.2], [0.5, 0.5], [0.8, 0.9]]) {
    const p = unprojectDepthSample(uv, 10, c);
    const same = projectDepthSample(p, c), shift = projectDepthSample(p, moved);
    assert.ok(Math.hypot(same[0] - uv[0], same[1] - uv[1]) < 1e-12);
    assert.ok(Math.abs(shift[0] - uv[0] + 2 / (20 * Math.tan(70 * Math.PI / 360) * c.aspect)) < 1e-12);
    const sky = unprojectDepthSample(uv, 0, c);
    assert.equal(sky[3], 0);
    assert.deepEqual(projectDepthSample(sky, moved), projectDepthSample(sky, c));
    const ortho = { ...moved, ortho: true, orthoHalfHeight: 10 };
    assert.ok(projectDepthSample(p, ortho).every(Number.isFinite));
    assert.equal(projectDepthSample(sky, ortho), null);
  }
});

test('depth discontinuities reject mixed sky and large jumps', () => {
  for (const values of [[0,0,0,1], [10,10,10,12]]) assert.equal(depthQuadDiscontinuous(values), true);
  for (const values of [[0,0,0,0], [10,10,10,11], [1,1,1,1.5]]) assert.equal(depthQuadDiscontinuous(values), false);
});

test('only viewport frame requests ask for depth', () => {
  const sample = { replay_ms: 0, pose: { position: [0,0,0], rotation: [0,0,0,1], fov_deg: 70 } };
  assert.equal(frameRequestBody(sample, { target: 'viewport' }).depth, true);
  assert.equal('depth' in frameRequestBody(sample, { target: 'camera' }), false);
  assert.equal('depth' in frameRequestBody(sample), false);
});
