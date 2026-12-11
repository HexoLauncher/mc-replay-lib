// Drone-style third-person follow: bakes keyframes that film a player along their
// recorded path. A shot plan (automatic or hand-made) says what the drone does over
// time (chase, close-up, side, lead, orbit, fly-in, fly-away reveal). Because the
// whole path is known, the bake plans ahead like a camera operator would: it picks
// collision-free, unobstructed camera spots for every moment with a Viterbi search
// over candidate positions around the player, then smooths the camera RELATIVE to
// the player (so it never lags behind them) and always aims at them.
import { clamp, clone, fromMinecraftAngles, getKeyTangentMode, sampleTrack, setKeyTangentMode, validateTrack } from './model.js';

/** Where the camera aims: between chest and head. */
const AIM_HEIGHT = 1.2;
const STEP_S = 0.1;
/**
 * Minecraft draws other players where the recorded path was ~125 ms earlier: the client
 * interpolates entity movement over a few ticks. Measured on Flashback 26.1.2 at 10-18
 * blocks/s (100-175 ms). Without this a fast player sits near the edge of the frame.
 */
const RENDER_LAG_MS = 125;

/** Shot types, in panel order. */
export const SHOTS = {
  chase: { label: '跟拍', hint: '在玩家行進方向後上方跟隨' },
  close: { label: '拉近特寫', hint: '慢慢靠近到玩家身邊' },
  side: { label: '側拍', hint: '在玩家側面平行飛行' },
  lead: { label: '迎面', hint: '在玩家前方倒退飛行，拍正面' },
  orbit: { label: '環繞', hint: '繞著玩家飛' },
  flyin: { label: '飛入', hint: '從遠處高空飛向玩家（開場）' },
  reveal: { label: '飛離全景', hint: '一邊拍著玩家一邊後退升高，帶出全景（結尾）' },
};

/** Softness 0..100 -> smoothing times in seconds. */
function followSettings(softness = 50) {
  const s = clamp(Number.isFinite(softness) ? softness : 50, 0, 100) / 100;
  return { heading: 0.5 + 1.5 * s, offset: 0.25 + 0.9 * s, subject: 0.12 + 0.25 * s, aim: 0.15 + 0.35 * s };
}

// ---------------------------------------------------------------- path helpers

/** Copies `[time, x, y, z, yaw, pitch]` samples, sorted, with yaw made continuous. */
export function preparePath(samples) {
  const path = samples.map(s => [...s]).sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < path.length; i++) {
    const prev = path[i - 1][4];
    path[i][4] = prev + ((((path[i][4] - prev) % 360) + 540) % 360 - 180);
  }
  return path;
}

/** Position and view angles on the path at recording time `ms` (held past its ends). */
export function poseOnPath(path, ms) {
  if (!path.length) return null;
  let a = path[0], b = path[0];
  if (ms >= path.at(-1)[0]) a = b = path.at(-1);
  else if (ms > path[0][0]) {
    let lo = 0, hi = path.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (path[mid][0] <= ms) lo = mid; else hi = mid;
    }
    a = path[lo]; b = path[hi];
  }
  const gap = b[0] - a[0];
  // No samples for a while means the player stood still (nothing is recorded then):
  // hold until just before the next sample instead of gliding across the gap.
  // A teleport (far faster than any movement) jumps at the later sample.
  const jump = Math.hypot(b[1] - a[1], b[2] - a[2], b[3] - a[3]);
  const teleport = jump > 4 && jump / Math.max(gap, 1) > 0.1;
  const t = teleport ? (ms >= b[0] ? 1 : 0)
    : gap > PATH_GAP_MS ? clamp((ms - (b[0] - 50)) / 50, 0, 1) : gap > 0 ? (ms - a[0]) / gap : 0;
  const lerp = i => a[i] + (b[i] - a[i]) * t;
  return { position: [lerp(1), lerp(2), lerp(3)], yaw: lerp(4), pitch: lerp(5) };
}

const PATH_GAP_MS = 400;

