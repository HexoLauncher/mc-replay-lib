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
    assert.equal('shader_pack' in body, false);
    assert.equal(frameRequestBody(sample, {}, { shaderPack: 'BSL.zip' }).shader_pack, 'BSL.zip');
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

test('rendered shading shares the single client between viewport backdrop and camera panel', async () => {
  const { createPreview, canShareCameraFrame, frameRequestBody } = await import('../src/lib/state/preview-controller.js');
  const { createHttpBackend } = await import('../src/lib/backend.js');
  const originalFetch = globalThis.fetch;
  const originalDecode = globalThis.createImageBitmap;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(new Blob(['frame']), { headers: { 'X-Render-Elapsed-Ms': '1' } });
  };
  globalThis.createImageBitmap = async () => ({ close() {}, width: 100, height: 100 });
  globalThis.URL.createObjectURL ??= () => 'blob:test';
  globalThis.URL.revokeObjectURL ??= () => {};
  const images = [], backdrops = [];
  const { requestPreview, resetPreview } = createPreview(createHttpBackend(''), { onImage: url => images.push(url) });
  const wait = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));
  const sample = { replay_ms: 1000, pose: { position: [0, 80, 0], rotation: fromYawPitchRoll(0, 0, 0), fov_deg: 70 } };
  const opts = (extra = {}, vp = {}) => ({
    camera: { aspect: 16 / 9 },
    viewport: { aspect: 2, overrideCameraPose: { position: [50, 90, 50], forward: [0, 0, -1], roll_deg: 0, fov_deg: 60 },
      onFrameBlob: f => backdrops.push(f), ...vp },
    ...extra,
  });
  try {
    resetPreview();
    // Idle: both targets render once each.
    requestPreview(sample, {}, true, opts({ priority: 'camera' }));
    await wait();
    assert.equal(requests.filter(r => r.depth).length, 1, 'one viewport frame');
    assert.equal(requests.filter(r => !r.depth).length, 1, 'one camera frame');
    assert.equal(images.filter(Boolean).length, 1, 'camera panel got a frame');
    assert.equal(backdrops.length, 1, 'viewport got a frame');

    // Same request again does not re-render anything.
    const count = requests.length;
    requestPreview(sample, {}, true, opts({ priority: 'camera' }));
    await wait();
    assert.equal(requests.length, count, 'no request storm for an unchanged state');

    // Orbit: viewport has priority and camera stays untouched (its key is unchanged).
    requestPreview(sample, {}, true, opts({ priority: 'viewport', interactive: true },
      { overrideCameraPose: { position: [60, 90, 50], forward: [0, 0, -1], roll_deg: 0, fov_deg: 60 } }));
    await wait(30);
    assert.ok(requests.slice(count).every(r => r.depth), 'only viewport frames while orbiting');
    await wait();
    assert.equal(requests.slice(count).filter(r => !r.depth).length, 0, 'camera not re-rendered after orbit');

    // Scrub: camera first, then viewport refreshed once when idle.
    const before = requests.length;
    requestPreview({ ...sample, replay_ms: 2500 }, {}, true, opts({ priority: 'camera' }));
    await wait();
    const added = requests.slice(before);
    assert.equal(added.length, 2);
    assert.ok(!added[0].depth && added[0].replay_ms === 2500, 'camera frame first');
    assert.ok(added[1].depth && added[1].replay_ms === 2500, 'viewport refreshed afterwards');

    // Playing: camera interactive, viewport deferred until playback settles.
    const beforePlay = requests.length;
    requestPreview({ ...sample, replay_ms: 3000 }, {}, true, opts({ priority: 'camera', interactive: true }));
    await wait(40);
    assert.ok(requests.slice(beforePlay).every(r => !r.depth), 'only camera frames while playing');
    await wait();
    assert.ok(requests.slice(beforePlay).some(r => r.depth), 'viewport caught up after idle');

    // Camera view: one frame feeds both.
    const pose = frameRequestBody(sample, { target: 'camera' });
    const shareOpts = opts({ priority: 'camera' }, {
      shared: true,
      overrideCameraPose: { position: pose.position, forward: pose.forward, roll_deg: pose.roll_deg, fov_deg: pose.fov_deg },
    });
    const beforeShare = requests.length, imagesBefore = images.length, backdropsBefore = backdrops.length;
    requestPreview({ ...sample, replay_ms: 4000 }, {}, true, shareOpts);
    await wait();
    assert.equal(requests.length - beforeShare, 1, 'camera view needs a single frame');
    assert.ok(images.length > imagesBefore && backdrops.length > backdropsBefore, 'both consumers fed');
  } finally {
    resetPreview();
    globalThis.fetch = originalFetch;
    globalThis.createImageBitmap = originalDecode;
  }
  const cam = frameRequestBody(sample, { target: 'camera' });
  const vpWide = frameRequestBody(sample, { target: 'viewport', aspect: 2 });
  const vpNarrow = frameRequestBody(sample, { target: 'viewport', aspect: 1 });
  assert.ok(canShareCameraFrame(vpWide, cam));
  assert.ok(!canShareCameraFrame(vpNarrow, cam), 'narrower viewport cannot feed a 16:9 panel');
  assert.ok(!canShareCameraFrame({ ...vpWide, fov_deg: 50 }, cam));
});
