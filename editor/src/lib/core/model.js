export const clone = value => structuredClone(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const lerp = (a, b, t) => a + (b - a) * t;
export const cubic = (a, b, c, d, t) => {
  const u = 1 - t;
  return a * u * u * u + 3 * b * u * u * t + 3 * c * u * t * t + d * t * t * t;
};
export const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function wrapAngle180(deg) {
  let wrapped = ((deg + 180) % 360 + 360) % 360 - 180;
  if (Math.abs(wrapped + 180) < 1e-9 && deg > 0) wrapped = 180;
  return wrapped;
}

function unwrapAngleNear(deg, reference) {
  if (!finite(reference)) return deg;
  let delta = ((deg - reference + 180) % 360 + 360) % 360 - 180;
  return reference + delta;
}

export function normalize(q) {
  const length = Math.hypot(...q);
  return length > 1e-12 ? q.map(v => v / length) : [0, 0, 0, 1];
}

function slerp(a, b, t) {
  a = normalize(a); b = normalize(b);
  let dot = a.reduce((sum, v, i) => sum + v * b[i], 0);
  if (dot < 0) { b = b.map(v => -v); dot = -dot; }
  if (dot > .9995) return normalize(a.map((v, i) => lerp(v, b[i], t)));
  const theta = Math.acos(clamp(dot, -1, 1));
  const sin = Math.sin(theta);
  return a.map((v, i) => (Math.sin((1 - t) * theta) * v + Math.sin(t * theta) * b[i]) / sin);
}

function bezierValue(a, out, incoming, b, t) {
  if (out == null && incoming == null) return lerp(a, b, t);
  return cubic(a, out ?? a + (b - a) / 3, incoming ?? a + 2 * (b - a) / 3, b, t);
}

export function segmentHandles(a, b) {
  const start = a.output_ms, end = b.output_ms, span = end - start;
  return [a.output_out_ms ?? start + span / 3, b.output_in_ms ?? start + span * 2 / 3];
}

function segmentParameter(a, b, outputMs) {
  if (a.output_out_ms == null && b.output_in_ms == null) {
    return (outputMs - a.output_ms) / (b.output_ms - a.output_ms);
  }
  const [out, incoming] = segmentHandles(a, b);
  let low = 0, high = 1;
  for (let n = 0; n < 40; n++) {
    const mid = (low + high) / 2;
    if (cubic(a.output_ms, out, incoming, b.output_ms, mid) < outputMs) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

export function validateTrack(track) {
  if (!track || !Array.isArray(track.keyframes) || !track.keyframes.length) throw Error('需要至少一個攝影機關鍵影格');
  for (const [i, key] of track.keyframes.entries()) {
    if (!Number.isSafeInteger(key.output_ms) || key.output_ms < 0 || !finite(key.replay_ms) || key.replay_ms < 0) throw Error(`第 ${i + 1} 個時間無效`);
    if (!Array.isArray(key.pose?.position) || key.pose.position.length !== 3 || !key.pose.position.every(finite)) throw Error(`第 ${i + 1} 個位置無效`);
    if (!Array.isArray(key.pose.rotation) || key.pose.rotation.length !== 4 || !key.pose.rotation.every(finite) || Math.hypot(...key.pose.rotation) < 1e-6) throw Error(`第 ${i + 1} 個旋轉無效`);
    if (!finite(key.pose.fov_deg) || key.pose.fov_deg <= 1 || key.pose.fov_deg >= 179) throw Error(`第 ${i + 1} 個 FOV 無效`);
    for (const name of ['replay_in_ms', 'replay_out_ms', 'fov_in', 'fov_out', 'output_in_ms', 'output_out_ms']) {
      if (key[name] != null && !finite(key[name])) throw Error(`第 ${i + 1} 個 ${name} 無效`);
    }
    for (const name of ['position_in', 'position_out', 'rotation_in', 'rotation_out']) {
      if (key[name] != null && (!Array.isArray(key[name]) || key[name].length !== (name.startsWith('position') ? 3 : 4) || !key[name].every(finite))) throw Error(`第 ${i + 1} 個 ${name} 無效`);
    }
    if (i) {
      const prev = track.keyframes[i - 1];
      if (prev.output_ms >= key.output_ms) throw Error('輸出時間必須遞增');
      const [out, incoming] = segmentHandles(prev, key);
      if (out < prev.output_ms || out > incoming || incoming > key.output_ms) throw Error('時間手把必須位於相鄰影格之間且保持順序');
    }
  }
  return track;
}

export function sampleTrack(track, outputMs) {
  const keys = track.keyframes;
  if (!keys.length) return null;
  if (outputMs <= keys[0].output_ms) return { pose: clone(keys[0].pose), replay_ms: keys[0].replay_ms };
  let a, b;
  for (let i = 1; i < keys.length; i++) if (outputMs <= keys[i].output_ms) { a = keys[i - 1]; b = keys[i]; break; }
  if (!b) return { pose: clone(keys.at(-1).pose), replay_ms: keys.at(-1).replay_ms };
  const t = segmentParameter(a, b, outputMs);
  const position = [0, 1, 2].map(axis => bezierValue(a.pose.position[axis], a.position_out?.[axis], b.position_in?.[axis], b.pose.position[axis], t));
  let rotation;
  if (a.rotation_out == null && b.rotation_in == null) rotation = slerp(a.pose.rotation, b.pose.rotation, t);
  else {
    const q0 = normalize(a.pose.rotation), q3 = normalize(b.pose.rotation);
    const q1 = normalize(a.rotation_out ?? q0), q2 = normalize(b.rotation_in ?? q3);
    rotation = slerp(slerp(slerp(q0, q1, t), slerp(q1, q2, t), t), slerp(slerp(q1, q2, t), slerp(q2, q3, t), t), t);
  }
  return {
    pose: { position, rotation, fov_deg: clamp(bezierValue(a.pose.fov_deg, a.fov_out, b.fov_in, b.pose.fov_deg, t), 1, 179) },
    replay_ms: Math.max(0, bezierValue(a.replay_ms, a.replay_out_ms, b.replay_in_ms, b.replay_ms, t)),
  };
}

export function moveOutputKey(track, index, requested) {
  const keys = track.keyframes, key = keys[index], old = key.output_ms;
  const min = index ? keys[index - 1].output_ms + 1 : 0;
  const max = index + 1 < keys.length ? keys[index + 1].output_ms - 1 : Number.MAX_SAFE_INTEGER;
  const next = clamp(Math.round(requested), min, max), delta = next - old;
  key.output_ms = next;
  if (key.output_in_ms != null) key.output_in_ms += delta;
  if (key.output_out_ms != null) key.output_out_ms += delta;
  if (index) {
    const prev = keys[index - 1];
    if (prev.output_out_ms != null) prev.output_out_ms = clamp(prev.output_out_ms, prev.output_ms, key.output_in_ms ?? next);
    if (key.output_in_ms != null) key.output_in_ms = clamp(key.output_in_ms, prev.output_out_ms ?? prev.output_ms, next);
  }
  if (index + 1 < keys.length) {
    const following = keys[index + 1];
    if (key.output_out_ms != null) key.output_out_ms = clamp(key.output_out_ms, next, following.output_in_ms ?? following.output_ms);
    if (following.output_in_ms != null) following.output_in_ms = clamp(following.output_in_ms, key.output_out_ms ?? next, following.output_ms);
  }
  return next;
}

export function moveOutputKeys(track, indices, deltaMs) {
  const keys = track.keyframes;
  const sorted = [...new Set(indices)].filter(i => i >= 0 && i < keys.length).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const set = new Set(sorted);
  let minDelta = -Infinity, maxDelta = Infinity;
  for (const idx of sorted) {
    if (idx === 0) minDelta = Math.max(minDelta, -keys[0].output_ms);
    if (idx > 0 && !set.has(idx - 1)) {
      minDelta = Math.max(minDelta, keys[idx - 1].output_ms + 1 - keys[idx].output_ms);
    }
    if (idx + 1 < keys.length && !set.has(idx + 1)) {
      maxDelta = Math.min(maxDelta, keys[idx + 1].output_ms - 1 - keys[idx].output_ms);
    }
  }
  if (minDelta > maxDelta) return 0;
  const actual = Math.round(clamp(deltaMs, minDelta, maxDelta));
  if (!actual) return 0;
  for (const idx of sorted) {
    const key = keys[idx];
    key.output_ms += actual;
    if (key.output_in_ms != null) key.output_in_ms += actual;
    if (key.output_out_ms != null) key.output_out_ms += actual;
  }
  clampAllTimeHandles(track);
  return actual;
}

export function scaleOutputKeys(track, indices, factor, pivotMs = 0) {
  const keys = track.keyframes;
  const sorted = [...new Set(indices)].filter(i => i >= 0 && i < keys.length).sort((a, b) => a - b);
  if (!sorted.length || !finite(factor)) return;
  const set = new Set(sorted);
  const clampedFactor = clamp(factor, 0.02, 50);
  const proposed = keys.map((k, i) => set.has(i) ? Math.max(0, Math.round(pivotMs + (k.output_ms - pivotMs) * clampedFactor)) : k.output_ms);
  for (let i = 1; i < proposed.length; i++) {
    if (proposed[i] <= proposed[i - 1]) {
      if (set.has(i)) proposed[i] = proposed[i - 1] + 1;
      else return; // would cross unselected keyframe
    }
  }
  for (const idx of sorted) {
    const key = keys[idx], old = key.output_ms, next = proposed[idx];
    key.output_ms = next;
    if (key.output_in_ms != null) key.output_in_ms = pivotMs + (key.output_in_ms - pivotMs) * clampedFactor;
    if (key.output_out_ms != null) key.output_out_ms = pivotMs + (key.output_out_ms - pivotMs) * clampedFactor;
    void old;
  }
  clampAllTimeHandles(track);
}

function clampAllTimeHandles(track) {
  const keys = track.keyframes;
  for (let i = 1; i < keys.length; i++) {
    const prev = keys[i - 1], cur = keys[i];
    if (prev.output_out_ms != null) prev.output_out_ms = clamp(prev.output_out_ms, prev.output_ms, cur.output_ms);
    if (cur.output_in_ms != null) cur.output_in_ms = clamp(cur.output_in_ms, prev.output_ms, cur.output_ms);
    if (prev.output_out_ms != null && cur.output_in_ms != null && prev.output_out_ms > cur.output_in_ms) {
      const mid = (prev.output_out_ms + cur.output_in_ms) / 2;
      prev.output_out_ms = mid;
      cur.output_in_ms = mid;
    }
  }
}

export function movePositionKey(track, index, axis, next) {
  const key = track.keyframes[index], old = key.pose.position[axis], delta = next - old;
  key.pose.position[axis] = next;
  for (const side of ['position_in', 'position_out']) if (key[side]) key[side][axis] += delta;
}

export function insertKey(track, outputMs) {
  const time = Math.round(outputMs);
  if (track.keyframes.some(k => k.output_ms === time)) return track.keyframes.findIndex(k => k.output_ms === time);
  const sample = sampleTrack(track, time);
  const index = track.keyframes.findIndex(k => k.output_ms > time);
  const key = { output_ms: time, replay_ms: sample.replay_ms, pose: sample.pose };
  if (index < 0) track.keyframes.push(key); else track.keyframes.splice(index, 0, key);
  return index < 0 ? track.keyframes.length - 1 : index;
}

export function duplicateKey(track, index, offsetMs = 500) {
  const keys = track.keyframes;
  const source = keys[index];
  if (!source) return index;
  let targetTime;
  if (index + 1 < keys.length) {
    const gap = keys[index + 1].output_ms - source.output_ms;
    if (gap <= 1) {
      // Shift subsequent keyframes by offsetMs so duplicate fits cleanly
      const shift = Math.max(50, offsetMs);
      for (let j = index + 1; j < keys.length; j++) {
        keys[j].output_ms += shift;
        if (keys[j].output_in_ms != null) keys[j].output_in_ms += shift;
        if (keys[j].output_out_ms != null) keys[j].output_out_ms += shift;
      }
      targetTime = source.output_ms + Math.floor(shift / 2);
    } else {
      targetTime = source.output_ms + Math.min(offsetMs, Math.floor(gap / 2));
    }
  } else {
    targetTime = source.output_ms + Math.max(50, offsetMs);
  }
  const copy = {
    output_ms: Math.round(targetTime),
    replay_ms: source.replay_ms,
    pose: clone(source.pose),
  };
  keys.splice(index + 1, 0, copy);
  return index + 1;
}

export function multiply(a, b) {
  const [x, y, z, w] = a, [X, Y, Z, W] = b;
  return [w * X + x * W + y * Z - z * Y, w * Y - x * Z + y * W + z * X, w * Z + x * Y - y * X + z * W, w * W - x * X - y * Y - z * Z];
}

export function fromYawPitchRoll(yaw, pitch, roll) {
  const h = Math.PI / 360;
  const y = yaw * h, p = -pitch * h, r = -roll * h;
  return normalize(multiply(multiply([0, Math.sin(y), 0, Math.cos(y)], [Math.sin(p), 0, 0, Math.cos(p)]), [0, 0, Math.sin(r), Math.cos(r)]));
}

export function forward(q) {
  const [x, y, z, w] = normalize(q);
  return [-2 * (x * z + w * y), -2 * (y * z - w * x), -1 + 2 * (x * x + y * y)];
}

export function cameraBasis(q) {
  const [x, y, z, w] = normalize(q);
  return {
    right: [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)],
    up: [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)],
    forward: [-2 * (x * z + w * y), -2 * (y * z - w * x), -1 + 2 * (x * x + y * y)],
  };
}

export function toYawPitchRoll(q) {
  const f = forward(q), [x, y, z, w] = normalize(q);
  const yaw = Math.atan2(-f[0], -f[2]) * 180 / Math.PI;
  const pitch = Math.atan2(-f[1], Math.hypot(f[0], f[2])) * 180 / Math.PI;
  const up = [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)];
  const right = [-f[2], 0, f[0]], length = Math.hypot(right[0], right[2]);
  if (length < 1e-8) return [yaw, pitch, 0];
  const r = right.map(v => v / length), baseUp = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  const dot = (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0);
  return [yaw, pitch, Math.atan2(dot(up, r), dot(up, baseUp)) * 180 / Math.PI];
}