/** `poseOnPath` averaged over `windowMs` around `ms`, which removes head jitter. */
export function smoothedPose(path, ms, windowMs = 0) {
  if (!(windowMs > 0)) return poseOnPath(path, ms);
  const taps = [-2, -1, 0, 1, 2].map(k => poseOnPath(path, ms + (k * windowMs) / 4));
  if (!taps[0]) return null;
  const weights = [1, 2, 3, 2, 1];
  const avg = pick => taps.reduce((sum, p, i) => sum + pick(p) * weights[i], 0) / 9;
  return { position: [0, 1, 2].map(i => avg(p => p.position[i])), yaw: avg(p => p.yaw), pitch: avg(p => p.pitch) };
}

/**
 * Zero-phase critically damped smoothing of vectors (forward + backward passes).
 * With `segments` ([[first, last], ...]) each piece is smoothed on its own (cuts).
 */
function smoothSeries(values, dt, time, segments = null) {
  if (segments && segments.length > 1) {
    return segments.flatMap(([a, b]) => smoothSeries(values.slice(a, b + 1), dt, time));
  }
  if (!(time > 0) || values.length < 3) return values.map(v => [...v]);
  const alpha = 1 - Math.exp(-2 * dt / time);
  const pass = list => {
    let a = list[0], b = a;
    return list.map(p => {
      a = a.map((v, i) => v + alpha * (p[i] - v));
      b = b.map((v, i) => v + alpha * (a[i] - v));
      return b;
    });
  };
  const f = pass(values), r = pass([...values].reverse()).reverse();
  return f.map((p, i) => p.map((v, k) => (v + r[i][k]) / 2));
}

const wrap = a => ((a % 360) + 540) % 360 - 180;
const smoothstep = x => { const t = clamp(x, 0, 1); return t * t * t * (t * (6 * t - 15) + 10); };
const rad = d => d * Math.PI / 180;
const len = v => Math.hypot(...v);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const add = (a, b) => a.map((v, i) => v + b[i]);
const scale = (a, s) => a.map(v => v * s);

/** Offset from the player toward camera yaw (Minecraft degrees) at `elevation` degrees above the horizon. */
function offsetVector(yaw, elevation, distance) {
  const c = Math.cos(rad(elevation));
  return [-Math.sin(rad(yaw)) * c * distance, Math.sin(rad(elevation)) * distance, Math.cos(rad(yaw)) * c * distance];
}

/** Minecraft yaw/pitch looking along `dir`. */
function anglesOf(dir) {
  const h = Math.hypot(dir[0], dir[2]);
  return { yaw: Math.atan2(-dir[0], dir[2]) * 180 / Math.PI, pitch: -Math.atan2(dir[1], h) * 180 / Math.PI };
}

// ---------------------------------------------------------------- subject motion

/**
 * Samples the subject every STEP_S of output time: smoothed aim point, velocity,
 * speed and a travel heading that holds while the player stands still.
 */
function subjectSamples(track, startMs, endMs, path, settings) {
  const n = Math.max(2, Math.round((endMs - startMs) / 1000 / STEP_S) + 1);
  const times = Array.from({ length: n }, (_, i) => startMs + (endMs - startMs) * i / (n - 1));
  const replay = times.map(t => sampleTrack(track, t).replay_ms);
  const dt = (endMs - startMs) / 1000 / (n - 1);
  const lag = settings.renderLagMs ?? RENDER_LAG_MS;
  const raw = replay.map(r => poseOnPath(path, r - lag));
  // Teleports (and cuts in edited recordings) split the follow: the camera cuts too.
  const segments = [];
  let segStart = 0;
  for (let i = 1; i < n; i++) {
    const jump = len(sub(raw[i].position, raw[i - 1].position));
    const recorded = Math.max(1e-3, Math.abs(replay[i] - replay[i - 1]) / 1000);
    if (jump > 4 && jump / recorded > 60) { segments.push([segStart, i - 1]); segStart = i; }
  }
  segments.push([segStart, n - 1]);
  const pos = smoothSeries(raw.map(p => p.position), dt, settings.subject, segments);
  // Velocity in recording time (speed ramps do not change how fast the player moves).
  const vel = new Array(n);
  for (const [a, b] of segments) for (let i = a; i <= b; i++) {
    const lo = Math.max(a, i - 1), hi = Math.min(b, i + 1);
    const span = Math.abs(replay[hi] - replay[lo]) / 1000;
    vel[i] = span > 0 ? scale(sub(raw[hi].position, raw[lo].position), 1 / span) : [0, 0, 0];
  }
  const smoothVel = smoothSeries(vel, dt, 0.3, segments);
  const ground = smoothVel.map(v => Math.hypot(v[0], v[2]));
  // Heading: travel direction when moving, else the last one (or where the player looks).
  let heading = raw[0].yaw;
  const firstMoving = ground.findIndex(s => s > 1);
  if (firstMoving >= 0) heading = Math.atan2(-smoothVel[firstMoving][0], smoothVel[firstMoving][2]) * 180 / Math.PI;
  const headings = ground.map((s, i) => {
    if (s > 1) {
      const travel = Math.atan2(-smoothVel[i][0], smoothVel[i][2]) * 180 / Math.PI;
      // Slow movement only nudges the heading, so shuffling does not swing the drone.
      heading += wrap(travel - heading) * clamp((s - 1) / 2, 0.15, 1);
    }
    return heading;
  });
  return {
    dt, times, replay, segments,
    aim: pos.map(p => [p[0], p[1] + AIM_HEIGHT, p[2]]),
    velocity: smoothVel,
    speed: smoothVel.map(v => len(v)),
    heading: smoothSeries(headings.map(h => [h]), dt, settings.heading, segments).map(h => h[0]),
  };
}

