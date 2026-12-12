import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createViewport } from '../src/lib/rendering/viewport3d.js';
import { createTimelineAndCurveEditors } from '../src/lib/rendering/editors2d.js';
import { cameraBasis, clone, fromYawPitchRoll, toYawPitchRoll, validateTrack } from '../src/lib/core/model.js';

function makeMockEnv() {
  const windowListeners = new Map();
  const resizeCallbacks = [];

  globalThis.window = {
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    dispatch(type, event) {
      for (const fn of windowListeners.get(type) ?? []) fn(event);
    },
  };
  globalThis.document = {
    activeElement: null,
    pointerLockElement: null,
    querySelector: () => null,
    exitPointerLock() {},
  };
  globalThis.performance = globalThis.performance ?? { now: () => Date.now() };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; resizeCallbacks.push(cb); }
    observe() {}
  };

  function makeCanvas(w, h) {
    const calls = [];
    let rect = { left: 0, top: 0, width: w, height: h };
    const listeners = new Map();
    const ctx2d = {
      calls,
      transforms: [],
      arcs: [],
      setTransform(...args) { this.transforms.push(args); },
      clearRect() {},
      fillRect() {},
      strokeRect() {},
      beginPath() {},
      closePath() {},
      moveTo(x, y) { calls.push(['M', x, y]); },
      lineTo(x, y) { calls.push(['L', x, y]); },
      arc(x, y, r) { this.arcs.push([x, y, r]); },
      roundRect() {},
      rect() {},
      clip() {},
      save() {},
      restore() {},
      fill() {},
      stroke() {},
      setLineDash() {},
      fillText() {},
      measureText: t => ({ width: String(t).length * 6.5 }),
    };
    const wrapper = {
      get clientWidth() { return rect.width; },
      get clientHeight() { return rect.height; },
      getBoundingClientRect: () => ({ ...rect }),
      matches: sel => sel === ':hover',
      focus() {},
    };
    const canvas = {
      width: 300,
      height: 150,
      style: {},
      parentElement: wrapper,
      getContext: kind => (kind === '2d' ? ctx2d : null), // tests software 3D + 2D HUD & editors!
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, ev) {
        const event = { preventDefault() {}, stopPropagation() {}, target: canvas, ...ev };
        for (const fn of listeners.get(type) ?? []) fn(event);
      },
      focus() { globalThis.document.activeElement = canvas; },
      setPointerCapture() {},
      setSize(nw, nh) {
        rect = { left: 0, top: 0, width: nw, height: nh };
        for (const cb of resizeCallbacks) cb();
      },
      ctx2d,
    };
    return canvas;
  }

  return { makeCanvas, window: globalThis.window };
}

test('Rendered redraws and navigation notifications coalesce into one animation frame', () => {
  const env = makeMockEnv();
  const frames = [];
  globalThis.requestAnimationFrame = cb => { frames.push(cb); return frames.length; };
  let notifications = 0;
  const canvas = env.makeCanvas(800, 450), hud = env.makeCanvas(800, 450);
  hud.parentElement = canvas.parentElement;
  const vp = createViewport(canvas, hud, { onViewStateChange() { notifications++; } });
  vp.setShadingMode('rendered');
  for (let i = 0; i < 100; i++) vp.render();
  assert.equal(frames.length, 1);
  assert.equal(notifications, 0);
  frames.shift()(performance.now());
  assert.equal(notifications, 1);
  assert.equal(vp.getRenderTimings().length, 1);
  assert.equal(frames.length, 0, 'notification must not schedule an endless redraw loop');
});