export function fromMinecraftAngles(mcYaw, mcPitch = 0, roll = 0) {
  return fromYawPitchRoll(wrapAngle180(180 - mcYaw), mcPitch, roll);
}

export function toMinecraftAngles(q) {
  const [yaw, pitch, roll] = toYawPitchRoll(q);
  return [wrapAngle180(180 - yaw), pitch, roll];
}

const ROT_CHANNELS = { yaw: 0, pitch: 1, roll: 2 };
const POS_CHANNELS = { x: 0, y: 1, z: 2 };

export function computeUnwrappedAngles(track) {
  const out = [];
  for (let i = 0; i < track.keyframes.length; i++) {
    const raw = toYawPitchRoll(track.keyframes[i].pose.rotation);
    if (i === 0) out.push(raw);
    else {
      const prev = out[i - 1];
      out.push([
        unwrapAngleNear(raw[0], prev[0]),
        clamp(raw[1], -89.9, 89.9),
        unwrapAngleNear(raw[2], prev[2]),
      ]);
    }
  }
  return out;
}

export function getChannelValue(track, index, ch, unwrappedAngles = null) {
  const key = track.keyframes[index];
  if (ch === 'replay') return key.replay_ms;
  if (ch === 'fov') return key.pose.fov_deg;
  if (ch in POS_CHANNELS) return key.pose.position[POS_CHANNELS[ch]];
  if (ch in ROT_CHANNELS) {
    const angles = unwrappedAngles ?? computeUnwrappedAngles(track);
    return angles[index][ROT_CHANNELS[ch]];
  }
  return 0;
}