// ---------------------------------------------------------------- shot planning

/**
 * An automatic shot plan from how the player moves. Returns `[{ at, shot }]` with `at`
 * in seconds from the start of the range. Options: `opening` (fly-in), `ending`
 * (fly-away reveal), `allowed` (shot names the director may use).
 */
export function autoFollowPlan(subject, options = {}) {
  const allowed = new Set(options.allowed ?? Object.keys(SHOTS));
  const total = (subject.times.length - 1) * subject.dt;
  const minShot = 3;
  const activity = subject.speed.map(s => (s < 0.8 ? 'idle' : s > 6 ? 'fast' : 'move'));
  const runs = [];
  activity.forEach((a, i) => {
    if (runs.length && runs.at(-1).a === a) runs.at(-1).end = i;
    else runs.push({ a, start: i, end: i });
  });
  const seconds = r => (r.end - r.start + 1) * subject.dt;
  // Merge runs shorter than a shot into their longer neighbour.
  while (runs.length > 1) {
    const i = runs.findIndex(r => seconds(r) < minShot);
    if (i < 0) break;
    const into = i === 0 ? 1 : i === runs.length - 1 ? i - 1 : (seconds(runs[i - 1]) >= seconds(runs[i + 1]) ? i - 1 : i + 1);
    runs[into].start = Math.min(runs[into].start, runs[i].start);
    runs[into].end = Math.max(runs[into].end, runs[i].end);
    runs.splice(i, 1);
  }
  const pick = (...names) => names.find(n => allowed.has(n)) ?? 'chase';
  const plan = [];
  let variety = 0;
  for (const run of runs) {
    const at = run.start * subject.dt, length = seconds(run);
    if (run.a === 'idle') {
      plan.push({ at, shot: pick('close', 'orbit', 'chase') });
      if (length >= 6) plan.push({ at: at + Math.min(3, length / 2), shot: pick('orbit', 'close', 'chase') });
    } else {
      plan.push({ at, shot: 'chase' });
      // Long travel: cut in a side or lead shot for variety, then back to chase.
      for (let t = at + 6; t + 4 < at + length; t += 10) {
        plan.push({ at: t, shot: variety++ % 2 ? pick('lead', 'side', 'chase') : pick('side', 'lead', 'chase') });
        if (t + 4 < at + length - 2) plan.push({ at: t + 4, shot: 'chase' });
      }
    }
  }
  if (options.opening !== false && allowed.has('flyin') && total >= 15) {
    const after = plan.filter(p => p.at > 3.5);
    const atOpening = [...plan].reverse().find(p => p.at <= 3.5)?.shot ?? 'chase';
    plan.splice(0, plan.length, { at: 0, shot: 'flyin' }, { at: 3.5, shot: atOpening }, ...after);
  }
  if (options.ending !== false && allowed.has('reveal') && total >= 15) {
    const at = Math.max(total * 0.75, total - 6);
    while (plan.length > 1 && plan.at(-1).at >= at - 1) plan.pop();
    plan.push({ at, shot: 'reveal' });
  }
  return normalizePlan(plan, total);
}