test('3D Viewport, Timeline, and Curve Editor resize 1:1 with DPR and support Blender modal workflows', () => {
  const env = makeMockEnv();
  globalThis.devicePixelRatio = 1.5;

  const vpCanvas = env.makeCanvas(920, 520);
  const hudCanvas = env.makeCanvas(920, 520);
  hudCanvas.parentElement = vpCanvas.parentElement;

  const tlCanvas = env.makeCanvas(1180, 146);
  const cvCanvas = env.makeCanvas(1180, 244);

  let track = {
    keyframes: [
      { output_ms: 0, replay_ms: 1000, pose: { position: [-56, 95, -16], rotation: fromYawPitchRoll(0, 30, 0), fov_deg: 60 } },
      { output_ms: 6000, replay_ms: 4500, pose: { position: [-40, 91, -19], rotation: fromYawPitchRoll(15, 25, 0), fov_deg: 55 } },
      { output_ms: 12000, replay_ms: 8500, pose: { position: [-48, 90, -24], rotation: fromYawPitchRoll(-10, 20, 0), fov_deg: 50 } },
    ],
  };
  let selected = 1;
  let selectedSet = new Set([1]);
  let playhead = 6000;

  const vp = createViewport(vpCanvas, hudCanvas, {
    select(i) { selected = i; selectedSet = new Set([i]); },
    begin: () => clone(track),
    restoreWorkingTrack(snap) { track = clone(snap); return track; },
    moveSelected3D(nextPos) { track.keyframes[selected].pose.position = [...nextPos]; },
    rotateSelected3D(y, p, r) { track.keyframes[selected].pose.rotation = fromYawPitchRoll(y, p, r); },
    editCameraPose(pos, yaw, pitch, roll) {
      track.keyframes[selected].pose.position = [...pos];
      const curR = roll ?? toYawPitchRoll(track.keyframes[selected].pose.rotation)[2];
      track.keyframes[selected].pose.rotation = fromYawPitchRoll(yaw, pitch, curR);
    },
    finish(before, cancel) { if (cancel) track = clone(before); validateTrack(track); },
  });

  const ed2d = createTimelineAndCurveEditors({
    timelineCanvas: tlCanvas,
    curveCanvas: cvCanvas,
    callbacks: {
      beginEdit: () => clone(track),
      restoreWorkingTrack(snap) { track = clone(snap); return track; },
      snapTime: ms => Math.round(ms / 50) * 50,
      snapDelta: ms => Math.round(ms / 50) * 50,
      scrubPlayhead(ms) { playhead = ms; },
      finishEdit(before, cancel) { if (cancel) track = clone(before); validateTrack(track); },
    },
  });

  const syncAll = () => {
    vp.update({ track, selected, selectedSet, playhead, terrain: null, entities: [], trajectories: [], markers: [] });
    ed2d.update({
      track, selected, selectedSet, playhead, replayDurationMs: 12000, replaySummary: null,
      markers: [], activeChannel: 'y', visibleChannels: new Set(['x', 'y', 'z']), normalize: true,
    });
  };
  syncAll();

  // 1. Verify exact HiDPI 1.5x backing buffers (zero stretching/compression!)
  assert.equal(vpCanvas.width, Math.round(920 * 1.5));
  assert.equal(vpCanvas.height, Math.round(520 * 1.5));
  assert.equal(tlCanvas.width, Math.round(1180 * 1.5));
  assert.equal(tlCanvas.height, Math.round(146 * 1.5));
  assert.equal(cvCanvas.width, Math.round(1180 * 1.5));
  assert.equal(cvCanvas.height, Math.round(244 * 1.5));

  // Verify ResizeObserver shrinks cleanly without CSS feedback distortion
  tlCanvas.setSize(680, 146);
  cvCanvas.setSize(680, 244);
  vpCanvas.setSize(540, 380);
  assert.equal(tlCanvas.width, Math.round(680 * 1.5));
  assert.equal(cvCanvas.width, Math.round(680 * 1.5));
  assert.equal(vpCanvas.width, Math.round(540 * 1.5));
  assert.equal(vpCanvas.height, Math.round(380 * 1.5));

  // 2. Test Blender G -> Y -> 12.5 -> Enter (3D Vertical Height placement!)
  vpCanvas.focus();
  const origPos = [...track.keyframes[1].pose.position];
  env.window.dispatch('keydown', { key: 'g', code: 'KeyG', preventDefault() {}, target: vpCanvas });
  env.window.dispatch('keydown', { key: 'y', code: 'KeyY', shiftKey: false, preventDefault() {}, target: vpCanvas });
  for (const ch of ['1', '2', '.', '5']) {
    env.window.dispatch('keydown', { key: ch, code: `Digit${ch}`, preventDefault() {}, target: vpCanvas });
  }
  env.window.dispatch('keydown', { key: 'Enter', code: 'Enter', preventDefault() {}, target: vpCanvas });
  assert.ok(Math.abs(track.keyframes[1].pose.position[0] - origPos[0]) < 1e-6);
  assert.ok(Math.abs(track.keyframes[1].pose.position[1] - (origPos[1] + 12.5)) < 1e-6);
  assert.ok(Math.abs(track.keyframes[1].pose.position[2] - origPos[2]) < 1e-6);

  // 3. Test Blender G -> X -> Escape cancels cleanly!
  syncAll();
  env.window.dispatch('keydown', { key: 'g', code: 'KeyG', preventDefault() {}, target: vpCanvas });
  env.window.dispatch('keydown', { key: 'x', code: 'KeyX', shiftKey: false, preventDefault() {}, target: vpCanvas });
  env.window.dispatch('keydown', { key: '9', code: 'Digit9', preventDefault() {}, target: vpCanvas });
  assert.ok(Math.abs(track.keyframes[1].pose.position[0] - (origPos[0] + 9)) < 1e-6);
  env.window.dispatch('keydown', { key: 'Escape', code: 'Escape', preventDefault() {}, target: vpCanvas });
  assert.ok(Math.abs(track.keyframes[1].pose.position[0] - origPos[0]) < 1e-6);

  // 4. Gimbal: Z is the Roll ring; typed degrees are the change of that one angle (heading and pitch stay).
  syncAll();
  const anglesBeforeRoll = toYawPitchRoll(track.keyframes[1].pose.rotation);
  env.window.dispatch('keydown', { key: 'r', code: 'KeyR', preventDefault() {}, target: vpCanvas });
  env.window.dispatch('keydown', { key: 'z', code: 'KeyZ', preventDefault() {}, target: vpCanvas });
  env.window.dispatch('keydown', { key: '2', code: 'Digit2', preventDefault() {}, target: vpCanvas });
  env.window.dispatch('keydown', { key: '2', code: 'Digit2', preventDefault() {}, target: vpCanvas });
  env.window.dispatch('keydown', { key: 'Enter', code: 'Enter', preventDefault() {}, target: vpCanvas });
  const [rollYaw, rollPitch, newRoll] = toYawPitchRoll(track.keyframes[1].pose.rotation);
  assert.ok(Math.abs(newRoll - 22) < 1e-4);
  assert.ok(Math.abs(rollYaw - anglesBeforeRoll[0]) < 1e-4 && Math.abs(rollPitch - anglesBeforeRoll[1]) < 1e-4);
  track.keyframes[1].pose.rotation = fromYawPitchRoll(15, 25, 0);

  // World Y turns every basis vector around Y; it must not act as local Y.
  syncAll();
  const beforeWorld = cameraBasis(track.keyframes[1].pose.rotation);
  const beforeWorldRotation = [...track.keyframes[1].pose.rotation];
  const key = value => env.window.dispatch('keydown', { key: value, preventDefault() {}, target: vpCanvas });
  key('r'); key('y'); key('9'); key('0');
  const afterWorld = cameraBasis(track.keyframes[1].pose.rotation);
  for (const name of ['right', 'up', 'forward']) {
    const [x, y, z] = beforeWorld[name];
    [z, y, -x].forEach((v, i) => assert.ok(Math.abs(afterWorld[name][i] - v) < 1e-6));
  }
  key('Escape');
  assert.deepEqual(track.keyframes[1].pose.rotation, beforeWorldRotation);
  syncAll();
  vp.setCameraView(true);
  vp.update({ showGizmo: false });
  vp.setTransformMode('rotate');
  assert.equal(vp.getViewState().transformMode, 'rotate');
  assert.equal(vp.getViewState().viewMode, 'orbit');
  assert.deepEqual(track.keyframes[1].pose.rotation, beforeWorldRotation);
  vp.setTransformMode('move');

  // 5. Test Ctrl+Alt+0 (Align Active Camera to View) & Camera View (0) + Lock Camera to View MMB Orbit!
  vp.snapAxisView('+X'); // Right view
  vp.toggleOrtho(); // Perspective
  vp.alignActiveCameraToView();
  assert.equal(vp.getViewState().viewMode, 'camera');
  const posBeforeOrbit = [...track.keyframes[1].pose.position];
  vpCanvas.dispatch('pointerdown', { button: 1, clientX: 200, clientY: 200 });
  env.window.dispatch('pointermove', { clientX: 260, clientY: 180, buttons: 4, target: vpCanvas });
  env.window.dispatch('pointerup', {});
  assert.notDeepEqual(track.keyframes[1].pose.position, posBeforeOrbit);
  validateTrack(track);

  // 6. Z toggles Blender viewport shading between Solid and Rendered (real client frames)
  assert.equal(vp.getViewState().shadingMode, 'solid');
  env.window.dispatch('keydown', { key: 'z', code: 'KeyZ', preventDefault() {}, target: vpCanvas });
  assert.equal(vp.getViewState().shadingMode, 'rendered');
  env.window.dispatch('keydown', { key: 'z', code: 'KeyZ', preventDefault() {}, target: vpCanvas });
  assert.equal(vp.getViewState().shadingMode, 'solid');
});

