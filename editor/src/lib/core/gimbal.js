// Pure maths for the 3D viewport transform gizmos (no DOM, no Svelte).
//
// Camera rotation gimbal (yaw/pitch/roll in the editor's `fromYawPitchRoll` convention,
// q = Ry(yaw) · Rx(-pitch) · Rz(-roll)):
//   - the Yaw ring turns around the world Y axis,
//   - the Pitch ring turns around the camera's right axis *after yaw only* (so it tilts with the
//     yaw, but not with the pitch itself),
//   - the Roll ring turns around the camera's current forward axis.
// Dragging one ring therefore changes exactly one of the three angles.
import { cameraBasis, clamp, fromYawPitchRoll, toYawPitchRoll, wrapAngle180 } from './model.js';

export const PITCH_LIMIT = 89.5;

/** Ring ids double as the X/Y/Z keys of the rotate modal (same colours as the axis arrows). */
export const GIMBAL_RINGS = {
  x: { id: 'x', name: 'pitch', label: 'Pitch', index: 1, sign: -1 },
  y: { id: 'y', name: 'yaw', label: 'Yaw', index: 0, sign: 1 },
  z: { id: 'z', name: 'roll', label: 'Roll', index: 2, sign: 1 },
};

/**
 * World-space axis, plus the two vectors spanning the ring plane, of each gimbal ring for the
 * given camera rotation (quaternion [x, y, z, w]).
 */
export function gimbalFrame(rotation) {
  const [yaw, pitch, roll] = toYawPitchRoll(rotation);
  const s = Math.sin(yaw * Math.PI / 180), c = Math.cos(yaw * Math.PI / 180);
  const yawRight = [c, 0, -s];
  const yawForward = [-s, 0, -c];
  const basis = cameraBasis(rotation);
  return {
    angles: [yaw, pitch, roll],
    x: { axis: yawRight, u: yawForward, v: [0, 1, 0] },
    y: { axis: [0, 1, 0], u: [1, 0, 0], v: [0, 0, 1] },
    z: { axis: basis.forward, u: basis.right, v: basis.up },
  };
}

/** Points of a ring (world space) around `origin`; `radius` in world units. */
export function gimbalRingPoints(frame, ringId, origin, radius, segments = 64) {
  const { u, v } = frame[ringId];
  return Array.from({ length: segments + 1 }, (_, i) => {
    const a = i * 2 * Math.PI / segments;
    const ca = Math.cos(a) * radius, sa = Math.sin(a) * radius;
    return [origin[0] + u[0] * ca + v[0] * sa, origin[1] + u[1] * ca + v[1] * sa, origin[2] + u[2] * ca + v[2] * sa];
  });
}

/** Change of the ring's own angle (degrees) for a right-handed turn of `ringAngle` around its axis. */
export function ringAngleToDelta(ringId, ringAngle) {
  return GIMBAL_RINGS[ringId].sign * ringAngle;
}

/**
 * Applies `delta` degrees to the one angle a ring controls. Pitch stays within +-PITCH_LIMIT, so
 * the effective delta can be smaller than requested.
 */
export function applyGimbalDelta(startAngles, ringId, delta) {
  const { index } = GIMBAL_RINGS[ringId];
  const angles = [...startAngles];
  angles[index] = index === 0 ? wrapAngle180(startAngles[0] + delta)
    : index === 1 ? clamp(startAngles[1] + delta, -PITCH_LIMIT, PITCH_LIMIT)
      : wrapAngle180(startAngles[2] + delta);
  const effective = index === 0 || index === 2 ? delta : angles[1] - startAngles[1];
  return { angles, rotation: fromYawPitchRoll(...angles), delta: effective };
}

const MINUS = '−';
export const formatAngle = value => {
  const text = Math.abs(value) < 0.05 ? '0.0' : Math.abs(value).toFixed(1);
  return `${value < -0.05 ? MINUS : ''}${text}°`;
};
export const formatDelta = value => `${value >= 0.05 ? '+' : value <= -0.05 ? MINUS : ''}${Math.abs(value) < 0.05 ? '0.0' : Math.abs(value).toFixed(1)}°`;

/** "Yaw 35.0°  Pitch −12.0°  Roll 0.0°" */
export function formatAbsoluteAngles([yaw, pitch, roll]) {
  return `Yaw ${formatAngle(yaw)}  Pitch ${formatAngle(pitch)}  Roll ${formatAngle(roll)}`;
}

/** Smallest signed difference between two angle triples, per component. */
export function angleDelta(from, to) {
  return to.map((v, i) => (i === 1 ? v - from[i] : wrapAngle180(v - from[i])));
}

// --- Mask box transform gizmo ---

/** Centre of a mask box (min/max are inclusive block coordinates, so the box spans max + 1). */
export function maskBoxCenter(box) {
  return [(box.min[0] + box.max[0] + 1) / 2, (box.min[1] + box.max[1] + 1) / 2, (box.min[2] + box.max[2] + 1) / 2];
}

/** Whole-block translation of a mask box: the delta is rounded per axis (never partial blocks). */
export function moveMaskBox(startBox, delta) {
  const step = delta.map(v => Math.round(v));
  return {
    step,
    min: startBox.min.map((v, i) => v + step[i]),
    max: startBox.max.map((v, i) => v + step[i]),
  };
}

/** The three plane handles (normal axis -> the two in-plane axes) of a translate gizmo. */
export const GIZMO_PLANES = [
  { normal: 'y', axes: ['x', 'z'] },
  { normal: 'z', axes: ['x', 'y'] },
  { normal: 'x', axes: ['y', 'z'] },
];