export function getChannelHandleValue(track, indexA, indexB, side, ch, unwrappedAngles = null) {
  const a = track.keyframes[indexA], b = track.keyframes[indexB];
  const angles = (ch in ROT_CHANNELS) ? (unwrappedAngles ?? computeUnwrappedAngles(track)) : null;
  const start = getChannelValue(track, indexA, ch, angles);
  const end = getChannelValue(track, indexB, ch, angles);
  const key = side === 'out' ? a : b;
  const refAngle = side === 'out' ? start : end;

  if (ch === 'replay') {
    return key[`replay_${side}_ms`] ?? (start + (end - start) * (side === 'out' ? 1 / 3 : 2 / 3));
  }
  if (ch === 'fov') {
    return key[`fov_${side}`] ?? (start + (end - start) * (side === 'out' ? 1 / 3 : 2 / 3));
  }
  if (ch in POS_CHANNELS) {
    const axis = POS_CHANNELS[ch];
    return key[`position_${side}`]?.[axis] ?? (start + (end - start) * (side === 'out' ? 1 / 3 : 2 / 3));
  }
  if (ch in ROT_CHANNELS) {
    const axis = ROT_CHANNELS[ch];
    const qHandle = key[`rotation_${side}`];
    if (!qHandle) return start + (end - start) * (side === 'out' ? 1 / 3 : 2 / 3);
    const raw = toYawPitchRoll(qHandle)[axis];
    return axis === 1 ? raw : unwrapAngleNear(raw, refAngle);
  }
  return start;
}

