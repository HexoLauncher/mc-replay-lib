import { test } from 'vitest';
import assert from 'node:assert/strict';
import { fromYawPitchRoll } from '../src/lib/core/model.js';
import { renderedFrameCamera, reprojectBackdropUV } from '../src/lib/rendering/viewport3d.js';
import { add3, scale3, sub3, dot3, buildViewCamera } from '../src/lib/core/math3d.js';

test('reprojection preserves world texels for rotation, roll, FOV and translation on the proxy plane', () => {
  const captured = renderedFrameCamera({ position: [10, 20, 30], forward: [0, 0, -1], roll_deg: 23,
    fov_deg: 70, width: 904, height: 450 });
  const project = (point, cam, aspect) => {
    const p = sub3(point, cam.position), z = dot3(p, cam.forward);
    const h = cam.ortho ? cam.orthoHalfHeight : z * Math.tan(cam.fovDeg * Math.PI / 360);
    return [0.5 + dot3(p, cam.right) / (2 * h * aspect), 0.5 + dot3(p, cam.up) / (2 * h)];
  };
  for (const translated of [false, true]) for (const ortho of [false, true]) {
    const current = buildViewCamera({ position: translated ? [13, 22, 34] : captured.position,
      rotation: fromYawPitchRoll(12, -8, -16), fovDeg: 55, ortho, orthoHalfHeight: 18 });
    for (const x of [-9, 0, 9]) for (const y of [-7, 0, 7]) {
      const point = add3(add3(add3(captured.position, scale3(captured.forward, 40)), scale3(captured.right, x)), scale3(captured.up, y));
      const expected = project(point, captured, captured.aspect);
      const actual = reprojectBackdropUV(project(point, current, 1.4), current, captured, 40, 1.4);
      assert.ok(actual && Math.hypot(actual[0] - expected[0], actual[1] - expected[1]) < 1e-12);
    }
  }
  const reverse = buildViewCamera({ position: captured.position, rotation: fromYawPitchRoll(180, 0, 0) });
  assert.equal(reprojectBackdropUV([0.5, 0.5], reverse, captured, 40, 1.4), null);
});

test('pure rotation reprojection is independent of proxy depth', () => {
  const captured = renderedFrameCamera({ position: [0, 0, 0], forward: [0, 0, -1], fov_deg: 70, width: 800, height: 450 });
  const current = buildViewCamera({ position: [0, 0, 0], rotation: fromYawPitchRoll(20, 10, 30) });
  const near = reprojectBackdropUV([0.3, 0.6], current, captured, 1, 16 / 9);
  const far = reprojectBackdropUV([0.3, 0.6], current, captured, 1000, 16 / 9);
  assert.ok(Math.hypot(near[0] - far[0], near[1] - far[1]) < 1e-12);
});

test('client preview requests the newest pose only, at reduced size while interacting', async () => {
  const { createPreview, frameRequestBody } = await import('../src/lib/state/preview-controller.js');
  const requests = [];
  const originalFetch = globalThis.fetch;
  const originalDecode = globalThis.createImageBitmap;
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return new Response(new Blob(['frame']), { headers: { 'X-Render-Elapsed-Ms': '12' } });
  };
  const { createHttpBackend } = await import('../src/lib/backend.js');
  const { requestPreview, resetPreview } = createPreview(createHttpBackend(''));
  globalThis.URL.createObjectURL ??= () => 'blob:test';
  globalThis.URL.revokeObjectURL ??= () => {};
  const wait = () => new Promise(resolve => setTimeout(resolve, 75));
  const sample = { replay_ms: 1000.4, pose: { position: [0, 80, 0], rotation: fromYawPitchRoll(0, 0, 0), fov_deg: 70 } };
  try {
    resetPreview();
    requestPreview(sample, {}, true);
    requestPreview({ ...sample, replay_ms: 2000 }, {}, true);
    await wait();
    assert.equal(requests.length, 1, 'queued requests collapse to the newest');
    assert.equal(requests[0].url, '/api/replay/frame');
    assert.equal(requests[0].body.replay_ms, 2000);
    assert.equal(requests[0].body.height, 450);
    assert.ok(!('pack' in requests[0].body) && !('center_x' in requests[0].body));

    requestPreview(sample, {}, true, { interactive: true, overrideCameraPose: { position: [160, 80, -160], forward: [0, 0, -1] } });
    await wait();
    assert.equal(requests.at(-1).body.height, 225);
    assert.deepEqual(requests.at(-1).body.position, [160, 80, -160]);
    await wait();
    assert.equal(requests.at(-1).body.height, 450, 'settles to full size after interaction');

    const body = frameRequestBody(sample, { aspect: 2 });
    assert.equal(body.width, 904);
    assert.equal(body.replay_ms, 1000);

    let delivered;
    const bitmap = { close() {} };
    globalThis.createImageBitmap = async () => bitmap;
    requestPreview(sample, {}, true, { target: 'viewport', proxyDepth: 37, onFrameBlob(frame) { delivered = frame; } });
    await wait();
    assert.equal(delivered.bitmap, bitmap);
    assert.deepEqual(delivered.pose, requests.at(-1).body, 'frame carries the captured request, not the latest view');
    assert.equal(delivered.proxyDepth, 37);

    let finishDecode, closed = 0;
    globalThis.createImageBitmap = () => new Promise(resolve => { finishDecode = resolve; });
    requestPreview({ ...sample, replay_ms: 3000 }, {}, true, { target: 'viewport', onFrameBlob(frame) { if (frame) assert.fail('stale decode delivered'); } });
    await wait();
    resetPreview();
    finishDecode({ close() { closed++; } });
    await wait();
    assert.equal(closed, 1, 'reset releases an in-flight decoded bitmap');
  } finally {
    resetPreview();
    globalThis.fetch = originalFetch;
    globalThis.createImageBitmap = originalDecode;
  }
});

test('503 starting frame response reports calm starting status instead of error', async () => {
  const { createPreview } = await import('../src/lib/state/preview-controller.js');
  const { createHttpBackend } = await import('../src/lib/backend.js');
  const originalFetch = globalThis.fetch;
  const statuses = [];
  globalThis.fetch = async () => new Response(
    JSON.stringify({ ok: false, starting: true, progress: '正在啟動 Minecraft 26.1.2…', error: '預覽客戶端啟動中…' }),
    { status: 503, headers: { 'Content-Type': 'application/json' } },
  );
  const { requestPreview, resetPreview } = createPreview(createHttpBackend(''), {
    onStatus: (text, state) => statuses.push({ text, state }),
  });
  const sample = { replay_ms: 0, pose: { position: [0, 80, 0], rotation: fromYawPitchRoll(0, 0, 0), fov_deg: 70 } };
  try {
    requestPreview(sample, {}, true);
    await new Promise(resolve => setTimeout(resolve, 75));
    assert.deepEqual(statuses.at(-1), { text: '正在啟動 Minecraft 26.1.2…', state: 'starting' });
  } finally {
    resetPreview();
    globalThis.fetch = originalFetch;
  }
});