/** Sorted plan that starts at 0, drops repeats and unknown shots. */
export function normalizePlan(plan, total = Infinity) {
  const list = (plan ?? []).filter(p => SHOTS[p.shot] && Number.isFinite(p.at))
    .map(p => ({ at: clamp(p.at, 0, total), shot: p.shot })).sort((a, b) => a.at - b.at);
  const out = [];
  for (const p of list) {
    if (out.length && p.at - out.at(-1).at < 0.5) out[out.length - 1] = p;
    else if (!out.length || out.at(-1).shot !== p.shot) out.push(p);
  }
  if (!out.length) out.push({ at: 0, shot: 'chase' });
  out[0] = { ...out[0], at: 0 };
  return out;
}

function shotAt(plan, total, t) {
  let i = 0;
  while (i + 1 < plan.length && plan[i + 1].at <= t) i++;
  const start = plan[i].at, end = plan[i + 1]?.at ?? total;
  return { index: i, shot: plan[i].shot, start, end, u: end > start ? clamp((t - start) / (end - start), 0, 1) : 1 };
}

/**
 * Desired rig at sample `i` for one shot: absolute camera yaw (Minecraft degrees, the
 * side of the player the camera is on), elevation, distance, and lead (seconds of
 * travel to aim ahead of the player).
 */
function rigFor(shot, local, subject, i, base, orbitStart) {
  const h = subject.heading[i], D = base.distance, E = base.elevation;
  const ease = smoothstep(local.u);
  switch (shot) {
    case 'close': return { yaw: h + 180 - 30 * base.side, elevation: E * 0.5, distance: Math.max(2.2, D * (1 - 0.55 * ease)), lead: 0.15 };
    case 'side': return { yaw: h + 90 * base.side, elevation: Math.max(6, E * 0.5), distance: D, lead: 0.4 };
    case 'lead': return { yaw: h, elevation: E * 0.8, distance: D * 1.1, lead: 0 };
    case 'orbit': return { yaw: orbitStart + base.side * 30 * (i * subject.dt - local.start), elevation: E + 5, distance: D, lead: 0 };
    case 'flyin': {
      const far = 1 - ease;
      return { yaw: h + 180 + 40 * far * base.side, elevation: E + 20 * far, distance: D * (1 + 3 * far), lead: 0.2, lift: 0.2 * far };
    }
    // Back away and climb while the aim drifts up: the player ends in the lower third
    // with the horizon in view.
    case 'reveal': return { yaw: h + 180 + 25 * ease * base.side, elevation: E + 15 * ease, distance: D * (1 + 3 * ease), lead: 0.2, lift: 0.22 * ease };
    default: {
      // Chase: farther and higher when the player is fast (sprint, elytra).
      const fast = clamp((subject.speed[i] - 5) / 20, 0, 1);
      return { yaw: h + 180, elevation: E + 8 * fast, distance: D * (1 + 0.8 * fast), lead: 0.3 };
    }
  }
}

const TRANSITION_S = 1.2;

function desiredRigs(subject, plan, base) {
  const total = (subject.times.length - 1) * subject.dt;
  const orbitStart = new Map();
  const rigs = [];
  for (let i = 0; i < subject.times.length; i++) {
    const t = i * subject.dt;
    const local = shotAt(plan, total, t);
    // An orbit starts where the camera already is, so the shot does not jump.
    if (!orbitStart.has(local.index)) orbitStart.set(local.index, rigs.at(-1)?.yaw ?? subject.heading[i] + 180);
    let rig = rigFor(local.shot, local, subject, i, base, orbitStart.get(local.index));
    const into = t - local.start;
    if (local.index > 0 && into < TRANSITION_S) {
      const p = plan[local.index - 1];
      const prevLocal = { index: local.index - 1, shot: p.shot, start: p.at, end: local.start, u: 1 };
      const prev = rigFor(p.shot, prevLocal, subject, i, base, (orbitStart.get(local.index - 1) ?? 0) + 0);
      if (p.shot === 'orbit') prev.yaw = orbitStart.get(local.index - 1) + base.side * 30 * (local.start - p.at);
      const w = smoothstep(into / TRANSITION_S);
      rig = {
        yaw: prev.yaw + wrap(rig.yaw - prev.yaw) * w,
        elevation: prev.elevation + (rig.elevation - prev.elevation) * w,
        distance: prev.distance + (rig.distance - prev.distance) * w,
        lead: prev.lead + (rig.lead - prev.lead) * w,
        lift: (prev.lift ?? 0) + ((rig.lift ?? 0) - (prev.lift ?? 0)) * w,
      };
    }
    if (rigs.length) rig.yaw = rigs.at(-1).yaw + wrap(rig.yaw - rigs.at(-1).yaw);
    rigs.push(rig);
  }
  return rigs;
}