export function setChannelValue(track, index, ch, rawValue) {
  const key = track.keyframes[index];
  if (ch === 'replay') {
    const next = Math.max(0, rawValue), delta = next - key.replay_ms;
    key.replay_ms = next;
    if (key.replay_in_ms != null) key.replay_in_ms = Math.max(0, key.replay_in_ms + delta);
    if (key.replay_out_ms != null) key.replay_out_ms = Math.max(0, key.replay_out_ms + delta);
    return;
  }
  if (ch === 'fov') {
    const next = clamp(rawValue, 1.001, 178.999), delta = next - key.pose.fov_deg;
    key.pose.fov_deg = next;
    if (key.fov_in != null) key.fov_in = clamp(key.fov_in + delta, 1.001, 178.999);
    if (key.fov_out != null) key.fov_out = clamp(key.fov_out + delta, 1.001, 178.999);
    return;
  }
  if (ch in POS_CHANNELS) {
    movePositionKey(track, index, POS_CHANNELS[ch], rawValue);
    return;
  }
  if (ch in ROT_CHANNELS) {
    const axis = ROT_CHANNELS[ch];
    const unwrapped = computeUnwrappedAngles(track)[index];
    const nextAngle = axis === 1 ? clamp(rawValue, -89.5, 89.5) : rawValue;
    const delta = nextAngle - unwrapped[axis];
    const updated = [...unwrapped];
    updated[axis] = nextAngle;
    key.pose.rotation = fromYawPitchRoll(updated[0], updated[1], updated[2]);
    for (const side of ['rotation_in', 'rotation_out']) {
      if (key[side]) {
        const hAngles = toYawPitchRoll(key[side]);
        hAngles[axis] = axis === 1 ? clamp(hAngles[axis] + delta, -89.5, 89.5) : hAngles[axis] + delta;
        key[side] = fromYawPitchRoll(hAngles[0], hAngles[1], hAngles[2]);
      }
    }
  }
}

