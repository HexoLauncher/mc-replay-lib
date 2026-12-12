import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  GIZMO_PLANES, PITCH_LIMIT, angleDelta, applyGimbalDelta, formatAbsoluteAngles, formatDelta,
  gimbalFrame, gimbalRingPoints, maskBoxCenter, moveMaskBox, ringAngleToDelta,
} from '../src/lib/core/gimbal.js';
import { cameraBasis, fromYawPitchRoll, multiply, normalize, toYawPitchRoll } from '../src/lib/core/model.js';

const close = (a, b, eps = 1e-6, msg = '') => assert.ok(Math.abs(a - b) < eps, `${msg} ${a} vs ${b}`);
const closeVec = (a, b, eps = 1e-6) => a.forEach((v, i) => close(v, b[i], eps, `component ${i}:`));
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const axisAngle = (axis, deg) => {
  const h = deg * Math.PI / 360, s = Math.sin(h);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(h)];
};

test('yaw ring is always world Y; pitch ring axis is the yawed right axis and ignores pitch/roll', () => {
  for (const yaw of [0, 35, 90, -120, 179]) {
    for (const pitch of [0, -12, 40]) {
      const q = fromYawPitchRoll(yaw, pitch, 7);
      const frame = gimbalFrame(q);
      closeVec(frame.y.axis, [0, 1, 0]);
      const expectedRight = [Math.cos(yaw * Math.PI / 180), 0, -Math.sin(yaw * Math.PI / 180)];
      closeVec(frame.x.axis, expectedRight);
      closeVec(frame.z.axis, cameraBasis(q).forward);
      // the pitch ring plane is perpendicular to its axis, and the rings tilt with the yaw
      close(dot(frame.x.u, frame.x.axis), 0);
      close(dot(frame.x.v, frame.x.axis), 0);
    }
  }
  // the pitch ring visibly turns with the yaw
  const a = gimbalFrame(fromYawPitchRoll(0, 10, 0)).x.axis;
  const b = gimbalFrame(fromYawPitchRoll(90, 10, 0)).x.axis;
  assert.ok(Math.abs(dot(a, b)) < 1e-9);
  // and a pitch change alone does not move it
  closeVec(gimbalFrame(fromYawPitchRoll(35, -30, 0)).x.axis, gimbalFrame(fromYawPitchRoll(35, 50, 0)).x.axis);
});

test('ring points lie on a circle around the origin in the ring plane', () => {
  const q = fromYawPitchRoll(35, -12, 5);
  const frame = gimbalFrame(q);
  for (const id of ['x', 'y', 'z']) {
    const pts = gimbalRingPoints(frame, id, [10, 20, 30], 4);
    assert.equal(pts.length, 65);
    for (const p of pts) {
      const d = [p[0] - 10, p[1] - 20, p[2] - 30];
      close(Math.hypot(...d), 4, 1e-9);
      close(dot(d, frame[id].axis), 0, 1e-9);
    }
  }
});

test('dragging one ring changes exactly one angle', () => {
  const start = [35, -12, 8];
  for (const [ring, index] of [['y', 0], ['x', 1], ['z', 2]]) {
    const out = applyGimbalDelta(start, ring, 20);
    const got = toYawPitchRoll(out.rotation);
    got.forEach((v, i) => {
      if (i !== index) close(v, start[i], 1e-6, `${ring} ring leaked into angle ${i}:`);
    });
    close(out.angles[index] - start[index], 20, 1e-9);
    close(out.delta, 20, 1e-9);
  }
  const pitchOnly = applyGimbalDelta([35, -12, 0], 'x', 30);
  close(toYawPitchRoll(pitchOnly.rotation)[0], 35, 1e-6);
  close(toYawPitchRoll(pitchOnly.rotation)[1], 18, 1e-6);
  close(toYawPitchRoll(pitchOnly.rotation)[2], 0, 1e-6);
});

test('a right-handed turn about each ring axis matches the angle that ring controls', () => {
  const start = [35, -12, 8];
  const q0 = fromYawPitchRoll(...start);
  const frame = gimbalFrame(q0);
  for (const [ring, index] of [['y', 0], ['x', 1], ['z', 2]]) {
    const turn = 17;
    const turned = normalize(multiply(axisAngle(frame[ring].axis, turn), q0));
    const expected = applyGimbalDelta(start, ring, ringAngleToDelta(ring, turn));
    const a = toYawPitchRoll(turned), b = toYawPitchRoll(expected.rotation);
    closeVec(a, b, 1e-6);
    close(a[index], start[index] + ringAngleToDelta(ring, turn), 1e-6);
  }
});

test('pitch stays inside the +-89.5 clamp and reports the effective delta', () => {
  const out = applyGimbalDelta([0, 80, 0], 'x', 40);
  close(out.angles[1], PITCH_LIMIT);
  close(out.delta, PITCH_LIMIT - 80);
  const down = applyGimbalDelta([0, -80, 0], 'x', -40);
  close(down.angles[1], -PITCH_LIMIT);
  // yaw wraps instead of clamping
  close(applyGimbalDelta([170, 0, 0], 'y', 30).angles[0], -160);
});

test('HUD shows absolute angles and a signed delta', () => {
  assert.equal(formatAbsoluteAngles([35, -12, 0]), 'Yaw 35.0°  Pitch −12.0°  Roll 0.0°');
  assert.equal(formatDelta(5), '+5.0°');
  assert.equal(formatDelta(-5.04), '−5.0°');
  assert.equal(formatDelta(0), '0.0°');
  const next = applyGimbalDelta([35, -12, 0], 'x', 5);
  assert.equal(formatAbsoluteAngles(toYawPitchRoll(next.rotation)), 'Yaw 35.0°  Pitch −7.0°  Roll 0.0°');
  assert.deepEqual(angleDelta([170, 0, 0], [-170, 5, 0]).map(v => Math.round(v)), [20, 5, 0]);
});

test('mask box moves by whole blocks and keeps its size', () => {
  const box = { min: [10, 60, -4], max: [29, 69, 15] };
  assert.deepEqual(maskBoxCenter(box), [20, 65, 6]);
  const moved = moveMaskBox(box, [2.4, -0.6, 0.49]);
  assert.deepEqual(moved.step, [2, -1, 0]);
  assert.deepEqual(moved.min, [12, 59, -4]);
  assert.deepEqual(moved.max, [31, 68, 15]);
  assert.deepEqual(moveMaskBox(box, [0, 0, 0]).min, box.min);
  assert.equal(GIZMO_PLANES.length, 3);
});