test('source lane zooms with the timeline, source dots drag, and 3D keyframes drag', () => {
  const env = makeMockEnv();
  globalThis.devicePixelRatio = 1;
  const vpCanvas = env.makeCanvas(900, 520);
  const hudCanvas = env.makeCanvas(900, 520);
  hudCanvas.parentElement = vpCanvas.parentElement;
  const tlCanvas = env.makeCanvas(1180, 146);
  const cvCanvas = env.makeCanvas(1180, 244);

  let track = {
    keyframes: [
      { output_ms: 0, replay_ms: 1000, pose: { position: [-56, 95, -16], rotation: fromYawPitchRoll(0, 30, 0), fov_deg: 60 } },
      { output_ms: 6000, replay_ms: 4500, pose: { position: [-40, 91, -19], rotation: fromYawPitchRoll(15, 25, 0), fov_deg: 55 } },
      { output_ms: 12000, replay_ms: 8500, pose: { position: [-20, 90, -44], rotation: fromYawPitchRoll(-10, 20, 0), fov_deg: 50 } },
    ],
  };
  let selected = 0;
  let selectedSet = new Set([0]);
  const syncAll = () => {
    vp.update({ track, selected, selectedSet, playhead: 0, terrain: null, entities: [], trajectories: [], markers: [] });
    ed2d.update({ track, selected, selectedSet, playhead: 0, replayDurationMs: 60000, replaySummary: null, markers: [] });
  };
  const vp = createViewport(vpCanvas, hudCanvas, {
    select(i) { selected = i; selectedSet = new Set([i]); syncAll(); },
    begin: () => clone(track),
    restoreWorkingTrack(snap) { track = clone(snap); return track; },
    moveSelected3D(nextPos) { track.keyframes[selected].pose.position = [...nextPos]; },
    finish(before, cancel) { if (cancel) track = clone(before); validateTrack(track); syncAll(); },
  });
  const ed2d = createTimelineAndCurveEditors({
    timelineCanvas: tlCanvas,
    curveCanvas: cvCanvas,
    callbacks: {
      selectKey(i) { selected = i; selectedSet = new Set([i]); syncAll(); },
      beginEdit: () => clone(track),
      restoreWorkingTrack(snap) { track = clone(snap); return track; },
      onTrackMutatedLive() { syncAll(); },
      snapTime: ms => Math.round(ms / 50) * 50,
      finishEdit(before, cancel) { if (cancel) track = clone(before); validateTrack(track); syncAll(); },
    },
  });
  syncAll();

  // Source dots are the timeline's only arcs here: one per keyframe, in key order.
  const sourceDots = () => {
    tlCanvas.ctx2d.arcs.length = 0;
    ed2d.renderAll();
    return tlCanvas.ctx2d.arcs.slice(0, 3);
  };
  const before = sourceDots();
  const gapBefore = before[1][0] - before[0][0];

  // Zooming the timeline in also zooms the source lane.
  for (let i = 0; i < 5; i++) tlCanvas.dispatch('wheel', { deltaY: -100, clientX: before[0][0], clientY: 40 });
  const zoomed = sourceDots();
  assert.ok(zoomed[1][0] - zoomed[0][0] > gapBefore * 1.8, `gap ${gapBefore} -> ${zoomed[1][0] - zoomed[0][0]}`);
  // Home frames both lanes again.
  ed2d.frameAll(false);
  assert.ok(Math.abs(sourceDots()[1][0] - before[1][0]) < 1e-6);

  // Dragging a source dot changes that keyframe's recording time (snapped to ticks).
  const [dx, dy] = sourceDots()[1];
  tlCanvas.dispatch('pointerdown', { button: 0, clientX: dx, clientY: dy });
  env.window.dispatch('pointermove', { clientX: dx + 80, clientY: dy });
  env.window.dispatch('pointerup', {});
  assert.ok(track.keyframes[1].replay_ms > 4500, `replay_ms ${track.keyframes[1].replay_ms}`);
  assert.equal(track.keyframes[1].replay_ms % 50, 0);
  assert.equal(track.keyframes[1].output_ms, 6000);
  // A click without moving changes nothing.
  const replayAfterDrag = track.keyframes[1].replay_ms;
  const [cx, cy] = sourceDots()[1];
  tlCanvas.dispatch('pointerdown', { button: 0, clientX: cx, clientY: cy });
  env.window.dispatch('pointerup', {});
  assert.equal(track.keyframes[1].replay_ms, replayAfterDrag);

  // 3D viewport: press on keyframe 2 and drag; it moves (keyframe 0 is selected, so
  // its gizmo is elsewhere).
  let found = null;
  for (let y = 4; y < 520 && !found; y += 3) {
    for (let x = 4; x < 900 && !found; x += 3) {
      env.window.dispatch('pointermove', { clientX: x, clientY: y, target: vpCanvas });
      if (vpCanvas.style.cursor !== 'pointer') continue;
      vpCanvas.dispatch('pointerdown', { button: 0, clientX: x, clientY: y });
      if (selected === 2) found = [x, y];
      else env.window.dispatch('pointerup', {});
    }
  }
  assert.ok(found, 'keyframe 2 is visible in the viewport');
  const start = [...track.keyframes[2].pose.position];
  env.window.dispatch('pointermove', { clientX: found[0] + 40, clientY: found[1] - 25, target: vpCanvas });
  env.window.dispatch('pointerup', {});
  assert.notDeepEqual(track.keyframes[2].pose.position, start);
  // A plain click selects without moving.
  const moved = [...track.keyframes[2].pose.position];
  vpCanvas.dispatch('pointerdown', { button: 0, clientX: found[0] + 40, clientY: found[1] - 25 });
  env.window.dispatch('pointerup', {});
  assert.deepEqual(track.keyframes[2].pose.position, moved);
});