function writeRawHandleValue(track, index, side, ch, rawTime, rawValue) {
  const key = track.keyframes[index];
  const neighborIdx = index + (side === 'out' ? 1 : -1);
  const neighbor = track.keyframes[neighborIdx];
  if (!neighbor) return;

  if (side === 'out') {
    const upper = neighbor.output_in_ms ?? neighbor.output_ms;
    key.output_out_ms = clamp(rawTime, key.output_ms, upper);
  } else {
    const lower = neighbor.output_out_ms ?? neighbor.output_ms;
    key.output_in_ms = clamp(rawTime, lower, key.output_ms);
  }

  if (ch === 'replay') {
    key[`replay_${side}_ms`] = Math.max(0, rawValue);
    return;
  }
  if (ch === 'fov') {
    key[`fov_${side}`] = clamp(rawValue, 1.001, 178.999);
    return;
  }
  if (ch in POS_CHANNELS) {
    const axis = POS_CHANNELS[ch], name = `position_${side}`;
    if (!key[name]) {
      const a = side === 'out' ? key : neighbor, b = side === 'out' ? neighbor : key;
      key[name] = [0, 1, 2].map(i => a.pose.position[i] + (b.pose.position[i] - a.pose.position[i]) * (side === 'out' ? 1 / 3 : 2 / 3));
    }
    key[name][axis] = rawValue;
    return;
  }
  if (ch in ROT_CHANNELS) {
    const axis = ROT_CHANNELS[ch], name = `rotation_${side}`;
    const angles = computeUnwrappedAngles(track);
    const idxA = side === 'out' ? index : neighborIdx;
    const idxB = side === 'out' ? neighborIdx : index;
    const frac = side === 'out' ? 1 / 3 : 2 / 3;
    const currentAngles = key[name]
      ? toYawPitchRoll(key[name])
      : [0, 1, 2].map(a => angles[idxA][a] + (angles[idxB][a] - angles[idxA][a]) * frac);
    currentAngles[axis] = axis === 1 ? clamp(rawValue, -89.5, 89.5) : rawValue;
    key[name] = fromYawPitchRoll(currentAngles[0], currentAngles[1], currentAngles[2]);
  }
}

export function setChannelHandle(track, index, side, ch, rawTime, rawValue, coupled = null) {
  const key = track.keyframes[index];
  if (!key) return;
  const shouldCouple = coupled ?? (key._tangentMode === 'aligned');
  writeRawHandleValue(track, index, side, ch, rawTime, rawValue);

  if (shouldCouple) {
    const oppSide = side === 'out' ? 'in' : 'out';
    const oppIdx = index + (oppSide === 'out' ? 1 : -1);
    const oppNeighbor = track.keyframes[oppIdx];
    const neighbor = track.keyframes[index + (side === 'out' ? 1 : -1)];
    if (oppNeighbor && neighbor) {
      const angles = computeUnwrappedAngles(track);
      const keyVal = getChannelValue(track, index, ch, angles);
      const movedTime = side === 'out' ? key.output_out_ms : key.output_in_ms;
      const dt = movedTime - key.output_ms;
      const dv = rawValue - keyVal;
      if (Math.abs(dt) > 1) {
        const slope = dv / dt;
        const oppSpan = Math.abs(oppNeighbor.output_ms - key.output_ms);
        const curOppTime = oppSide === 'out'
          ? (key.output_out_ms ?? key.output_ms + oppSpan / 3)
          : (key.output_in_ms ?? key.output_ms - oppSpan / 3);
        const oppDt = curOppTime - key.output_ms;
        writeRawHandleValue(track, index, oppSide, ch, curOppTime, keyVal + slope * oppDt);
      }
    }
  }
}