// ---------------------------------------------------------------- collisions

/**
 * Collision grid from `/api/replay/occupancy` boxes: `[{ min: [x,y,z], size: [w,h,d], data }]`
 * (x fastest, then z, then y). 1 = solid, 2 = water/lava. Outside every box = air.
 */
export function occupancyGrid(boxes) {
  const at = (x, y, z) => {
    for (const b of boxes) {
      const lx = x - b.min[0], ly = y - b.min[1], lz = z - b.min[2];
      if (lx < 0 || ly < 0 || lz < 0 || lx >= b.size[0] || ly >= b.size[1] || lz >= b.size[2]) continue;
      return b.data[(ly * b.size[2] + lz) * b.size[0] + lx];
    }
    return 0;
  };
  return { at, solid: (x, y, z) => at(Math.floor(x), Math.floor(y), Math.floor(z)) !== 0 };
}

/** True when the camera (a 0.3-block sphere) at `p` touches a block or water. */
export function cameraBlocked(grid, p) {
  if (!grid) return false;
  const r = 0.3;
  for (const dx of [-r, r]) for (const dy of [-r, r]) for (const dz of [-r, r]) {
    if (grid.solid(p[0] + dx, p[1] + dy, p[2] + dz)) return true;
  }
  return false;
}

/** Solid blocks between the camera and the aim point (the last `skip` blocks at the player do not count). */
export function sightBlocked(grid, from, to, skip = 0.8) {
  if (!grid) return false;
  const d = sub(to, from), length = len(d);
  if (length <= skip) return false;
  const dir = scale(d, 1 / length), limit = length - skip;
  // Amanatides & Woo voxel traversal.
  const cell = from.map(Math.floor);
  const step = dir.map(v => (v > 0 ? 1 : v < 0 ? -1 : 0));
  const tDelta = dir.map(v => (v !== 0 ? Math.abs(1 / v) : Infinity));
  const tMax = dir.map((v, i) => (v > 0 ? (cell[i] + 1 - from[i]) / v : v < 0 ? (from[i] - cell[i]) / -v : Infinity));
  let t = 0;
  while (t <= limit) {
    if (grid.at(cell[0], cell[1], cell[2]) === 1) return true;
    const k = tMax[0] < tMax[1] ? (tMax[0] < tMax[2] ? 0 : 2) : (tMax[1] < tMax[2] ? 1 : 2);
    cell[k] += step[k]; t = tMax[k]; tMax[k] += tDelta[k];
  }
  return false;
}

const YAW_OFFSETS = [0, 25, -25, 50, -50, 80, -80, 120, -120, 180];
const ELEVATION_OFFSETS = [0, 15, 30, 50];
const DISTANCE_SCALES = [1, 0.7, 0.45];

/**
 * Chooses, for every sample, a camera offset near the desired rig that is not inside a
 * block and can see the player, minimising deviation plus jumps between samples over
 * the whole range (Viterbi). Without a grid it returns the desired offsets.
 */