function makeGizmoViewport(extra = {}) {
  const env = makeMockEnv();
  globalThis.devicePixelRatio = 1;
  const canvas = env.makeCanvas(900, 520), hud = env.makeCanvas(900, 520);
  hud.parentElement = canvas.parentElement;
  const ctx = {
    track: {
      keyframes: [
        { output_ms: 0, replay_ms: 0, pose: { position: [0, 70, 0], rotation: fromYawPitchRoll(35, -12, 6), fov_deg: 70 } },
        { output_ms: 6000, replay_ms: 6000, pose: { position: [20, 70, -20], rotation: fromYawPitchRoll(0, 0, 0), fov_deg: 70 } },
      ],
    },
    boxes: [{ id: 'b1', name: 'Box', min: [4, 60, 4], max: [13, 69, 13], enabled: true, from_ms: null, to_ms: null }],
    masks: { finished: [] },
    modalSeen: [],
  };
  const vp = createViewport(canvas, hud, {
    begin: () => clone(ctx.track),
    restoreWorkingTrack(snap) { ctx.track = clone(snap); },
    rotateSelectedQuaternion(q) { ctx.track.keyframes[0].pose.rotation = q; vp.update({ track: ctx.track }); },
    moveSelected3D(p) { ctx.track.keyframes[0].pose.position = [...p]; },
    finish(before, cancel) { if (cancel) ctx.track = clone(before); ctx.finished = cancel ? 'cancel' : 'commit'; },
    beginMaskEdit: () => clone(ctx.boxes),
    mutateMaskBoxLive(id, patch) { Object.assign(ctx.boxes.find(b => b.id === id), patch); vp.update({ maskSchedule: { mode: 'blacklist', boxes: ctx.boxes } }); },
    finishMaskEdit(before, cancel) { if (cancel) ctx.boxes = clone(before); ctx.masks.finished.push(cancel ? 'cancel' : 'commit'); vp.update({ maskSchedule: { mode: 'blacklist', boxes: ctx.boxes } }); },
    ...extra,
  });
  vp.update({
    track: ctx.track, selected: 0, selectedSet: new Set([0]), playhead: 0, terrain: null, entities: [], trajectories: [], markers: [],
    maskSchedule: { mode: 'blacklist', boxes: ctx.boxes }, selectedMaskId: null, selectionKind: 'keyframe', showMasks: true, showGizmo: true,
  }, true);
  return { env, canvas, vp, ctx };
}