export function getKeyTangentMode(key) {
  if (key._tangentMode) return key._tangentMode;
  const hasAny = [
    'output_in_ms', 'output_out_ms',
    'position_in', 'position_out',
    'rotation_in', 'rotation_out',
    'fov_in', 'fov_out',
    'replay_in_ms', 'replay_out_ms',
  ].some(k => key[k] != null);
  return hasAny ? 'free' : 'linear';
}

function autoClampedDelta(prevVal, curVal, nextVal, hasPrev, hasNext) {
  if (!hasPrev || !hasNext) return (nextVal - prevVal) / 6;
  const dPrev = curVal - prevVal;
  const dNext = nextVal - curVal;
  if (dPrev * dNext <= 0) return 0; // Blender Auto-Clamped: flat tangent at local extremum
  const raw = (nextVal - prevVal) / 6;
  const maxMag = Math.min(Math.abs(dPrev), Math.abs(dNext)) / 2;
  return clamp(raw, -maxMag, maxMag);
}

export function setKeyTangentMode(track, index, mode) {
  const keys = track.keyframes;
  const key = keys[index];
  if (!key) return;

  if (mode === 'linear' || mode === 'vector') {
    for (const prop of [
      'output_in_ms', 'output_out_ms',
      'position_in', 'position_out',
      'rotation_in', 'rotation_out',
      'fov_in', 'fov_out',
      'replay_in_ms', 'replay_out_ms',
    ]) {
      delete key[prop];
    }
    key._tangentMode = 'linear';
    return;
  }

  if (mode === 'smooth' || mode === 'auto') {
    const angles = computeUnwrappedAngles(track);
    const hasPrev = index > 0, hasNext = index + 1 < keys.length;
    const prev = keys[index - 1] ?? key;
    const next = keys[index + 1] ?? key;
    const prevAngles = angles[Math.max(0, index - 1)];
    const curAngles = angles[index];
    const nextAngles = angles[Math.min(keys.length - 1, index + 1)];

    delete key.output_in_ms;
    delete key.output_out_ms;

    const posDelta = [0, 1, 2].map(a => autoClampedDelta(prev.pose.position[a], key.pose.position[a], next.pose.position[a], hasPrev, hasNext));
    const fovDelta = autoClampedDelta(prev.pose.fov_deg, key.pose.fov_deg, next.pose.fov_deg, hasPrev, hasNext);
    const repDelta = autoClampedDelta(prev.replay_ms, key.replay_ms, next.replay_ms, hasPrev, hasNext);
    const rotDelta = [0, 1, 2].map(a => autoClampedDelta(prevAngles[a], curAngles[a], nextAngles[a], hasPrev, hasNext));

    if (hasPrev) {
      key.position_in = [0, 1, 2].map(a => key.pose.position[a] - posDelta[a]);
      key.fov_in = clamp(key.pose.fov_deg - fovDelta, 1.001, 178.999);
      key.replay_in_ms = Math.max(0, key.replay_ms - repDelta);
      const rotIn = [0, 1, 2].map(a => curAngles[a] - rotDelta[a]);
      key.rotation_in = fromYawPitchRoll(rotIn[0], clamp(rotIn[1], -89.5, 89.5), rotIn[2]);
    } else {
      delete key.position_in; delete key.fov_in; delete key.replay_in_ms; delete key.rotation_in;
    }

    if (hasNext) {
      key.position_out = [0, 1, 2].map(a => key.pose.position[a] + posDelta[a]);
      key.fov_out = clamp(key.pose.fov_deg + fovDelta, 1.001, 178.999);
      key.replay_out_ms = Math.max(0, key.replay_ms + repDelta);
      const rotOut = [0, 1, 2].map(a => curAngles[a] + rotDelta[a]);
      key.rotation_out = fromYawPitchRoll(rotOut[0], clamp(rotOut[1], -89.5, 89.5), rotOut[2]);
    } else {
      delete key.position_out; delete key.fov_out; delete key.replay_out_ms; delete key.rotation_out;
    }
    key._tangentMode = 'smooth';
    return;
  }

  if (mode === 'aligned' || mode === 'free') {
    if (!key.position_in && !key.position_out && mode === 'aligned') {
      setKeyTangentMode(track, index, 'smooth');
    }
    const angles = computeUnwrappedAngles(track);
    if (index > 0) {
      const prev = keys[index - 1];
      const span = key.output_ms - prev.output_ms;
      key.output_in_ms ??= prev.output_ms + span * 2 / 3;
      key.position_in ??= [0, 1, 2].map(a => prev.pose.position[a] + (key.pose.position[a] - prev.pose.position[a]) * 2 / 3);
      key.fov_in ??= clamp(prev.pose.fov_deg + (key.pose.fov_deg - prev.pose.fov_deg) * 2 / 3, 1.001, 178.999);
      key.replay_in_ms ??= Math.max(0, prev.replay_ms + (key.replay_ms - prev.replay_ms) * 2 / 3);
      if (!key.rotation_in) {
        const a0 = angles[index - 1], a1 = angles[index];
        key.rotation_in = fromYawPitchRoll(
          a0[0] + (a1[0] - a0[0]) * 2 / 3,
          clamp(a0[1] + (a1[1] - a0[1]) * 2 / 3, -89.5, 89.5),
          a0[2] + (a1[2] - a0[2]) * 2 / 3,
        );
      }
    }
    if (index + 1 < keys.length) {
      const next = keys[index + 1];
      const span = next.output_ms - key.output_ms;
      key.output_out_ms ??= key.output_ms + span / 3;
      key.position_out ??= [0, 1, 2].map(a => key.pose.position[a] + (next.pose.position[a] - key.pose.position[a]) / 3);
      key.fov_out ??= clamp(key.pose.fov_deg + (next.pose.fov_deg - key.pose.fov_deg) / 3, 1.001, 178.999);
      key.replay_out_ms ??= Math.max(0, key.replay_ms + (next.replay_ms - key.replay_ms) / 3);
      if (!key.rotation_out) {
        const a0 = angles[index], a1 = angles[index + 1];
        key.rotation_out = fromYawPitchRoll(
          a0[0] + (a1[0] - a0[0]) / 3,
          clamp(a0[1] + (a1[1] - a0[1]) / 3, -89.5, 89.5),
          a0[2] + (a1[2] - a0[2]) / 3,
        );
      }
    }
    key._tangentMode = mode;
  }
}