function avoidObstacles(subject, rigs, grid) {
  const desired = rigs.map(r => offsetVector(r.yaw, clamp(r.elevation, -20, 85), r.distance));
  if (!grid) return { offsets: desired, fallback: 0 };
  const layers = rigs.map((r, i) => {
    const aim = subject.aim[i], candidates = [];
    for (const dy of YAW_OFFSETS) for (const de of ELEVATION_OFFSETS) for (const ds of DISTANCE_SCALES) {
      const offset = offsetVector(r.yaw + dy, clamp(r.elevation + de, -20, 85), Math.max(1.5, r.distance * ds));
      const cam = add(aim, offset);
      if (cameraBlocked(grid, cam) || sightBlocked(grid, cam, aim)) continue;
      candidates.push({ offset, cost: Math.abs(dy) * 0.03 + de * 0.04 + (1 - ds) * 6 });
    }
    if (!candidates.length) {
      // Nothing is clear (in leaves, a tunnel): pull in along the desired direction until
      // the camera is out of the blocks, like a game camera's collision boom.
      let offset = scale(desired[i], 1.5 / Math.max(1.5, len(desired[i])));
      for (let k = 1; k <= 12; k++) {
        const o = scale(desired[i], 1 - k / 13);
        if (!cameraBlocked(grid, add(aim, o))) { offset = o; break; }
      }
      candidates.push({ offset, cost: 50, fallback: true });
    }
    return candidates;
  });
  // Viterbi over the samples: moving relative to the player costs more, beyond the
  // motion the shot itself asks for (a chase swings around as the player turns).
  let best = layers[0].map(c => c.cost);
  const back = [];
  for (let i = 1; i < layers.length; i++) {
    const prev = layers[i - 1], want = sub(desired[i], desired[i - 1]);
    const cut = subject.segments.some(([a]) => a === i);
    const choice = new Int32Array(layers[i].length);
    best = layers[i].map((c, j) => {
      let min = Infinity, arg = 0;
      for (let k = 0; k < prev.length; k++) {
        const dx = c.offset[0] - prev[k].offset[0] - want[0], dy = c.offset[1] - prev[k].offset[1] - want[1], dz = c.offset[2] - prev[k].offset[2] - want[2];
        const v = best[k] + (cut ? 0 : (dx * dx + dy * dy + dz * dz) * 4);
        if (v < min) { min = v; arg = k; }
      }
      choice[j] = arg;
      return min + c.cost;
    });
    back.push(choice);
  }
  let j = best.indexOf(Math.min(...best));
  const picked = new Array(layers.length);
  for (let i = layers.length - 1; i >= 0; i--) {
    picked[i] = layers[i][j];
    if (i > 0) j = back[i - 1][j];
  }
  return { offsets: picked.map(c => c.offset), fallback: picked.filter(c => c.fallback).length };
}

// ---------------------------------------------------------------- the bake

/** Camera poses every STEP_S of output time for a follow between `startMs` and `endMs`. */
export function planFollow(track, startMs, endMs, path, options = {}) {
  const settings = followSettings(options.softness ?? 50);
  const subject = subjectSamples(track, startMs, endMs, path, settings);
  const total = (subject.times.length - 1) * subject.dt;
  const plan = options.plan?.length ? normalizePlan(options.plan, total) : autoFollowPlan(subject, options);
  const base = {
    distance: Math.max(1.5, options.distance ?? 6),
    elevation: clamp(options.elevation ?? 20, -10, 80),
    side: options.side === 'left' ? -1 : 1,
  };
  const rigs = desiredRigs(subject, plan, base);
  const grid = options.grid ?? null;
  const avoided = avoidObstacles(subject, rigs, grid);
  // Smooth the camera relative to the player: the drone glides but never lags behind.
  let offsets = smoothSeries(avoided.offsets, subject.dt, settings.offset, subject.segments);
  if (grid) {
    // Smoothing can cut a corner through a block: go back to the chosen spot there.
    const bad = offsets.map((o, i) => {
      const cam = add(subject.aim[i], o);
      return cameraBlocked(grid, cam) || sightBlocked(grid, cam, subject.aim[i]);
    });
    if (bad.some(Boolean)) {
      const weight = smoothSeries(bad.map(b => [b ? 1 : 0]), subject.dt, 0.15, subject.segments).map(w => Math.min(1, w[0] * 3));
      offsets = offsets.map((o, i) => o.map((v, k) => v + (avoided.offsets[i][k] - v) * (bad[i] ? 1 : weight[i])));
    }
  }
  const positions = offsets.map((o, i) => add(subject.aim[i], o));
  // Aim at the player, with a little lead room in the (horizontal) travel direction,
  // never more than ~8 degrees off them, and lifted for reveals.
  const targets = smoothSeries(subject.aim.map((a, i) => {
    const v = [subject.velocity[i][0], 0, subject.velocity[i][2]], s = len(v);
    const range = len(offsets[i]);
    const ahead = s > 0.5 ? Math.min(s * rigs[i].lead, range * 0.14) : 0;
    const lift = (rigs[i].lift ?? 0) * range;
    return add(add(a, s > 0.5 ? scale(v, ahead / s) : [0, 0, 0]), [0, lift, 0]);
  }), subject.dt, settings.aim, subject.segments);
  const poses = positions.map((p, i) => {
    const { yaw, pitch } = anglesOf(sub(targets[i], p));
    return { position: p, yaw, pitch: clamp(pitch, -85, 85) };
  });
  for (let i = 1; i < poses.length; i++) poses[i].yaw = poses[i - 1].yaw + wrap(poses[i].yaw - poses[i - 1].yaw);
  return { subject, plan, poses, fallback: avoided.fallback };
}