test('rotate gimbal: dragging the Pitch ring changes only pitch, HUD shows absolute angles, cancel restores', () => {
  const { env, canvas, vp, ctx } = makeGizmoViewport();
  vp.setTransformMode('rotate');
  const start = toYawPitchRoll(ctx.track.keyframes[0].pose.rotation);
  const rings = vp.getHandleScreenPoints().rings;
  assert.deepEqual(Object.keys(rings).sort(), ['x', 'y', 'z']);
  // pick a pitch-ring vertex that is not close to the other rings and drag along the ring
  const others = [...rings.y, ...rings.z].filter(p => p.inFront);
  let best = null;
  for (let i = 2; i < rings.x.length - 3; i++) {
    const a = rings.x[i];
    if (!a.inFront || !rings.x[i + 2].inFront) continue;
    const clear = Math.min(...others.map(p => Math.hypot(p.x - a.x, p.y - a.y)));
    if (!best || clear > best.clear) best = { i, clear };
  }
  assert.ok(best.clear > 12, 'a free spot on the pitch ring must exist');
  const a = rings.x[best.i], b = rings.x[best.i + 2];
  canvas.dispatch('pointerdown', { button: 0, clientX: a.x, clientY: a.y, pointerId: 1 });
  env.window.dispatch('pointermove', { clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2, buttons: 1, pointerId: 1, target: canvas });
  env.window.dispatch('pointermove', { clientX: b.x, clientY: b.y, buttons: 1, pointerId: 1, target: canvas });
  const hud = vp.getViewState().modalText;
  const mid = toYawPitchRoll(ctx.track.keyframes[0].pose.rotation);
  assert.ok(Math.abs(mid[1] - start[1]) > 0.5, 'pitch must change');
  assert.ok(Math.abs(mid[0] - start[0]) < 1e-6 && Math.abs(mid[2] - start[2]) < 1e-6, 'yaw and roll must stay');
  assert.match(hud, /^旋轉 Yaw 35\.0° {2}Pitch /);
  assert.match(hud, /Roll 6\.0°/);
  assert.match(hud, /ΔPitch [+−]/);
  env.window.dispatch('keydown', { key: 'Escape', preventDefault() {}, target: canvas });
  assert.deepEqual(toYawPitchRoll(ctx.track.keyframes[0].pose.rotation).map(v => +v.toFixed(6)), start.map(v => +v.toFixed(6)));
  env.window.dispatch('pointerup', { pointerId: 1 });
});

