import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  SHOTS, autoFollowPlan, bakeFollow, cameraBlocked, followRange, followReplaySpan, normalizePlan,
  occupancyBoxes, occupancyGrid, planFollow, poseOnPath, preparePath, sightBlocked, smoothedPose,
} from '../src/lib/core/follow.js';
import { forward, fromMinecraftAngles, getKeyTangentMode, sampleTrack } from '../src/lib/core/model.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
const deg = r => r * 180 / Math.PI;

function key(output_ms, replay_ms, x = 0) {
  return { output_ms, replay_ms, pose: { position: [x, 80, 0], rotation: fromMinecraftAngles(0, 0, 0), fov_deg: 60 } };
}

/** `[t, x, y, z, yaw, pitch]` samples every 50 ms from a function of recording time. */
function pathOf(fn, endMs, startMs = 0) {
  return preparePath(Array.from({ length: Math.floor((endMs - startMs) / 50) + 1 }, (_, i) => {
    const t = startMs + i * 50;
    return [t, ...fn(t)];
  }));
}

// Walks +x at 4 blocks/s from 1 s to 11 s, looking around (yaw wraps through 360).
const walk = pathOf(t => [Math.max(0, t - 1000) / 250, 64, 0, (350 + t * 0.002) % 360, 5], 11000, 1000);

/** A bake over `seconds` of output that plays the same span of the recording. */
function plan(path, seconds, options = {}) {
  const track = { keyframes: [key(0, path[0][0]), key(seconds * 1000, path[0][0] + seconds * 1000)] };
  return planFollow(track, 0, seconds * 1000, path, options);
}