export function cleanTrackForExport(track) {
  const cleaned = {
    keyframes: track.keyframes.map(k => {
      const item = {
        output_ms: k.output_ms,
        replay_ms: k.replay_ms,
        pose: clone(k.pose),
      };
      for (const prop of [
        'output_out_ms', 'output_in_ms',
        'position_out', 'position_in',
        'rotation_out', 'rotation_in',
        'fov_out', 'fov_in',
        'replay_out_ms', 'replay_in_ms',
      ]) {
        if (k[prop] != null) item[prop] = clone(k[prop]);
      }
      return item;
    }),
  };
  return validateTrack(cleaned);
}

export function markersToTrackLocal(markers, defaultFov = 70) {
  if (!Array.isArray(markers) || !markers.length) throw Error('沒有可轉換的標記點');
  const sorted = [...markers].sort((a, b) => a.time_ms - b.time_ms);
  let lastOut = null;
  const keyframes = sorted.map(m => {
    const out = lastOut != null && m.time_ms <= lastOut ? lastOut + 50 : Math.round(m.time_ms);
    lastOut = out;
    return {
      output_ms: out,
      replay_ms: m.time_ms,
      pose: {
        position: m.position ? [...m.position] : [0, 80, 0],
        rotation: fromMinecraftAngles(m.yaw ?? 180, m.pitch ?? 0, m.roll ?? 0),
        fov_deg: clamp(defaultFov, 1.001, 178.999),
      },
    };
  });
  return validateTrack({ keyframes });
}

export function trackToMarkersLocal(track) {
  return track.keyframes.map((k, i) => {
    const [yaw, pitch, roll] = toMinecraftAngles(k.pose.rotation);
    return {
      time_ms: Math.max(0, Math.round(k.replay_ms)),
      name: `Key ${i + 1}`,
      position: [...k.pose.position],
      yaw,
      pitch,
      roll,
    };
  }).sort((a, b) => a.time_ms - b.time_ms);
}