test('rotate gimbal rings follow the camera yaw but not its pitch', () => {
  const { vp, ctx } = makeGizmoViewport();
  vp.setTransformMode('rotate');
  const ringShape = () => {
    const r = vp.getHandleScreenPoints().rings;
    return JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, pts]) => [k, pts.slice(0, 6).map(p => [Math.round(p.x), Math.round(p.y)])])));
  };
  const base = ringShape();
  ctx.track.keyframes[0].pose.rotation = fromYawPitchRoll(35, 40, 6);
  vp.update({ track: ctx.track });
  const pitched = JSON.parse(ringShape()), original = JSON.parse(base);
  assert.deepEqual(pitched.x, original.x, 'the pitch ring does not tilt with pitch');
  assert.deepEqual(pitched.y, original.y, 'the yaw ring is world Y');
  assert.notDeepEqual(pitched.z, original.z, 'the roll ring follows the forward axis');
  ctx.track.keyframes[0].pose.rotation = fromYawPitchRoll(120, -12, 6);
  vp.update({ track: ctx.track });
  assert.notDeepEqual(JSON.parse(ringShape()).x, original.x, 'the pitch ring tilts with the yaw');
});

test('rotate modal keyboard: Y/X/Z pick the gimbal rings, typed degrees change that angle only, pitch is clamped', () => {
  const { env, canvas, vp, ctx } = makeGizmoViewport();
  canvas.focus();
  const type = (...keys) => keys.forEach(key => env.window.dispatch('keydown', { key, preventDefault() {}, target: canvas }));
  const angles = () => toYawPitchRoll(ctx.track.keyframes[0].pose.rotation);
  type('r', 'x', '3', '0', 'Enter');
  assert.deepEqual(angles().map(v => +v.toFixed(4)), [35, 18, 6]);
  type('r', 'y', '2', '0');
  assert.match(vp.getViewState().modalText, /Yaw 55\.0° {2}Pitch 18\.0° {2}Roll 6\.0° · ΔYaw \+20\.0°/);
  type('Enter');
  assert.deepEqual(angles().map(v => +v.toFixed(4)), [55, 18, 6]);
  type('r', 'x', '9', '0', 'Enter');
  assert.equal(+angles()[1].toFixed(4), 89.5);
  type('r', 'x', 'x');
  assert.match(vp.getViewState().modalText, /視圖軸/);
  type('Escape');
});