/**
 * The keyframes a follow bake replaces: the span of the selection, or the selected
 * keyframe and the next one. Returns `null` when the track has one keyframe.
 */
export function followRange(track, selected, selectedSet) {
  const n = track.keyframes.length;
  if (n < 2) return null;
  const picked = [...(selectedSet ?? [])].filter(i => i >= 0 && i < n);
  if (picked.length >= 2) return { startIdx: Math.min(...picked), endIdx: Math.max(...picked) };
  const idx = clamp(selected ?? 0, 0, n - 1);
  return idx + 1 < n ? { startIdx: idx, endIdx: idx + 1 } : { startIdx: idx - 1, endIdx: idx };
}

/** Recording times the bake will read the path over, for fetching it. */
export function followReplaySpan(track, range, stepMs = 100) {
  const keys = track.keyframes;
  let lo = Infinity, hi = -Infinity;
  for (let t = keys[range.startIdx].output_ms; ; t = Math.min(t + stepMs, keys[range.endIdx].output_ms)) {
    const replay = sampleTrack(track, t).replay_ms;
    lo = Math.min(lo, replay); hi = Math.max(hi, replay);
    if (t >= keys[range.endIdx].output_ms) break;
  }
  return { startMs: Math.max(0, Math.floor(lo)), endMs: Math.ceil(hi) };
}

/**
 * Block boxes the collision checks need around the path, each up to ~4M blocks and
 * 20 s of recording, read at its own recording time. Returns `[{ timeMs, min, max }]`.
 */
export function occupancyBoxes(path, span, reach = 40) {
  const pts = path.filter(p => p[0] >= span.startMs - 500 && p[0] <= span.endMs + 500);
  const boxes = [];
  let group = [], lo = null, hi = null;
  const flush = () => {
    if (!group.length) return;
    boxes.push({
      timeMs: Math.round(group[Math.floor(group.length / 2)][0]),
      min: [Math.floor(lo[0]) - reach, Math.floor(lo[1]) - 8, Math.floor(lo[2]) - reach],
      max: [Math.ceil(hi[0]) + reach, Math.ceil(hi[1]) + reach, Math.ceil(hi[2]) + reach],
    });
    group = []; lo = hi = null;
  };
  for (const p of pts) {
    const nlo = lo ? lo.map((v, k) => Math.min(v, p[k + 1])) : p.slice(1, 4);
    const nhi = hi ? hi.map((v, k) => Math.max(v, p[k + 1])) : p.slice(1, 4);
    const volume = (nhi[0] - nlo[0] + 2 * reach) * (nhi[1] - nlo[1] + reach + 8) * (nhi[2] - nlo[2] + 2 * reach);
    if (group.length && (volume > 4e6 || p[0] - group[0][0] > 20000)) {
      flush();
      lo = p.slice(1, 4); hi = p.slice(1, 4);
    } else { lo = nlo; hi = nhi; }
    group.push(p);
  }
  flush();
  return boxes;
}

/**
 * Loads the requested boxes and assembles a collision grid.
 * @param {import('../types.js').OccupancyBox[]} boxes
 * @param {(box: import('../types.js').OccupancyBox) => Promise<ArrayBuffer>} readBox
 */