export function exportReplayModTimelinesLocal(track) {
  const valid = cleanTrackForExport(track);
  const segCount = Math.max(0, valid.keyframes.length - 1);
  const timePath = {
    keyframes: valid.keyframes.map(k => ({
      time: k.output_ms,
      properties: { timestamp: Math.max(0, Math.round(k.replay_ms)) },
    })),
    segments: Array(segCount).fill(0),
    interpolators: segCount ? [{ type: 'linear', properties: ['timestamp'] }] : [],
  };
  const posSegments = [], posInterpolators = [];
  let lastCurved = null;
  for (let i = 0; i < segCount; i++) {
    const a = valid.keyframes[i], b = valid.keyframes[i + 1];
    const curved = Boolean(a.position_out || b.position_in || a.rotation_out || b.rotation_in);
    if (lastCurved !== curved) {
      lastCurved = curved;
      posInterpolators.push({
        type: curved ? 'cubic-spline' : 'linear',
        properties: ['camera:position', 'camera:rotation'],
      });
    }
    posSegments.push(posInterpolators.length - 1);
  }
  const posPath = {
    keyframes: valid.keyframes.map(k => ({
      time: k.output_ms,
      properties: {
        'camera:position': [...k.pose.position],
        'camera:rotation': toMinecraftAngles(k.pose.rotation),
      },
    })),
    segments: posSegments,
    interpolators: posInterpolators,
  };
  return { '': [timePath, posPath] };
}

export function importAnyTrackJsonLocal(parsed, defaultFov = 70) {
  if (parsed?.keyframes?.[0]?.pose?.position) {
    return { source_format: 'free_camera', track: validateTrack(clone(parsed)) };
  }
  if (parsed?.keyframes?.[0]?.pose?.yaw != null) {
    const keyframes = parsed.keyframes.map(k => {
      const yawR = k.pose.yaw * Math.PI / 180, pitchR = k.pose.pitch * Math.PI / 180;
      const dist = Math.max(1, 45 / Math.max(0.05, k.pose.zoom ?? 1));
      return {
        output_ms: k.output_ms,
        replay_ms: k.replay_ms,
        pose: {
          position: [Math.cos(pitchR) * Math.sin(yawR) * dist, 80 + Math.sin(pitchR) * dist, Math.cos(pitchR) * Math.cos(yawR) * dist],
          rotation: fromYawPitchRoll(k.pose.yaw, k.pose.pitch, 0),
          fov_deg: defaultFov,
        },
      };
    });
    return { source_format: 'orbit_camera', track: validateTrack({ keyframes }) };
  }
  if (Array.isArray(parsed)) {
    const markers = parsed.filter(m => m?.realTimestamp != null).map(m => ({
      time_ms: m.realTimestamp,
      name: m.value?.name,
      position: m.value?.position ? [m.value.position.x ?? 0, m.value.position.y ?? 80, m.value.position.z ?? 0] : [0, 80, 0],
      yaw: m.value?.position?.yaw ?? 180,
      pitch: m.value?.position?.pitch ?? 0,
      roll: m.value?.position?.roll ?? 0,
    }));
    return { source_format: 'replaymod_markers', track: markersToTrackLocal(markers, defaultFov), markers };
  }
  if (parsed && typeof parsed === 'object' && !parsed.scenes) {
    const paths = parsed[''] ?? Object.values(parsed)[0];
    if (Array.isArray(paths)) {
      const timeMap = new Map(), posMap = new Map();
      for (const p of paths) {
        for (const kf of p.keyframes ?? []) {
          if (kf.properties?.timestamp != null) timeMap.set(kf.time, kf.properties.timestamp);
          if (Array.isArray(kf.properties?.['camera:position'])) {
            posMap.set(kf.time, {
              pos: kf.properties['camera:position'],
              rot: kf.properties['camera:rotation'] ?? [180, 0, 0],
            });
          }
        }
      }
      const times = [...new Set([...timeMap.keys(), ...posMap.keys()])].sort((a, b) => a - b);
      const keyframes = times.map(t => {
        const p = posMap.get(t) ?? [...posMap.values()][0] ?? { pos: [0, 80, 0], rot: [180, 0, 0] };
        return {
          output_ms: t,
          replay_ms: timeMap.get(t) ?? t,
          pose: {
            position: [...p.pos],
            rotation: fromMinecraftAngles(p.rot[0], p.rot[1], p.rot[2]),
            fov_deg: defaultFov,
          },
        };
      });
      return { source_format: 'replaymod_timelines', track: validateTrack({ keyframes }) };
    }
  }
  throw Error('無法識別的路徑 JSON 格式');
}