test('mask box gizmo: G moves whole blocks along an axis, undo/cancel work, gizmo follows showGizmo', () => {
  const { env, canvas, vp, ctx } = makeGizmoViewport();
  assert.equal(vp.getHandleScreenPoints().maskGizmo, null, 'no mask gizmo while a keyframe is the selection');
  vp.update({ selectedMaskId: 'b1', selectionKind: 'mask' });
  const hp = vp.getHandleScreenPoints();
  assert.ok(hp.maskGizmo, 'mask gizmo visible for a selected box');
  assert.equal(hp.gizmo, null, 'the keyframe gizmo is hidden');
  assert.equal(Object.keys(hp.maskGizmo.planes).length, 3);
  assert.equal(hp.maskFaces.length, 6);
  canvas.focus();
  const type = (...keys) => keys.forEach(key => env.window.dispatch('keydown', { key, preventDefault() {}, target: canvas }));
  type('g', 'x', '3');
  assert.match(vp.getViewState().modalText, /移動遮罩盒/);
  assert.deepEqual(ctx.boxes[0].min, [7, 60, 4]);
  assert.deepEqual(ctx.boxes[0].max, [16, 69, 13]);
  type('Enter');
  assert.deepEqual(ctx.masks.finished, ['commit']);
  type('g', 'y', '-2', 'Escape');
  assert.deepEqual(ctx.boxes[0].min, [7, 60, 4]);
  assert.equal(ctx.masks.finished.at(-1), 'cancel');
  vp.update({ showGizmo: false });
  assert.equal(vp.getHandleScreenPoints().maskGizmo, null);
  vp.update({ showGizmo: true });
  assert.ok(vp.getHandleScreenPoints().maskGizmo);
});