export async function loadOccupancy(boxes, readBox) {
  const loaded = [];
  for (const b of boxes) {
    loaded.push({ min: b.min, size: [0, 1, 2].map(k => b.max[k] - b.min[k] + 1), data: new Uint8Array(await readBox(b)) });
  }
  return occupancyGrid(loaded);
}

/**
 * Returns a copy of `track` where the keyframes from `range.startIdx` to
 * `range.endIdx` are replaced by one every `stepMs` of output time filming `path`.
 * Recording times (speed ramps, time-lapse) and FOV keep their values.
 * Options: distance, elevation, softness (0-100), side ('right'|'left'),
 * plan ([{ at, shot }], empty = automatic), opening, ending, allowed, grid (loadOccupancy).
 */
export function bakeFollow(track, range, path, options = {}) {
  const { stepMs = 100 } = options;
  if (!path.length) throw Error('這段錄影時間內沒有此玩家的位置');
  if (!Number.isFinite(stepMs) || stepMs < 1) throw Error('關鍵影格間隔必須至少為 1 ms');
  const keys = track.keyframes;
  const first = keys[range.startIdx], last = keys[range.endIdx];
  if (!(last.output_ms > first.output_ms)) throw Error('至少需要兩個關鍵影格');
  path = preparePath(path);
  const planned = planFollow(track, first.output_ms, last.output_ms, path, options);
  const { poses, subject } = planned;
  const times = [];
  for (let t = first.output_ms; t < last.output_ms - stepMs / 2; t += stepMs) times.push(t);
  times.push(last.output_ms);
  // A teleport is a hard cut: hold the old shot until 1 ms before the new one.
  const cutStarts = new Set(subject.segments.slice(1).map(([a]) => a));
  for (const i of cutStarts) times.push(Math.round(first.output_ms + i * subject.dt * 1000) - 1);
  times.sort((a, b) => a - b);

  const baked = times.map(t => {
    const sample = sampleTrack(track, t);
    const index = clamp((t - first.output_ms) / 1000 / subject.dt, 0, poses.length - 1);
    const lo = Math.floor(index), hi = Math.min(lo + 1, poses.length - 1);
    const f = cutStarts.has(hi) ? 0 : index - lo;
    const a = poses[lo], b = poses[hi];
    const position = a.position.map((v, i) => v + (b.position[i] - v) * f);
    const rotation = fromMinecraftAngles(a.yaw + (b.yaw - a.yaw) * f, a.pitch + (b.pitch - a.pitch) * f, 0);
    return { output_ms: Math.round(t), replay_ms: sample.replay_ms, pose: { position, rotation, fov_deg: sample.pose.fov_deg } };
  });
  // The outer sides keep their timing: speed curves into and out of the range stay.
  for (const prop of ['output_in_ms', 'replay_in_ms']) if (first[prop] != null) baked[0][prop] = first[prop];
  for (const prop of ['output_out_ms', 'replay_out_ms']) if (last[prop] != null) baked.at(-1)[prop] = last[prop];

  const next = {
    ...clone(track),
    keyframes: [...keys.slice(0, range.startIdx).map(clone), ...baked, ...keys.slice(range.endIdx + 1).map(clone)],
  };
  const bakedStart = range.startIdx, bakedEnd = range.startIdx + baked.length - 1;
  const retangent = (i, mode) => {
    const key = next.keyframes[i];
    if (!key) return;
    const timing = {};
    for (const prop of ['output_in_ms', 'output_out_ms', 'replay_in_ms', 'replay_out_ms']) timing[prop] = key[prop];
    setKeyTangentMode(next, i, mode ?? getKeyTangentMode(key));
    for (const prop of Object.keys(timing)) {
      if (timing[prop] == null) delete key[prop];
      else key[prop] = timing[prop];
    }
  };
  // Inside the range, recording time runs straight between the dense keyframes.
  for (let i = bakedStart; i <= bakedEnd; i++) retangent(i, 'linear');
  // Neighbours' handles were shaped for the old poses.
  for (const i of [bakedStart - 1, bakedEnd + 1]) retangent(i);
  validateTrack(next);
  return { track: next, firstIndex: bakedStart, lastIndex: bakedEnd, plan: planned.plan, fallback: planned.fallback };
}
