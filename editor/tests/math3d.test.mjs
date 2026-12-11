import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  buildViewCamera, closestAxisParamToRay, intersectRayPlane, orbitStateToCamera,
  projectPoint, screenRay, syncCanvasSize,
} from '../src/lib/core/math3d.js';
import {
  clone, fromYawPitchRoll, getChannelHandleValue, moveOutputKeys, scaleOutputKeys,
  setChannelHandle, setKeyTangentMode, validateTrack,
} from '../src/lib/core/model.js';

test('perspective and orthographic projections preserve 1:1 square aspect at any viewport shape', () => {
  for (const ortho of [false, true]) {
    for (const [W, H] of [[1600, 380], [420, 920], [1280, 720]]) {
      const cam = buildViewCamera({
        position: [0, 80, 20],
        rotation: fromYawPitchRoll(0, 0, 0), // looking toward -Z
        fovDeg: 60,
        ortho,
        orthoHalfHeight: 18,
      });
      const pCenter = projectPoint([0, 80, 0], cam, W, H);
      const pRight = projectPoint([5, 80, 0], cam, W, H);
      const pUp = projectPoint([0, 85, 0], cam, W, H);
      const dx = pRight.x - pCenter.x;
      const dy = pCenter.y - pUp.y;
      assert.ok(dx > 0 && dy > 0);
      assert.ok(Math.abs(dx - dy) < 1e-8, `expected 1:1 pixel ratio at ${W}x${H} (ortho=${ortho}), got dx=${dx}, dy=${dy}`);
    }
  }
});

test('screenRay unprojects accurately for 3D plane and Blender single-axis G+X/Y/Z constraints', () => {
  const cam = orbitStateToCamera({ target: [10, 70, -20], yaw: -35, pitch: 28, distance: 40, fovDeg: 55, ortho: false });
  const W = 1200, H = 700;

  // Project a known 3D point on Y=75 plane, then unproject via screenRay + intersectRayPlane
  const worldTarget = [14.5, 75, -16.25];
  const screen = projectPoint(worldTarget, cam, W, H);
  const ray = screenRay(screen.x, screen.y, cam, W, H);
  const hit = intersectRayPlane(ray, [0, 75, 0], [0, 1, 0]);
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(hit[i] - worldTarget[i]) < 1e-6);
  }

  // Test G -> Y vertical height axis constraint parameter recovery
  const origin = [10, 70, -20];
  const movedY = [10, 82.5, -20];
  const pMoved = projectPoint(movedY, cam, W, H);
  const rayMoved = screenRay(pMoved.x, pMoved.y, cam, W, H);
  const paramY = closestAxisParamToRay(origin, [0, 1, 0], rayMoved);
  assert.ok(Math.abs(paramY - 12.5) < 1e-5);
});

test('syncCanvasSize scales backing buffer by devicePixelRatio without distorting CSS size', () => {
  const prevDpr = globalThis.devicePixelRatio;
  globalThis.devicePixelRatio = 1.5;
  try {
    const fakeWrapper = { getBoundingClientRect: () => ({ width: 840, height: 244 }) };
    const fakeCanvas = { width: 300, height: 150, parentElement: fakeWrapper };
    const res = syncCanvasSize(fakeCanvas, fakeWrapper);
    assert.equal(res.width, 840);
    assert.equal(res.height, 244);
    assert.equal(fakeCanvas.width, 1260);
    assert.equal(fakeCanvas.height, 366);
    assert.equal(res.resized, true);
  } finally {
    globalThis.devicePixelRatio = prevDpr;
  }
});

test('multi-keyframe grab, timing scale, Auto Clamped and Aligned handles preserve valid tracks', () => {
  const base = {
    keyframes: [
      { output_ms: 0, replay_ms: 0, pose: { position: [0, 70, 0], rotation: [0, 0, 0, 1], fov_deg: 70 } },
      { output_ms: 4000, replay_ms: 4000, pose: { position: [10, 90, -5], rotation: [0, 0, 0, 1], fov_deg: 70 } },
      { output_ms: 8000, replay_ms: 8000, pose: { position: [20, 75, -10], rotation: [0, 0, 0, 1], fov_deg: 70 } },
    ],
  };

  // Auto Clamped at local Y peak (70 -> 90 -> 75) clamps Y tangent to flat (90) so it never overshoots!
  const t1 = clone(base);
  setKeyTangentMode(t1, 1, 'smooth');
  assert.equal(t1.keyframes[1].position_in[1], 90);
  assert.equal(t1.keyframes[1].position_out[1], 90);
  validateTrack(t1);

  // Aligned handle couples opposite handle collinearly
  setKeyTangentMode(t1, 1, 'aligned');
  setChannelHandle(t1, 1, 'out', 'x', 5000, 16, true);
  const inVal = getChannelHandleValue(t1, 0, 1, 'in', 'x');
  assert.ok(inVal < 10, `expected opposite 'in' handle to tilt down collinearly (< 10), got ${inVal}`);
  validateTrack(t1);

  // Multi-keyframe move & scale
  const t2 = clone(base);
  moveOutputKeys(t2, [1, 2], 1000);
  assert.equal(t2.keyframes[1].output_ms, 5000);
  assert.equal(t2.keyframes[2].output_ms, 9000);
  scaleOutputKeys(t2, [1, 2], 0.5, 1000);
  assert.equal(t2.keyframes[1].output_ms, 3000);
  assert.equal(t2.keyframes[2].output_ms, 5000);
  validateTrack(t2);
});