test('mask box gizmo: dragging an arrow with the mouse moves the box by whole blocks and a missed mouse-up ends the drag', () => {
  const { env, canvas, vp, ctx } = makeGizmoViewport();
  vp.update({ selectedMaskId: 'b1', selectionKind: 'mask' });
  const g = vp.getHandleScreenPoints().maskGizmo;
  const from = { x: g.center.x + (g.axes.x.x - g.center.x) * 0.93, y: g.center.y + (g.axes.x.y - g.center.y) * 0.93 };
  canvas.dispatch('pointerdown', { button: 0, clientX: from.x, clientY: from.y, pointerId: 1 });
  assert.match(vp.getViewState().modalText, /X 軸/);
  env.window.dispatch('pointermove', { clientX: from.x + 40, clientY: from.y + (g.axes.x.y - g.center.y) * 40 / (g.axes.x.x - g.center.x), buttons: 1, pointerId: 1, target: canvas });
  const moved = ctx.boxes[0].min[0] - 4;
  assert.ok(Number.isInteger(moved) && moved !== 0, `moved by whole blocks (${moved})`);
  assert.equal(ctx.boxes[0].max[0] - ctx.boxes[0].min[0], 9, 'size unchanged');
  // The button was released over another window: the next move has no buttons and must end the drag.
  env.window.dispatch('pointermove', { clientX: from.x + 80, clientY: from.y, buttons: 0, pointerId: 1, target: canvas });
  assert.equal(vp.getViewState().modalText, '');
  assert.equal(vp.getViewState().interacting, false);
  assert.deepEqual(ctx.masks.finished, ['commit']);
  const after = [...ctx.boxes[0].min];
  env.window.dispatch('pointermove', { clientX: from.x + 120, clientY: from.y, buttons: 0, pointerId: 1, target: canvas });
  assert.deepEqual(ctx.boxes[0].min, after, 'a later hover must not drag the box');
});

test('a view orbit whose mouse-up was lost stops orbiting on the next move without buttons', () => {
  const { env, canvas, vp } = makeGizmoViewport();
  const cam = () => JSON.stringify(vp.getViewState().activeCamera.position.map(v => +v.toFixed(3)));
  canvas.dispatch('pointerdown', { button: 1, clientX: 300, clientY: 200, pointerId: 1 });
  env.window.dispatch('pointermove', { clientX: 340, clientY: 210, buttons: 4, pointerId: 1, target: canvas });
  const orbited = cam();
  assert.equal(vp.getViewState().interacting, true);
  env.window.dispatch('pointermove', { clientX: 400, clientY: 230, buttons: 0, pointerId: 1, target: canvas });
  assert.equal(vp.getViewState().interacting, false);
  assert.equal(cam(), orbited);
  env.window.dispatch('pointermove', { clientX: 460, clientY: 250, buttons: 0, pointerId: 1, target: canvas });
  assert.equal(cam(), orbited);
});