/** Angle in degrees between the camera's view and the direction to `point`. */
function offAxis(pose, point) {
  const want = sub(point, pose.position);
  const yaw = pose.yaw * Math.PI / 180, pitch = pose.pitch * Math.PI / 180;
  const look = [-Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
  return deg(Math.acos(Math.min(1, dot(look, want) / Math.hypot(...want))));
}

/** Solid wall planes (value 1) in a grid box. */
function wallGrid(min, max, solid) {
  const size = [0, 1, 2].map(k => max[k] - min[k] + 1);
  const data = new Uint8Array(size[0] * size[1] * size[2]);
  for (let y = 0; y < size[1]; y++) for (let z = 0; z < size[2]; z++) for (let x = 0; x < size[0]; x++) {
    if (solid(x + min[0], y + min[1], z + min[2])) data[x + size[0] * (z + size[2] * y)] = 1;
  }
  return occupancyGrid([{ min, size, data }]);
}

test('paths interpolate, keep yaw continuous across 360, and hold their ends', () => {
  assert.ok(walk.every((p, i) => i === 0 || Math.abs(p[4] - walk[i - 1][4]) < 1));
  near(poseOnPath(walk, 3025).position[0], 8.1);
  near(poseOnPath(walk, 0).position[0], 0);
  near(poseOnPath(walk, 99999).position[0], 40);
  near(smoothedPose(walk, 3025, 200).position[0], 8.1);
});

test('a gap in the recorded path holds the player still instead of gliding across it', () => {
  const path = preparePath([[0, 0, 64, 0, 0, 0], [1000, 0, 64, 0, 0, 0], [5000, 20, 64, 0, 0, 0]]);
  near(poseOnPath(path, 3000).position[0], 0);
  near(poseOnPath(path, 4900).position[0], 0, 1e-9);
  near(poseOnPath(path, 5000).position[0], 20);
});

test('plans start at 0, keep known shots only and drop repeats', () => {
  assert.deepEqual(normalizePlan([{ at: 3, shot: 'side' }, { at: 1, shot: 'chase' }, { at: 2, shot: 'nope' }, { at: 4, shot: 'side' }], 10),
    [{ at: 0, shot: 'chase' }, { at: 3, shot: 'side' }]);
  assert.deepEqual(normalizePlan([], 10), [{ at: 0, shot: 'chase' }]);
  for (const shot of Object.keys(SHOTS)) assert.ok(SHOTS[shot].label && SHOTS[shot].hint);
});

test('auto plan: chase while moving, close/orbit when idle, fly-in and reveal on long clips', () => {
  // 0-8 s walk, 8-20 s stand still, 20-30 s walk.
  const x = t => (t < 8000 ? t / 250 : t < 20000 ? 32 : 32 + (t - 20000) / 250);
  const path = pathOf(t => [x(t), 64, 0, 270, 0], 30000);
  const { plan: auto } = plan(path, 30);
  assert.equal(auto[0].shot, 'flyin');
  assert.equal(auto.at(-1).shot, 'reveal');
  assert.ok(auto.at(-1).at >= 22 && auto.at(-1).at <= 24);
  const during = t => [...auto].reverse().find(p => p.at <= t).shot;
  assert.equal(during(5), 'chase');
  assert.ok(['close', 'orbit'].includes(during(12)));

  const { subject } = plan(path, 30);
  const plain = autoFollowPlan(subject, { opening: false, ending: false, allowed: ['chase', 'side'] });
  assert.ok(plain.every(p => ['chase', 'side'].includes(p.shot)), JSON.stringify(plain));
  // Short clips get no fly-in or reveal.
  assert.ok(plan(walk, 8).plan.every(p => p.shot !== 'flyin' && p.shot !== 'reveal'));
});

test('chase sits behind the travel direction, at the asked distance and height, aimed at the player', () => {
  const { poses, subject } = plan(walk, 10, { distance: 6, elevation: 20, plan: [{ at: 0, shot: 'chase' }] });
  for (let i = 40; i < 80; i += 5) {
    const offset = sub(poses[i].position, subject.aim[i]);
    near(Math.hypot(...offset), 6, 0.6);
    near(deg(Math.asin(offset[1] / Math.hypot(...offset))), 20, 3);
    assert.ok(offset[0] < -4, `behind the +x walk: ${offset}`);
    assert.ok(offAxis(poses[i], subject.aim[i]) < 10);
  }
});

test('manual plan: side shot is beside the player on the chosen side', () => {
  const right = plan(walk, 10, { plan: [{ at: 0, shot: 'side' }], side: 'right' });
  const left = plan(walk, 10, { plan: [{ at: 0, shot: 'side' }], side: 'left' });
  const i = 60;
  const r = sub(right.poses[i].position, right.subject.aim[i]), l = sub(left.poses[i].position, left.subject.aim[i]);
  assert.ok(Math.abs(r[2]) > 3 && Math.abs(l[2]) > 3);
  assert.ok(Math.sign(r[2]) !== Math.sign(l[2]));
});

test('reveal pulls back and up while keeping the player in view', () => {
  const { poses, subject } = plan(walk, 10, { plan: [{ at: 0, shot: 'chase' }, { at: 4, shot: 'reveal' }] });
  const d = i => Math.hypot(...sub(poses[i].position, subject.aim[i]));
  assert.ok(d(99) > d(30) * 2.5, `${d(30)} -> ${d(99)}`);
  assert.ok(poses[99].position[1] - subject.aim[99][1] > poses[30].position[1] - subject.aim[30][1] + 5);
  for (let i = 0; i < 100; i += 5) assert.ok(offAxis(poses[i], subject.aim[i]) < 25, `frame ${i}`);
});

test('collision checks: camera inside a block and line of sight through blocks', () => {
  const grid = wallGrid([-5, 60, -5], [5, 70, 5], (x, y, z) => x === 2);
  assert.equal(cameraBlocked(grid, [2.5, 65, 0.5]), true);
  assert.equal(cameraBlocked(grid, [0.5, 65, 0.5]), false);
  assert.equal(sightBlocked(grid, [4.5, 65, 0.5], [0.5, 65, 0.5]), true);
  assert.equal(sightBlocked(grid, [0.5, 66, 3.5], [0.5, 65, 0.5]), false);
  // Outside the loaded boxes is air.
  assert.equal(cameraBlocked(grid, [100, 65, 0]), false);
});

test('obstacle avoidance moves the camera off a wall behind the player and keeps sight', () => {
  // The player walks +x along z = 0; a tall wall at x = -7 .. -4 blocks the chase spot early on,
  // and a roof above y = 72 stops the camera simply rising over it.
  const path = pathOf(t => [t / 1000, 64, 0, 270, 0], 6000);
  const grid = wallGrid([-20, 55, -20], [30, 80, 20], (x, y) => (x >= -7 && x <= -4 && y >= 64) || y >= 72 || y < 64);
  const { poses, subject, fallback } = plan(path, 6, { plan: [{ at: 0, shot: 'chase' }], grid });
  assert.equal(fallback, 0);
  for (let i = 0; i < poses.length; i++) {
    assert.equal(cameraBlocked(grid, poses[i].position), false, `camera in a block at ${i}`);
    assert.equal(sightBlocked(grid, poses[i].position, subject.aim[i]), false, `view blocked at ${i}`);
  }
  // Without the grid the chase would sit inside the wall.
  const free = plan(path, 6, { plan: [{ at: 0, shot: 'chase' }] });
  assert.ok(free.poses.slice(0, 10).some(p => cameraBlocked(grid, p.position)));
});

test('occupancy boxes cover the path with reach and stay bounded', () => {
  const boxes = occupancyBoxes(walk, { startMs: 1000, endMs: 11000 });
  assert.ok(boxes.length >= 1);
  for (const p of walk) {
    assert.ok(boxes.some(b => [1, 2, 3].every(k => p[k] >= b.min[k - 1] + (k === 2 ? 0 : 30) && p[k] <= b.max[k - 1] - 30)));
  }
  for (const b of boxes) assert.ok(b.max.reduce((s, v, k) => s * (v - b.min[k] + 1), 1) <= 4.5e6);
});

test('the bake range is the selection span, or the selected keyframe and the next', () => {
  const track = { keyframes: [key(0, 0), key(1000, 1000), key(2000, 2000)] };
  assert.deepEqual(followRange(track, 1, new Set([1])), { startIdx: 1, endIdx: 2 });
  assert.deepEqual(followRange(track, 2, new Set([2])), { startIdx: 1, endIdx: 2 });
  assert.deepEqual(followRange(track, 0, new Set([0, 2])), { startIdx: 0, endIdx: 2 });
  assert.equal(followRange({ keyframes: [key(0, 0)] }, 0, new Set([0])), null);
});

test('baking writes linear keys every 100 ms and keeps the time mapping, including time-lapse', () => {
  // Output 0-2 s plays recording 2-10 s (4x); a keyframe after the range stays.
  const track = { keyframes: [key(0, 2000), key(2000, 10000), key(5000, 11000, 99)] };
  const range = { startIdx: 0, endIdx: 1 };
  assert.deepEqual(followReplaySpan(track, range), { startMs: 2000, endMs: 10000 });
  const { track: out, firstIndex, lastIndex, plan: used } = bakeFollow(track, range, walk, { plan: [{ at: 0, shot: 'chase' }] });
  assert.equal(firstIndex, 0);
  assert.equal(lastIndex, 20);
  assert.equal(out.keyframes.length, 22);
  assert.deepEqual(used, [{ at: 0, shot: 'chase' }]);
  assert.deepEqual(out.keyframes.at(-1).pose.position, [99, 80, 0]);
  for (let i = firstIndex; i <= lastIndex; i++) assert.equal(getKeyTangentMode(out.keyframes[i]), 'linear');
  for (const t of [0, 500, 1250, 2000]) {
    const s = sampleTrack(out, t);
    near(s.replay_ms, 2000 + t * 4, 1e-6);
    near(s.pose.fov_deg, 60);
    // The camera looks roughly at the player.
    const body = poseOnPath(walk, s.replay_ms - 125).position;
    const want = sub([body[0], body[1] + 1.2, body[2]], s.pose.position);
    assert.ok(deg(Math.acos(dot(forward(s.pose.rotation), want) / Math.hypot(...want))) < 15, `t=${t}`);
  }
  assert.throws(() => bakeFollow(track, range, []), /沒有此玩家的位置/);
});

test('a teleport is a hard cut, not a fly-across', () => {
  const path = pathOf(t => (t < 3000 ? [t / 500, 64, 0, 270, 0] : [200 + (t - 3000) / 500, 64, 0, 270, 0]), 6000);
  const { track: out } = bakeFollow({ keyframes: [key(0, 0), key(6000, 6000)] }, { startIdx: 0, endIdx: 1 }, path,
    { plan: [{ at: 0, shot: 'chase' }], softness: 50 });
  let maxStep = 0, jumps = 0;
  for (let t = 16; t <= 6000; t += 16) {
    const step = Math.hypot(...sub(sampleTrack(out, t).pose.position, sampleTrack(out, t - 16).pose.position));
    if (step > 20) jumps++;
    else maxStep = Math.max(maxStep, step);
  }
  assert.equal(jumps, 1);
  assert.ok(maxStep / 0.016 < 40, `${maxStep / 0.016} blocks/s`);
});
