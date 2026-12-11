import { cameraBasis, clamp, fromYawPitchRoll } from './model.js';

export const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross3 = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const len3 = a => Math.hypot(a[0], a[1], a[2]);
export const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const norm3 = a => {
  const l = len3(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, -1];
};

/**
 * Syncs a <canvas> backing store to its wrapper's exact CSS pixel dimensions * devicePixelRatio.
 * Returns { width, height, dpr, resized } in CSS pixels, guaranteeing 1:1 undistorted rendering.
 */
export function syncCanvasSize(canvas, wrapper = canvas.parentElement) {
  const rect = (wrapper || canvas).getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  const dpr = clamp(globalThis.devicePixelRatio || 1, 1, 3);
  const pixelW = Math.max(1, Math.round(width * dpr));
  const pixelH = Math.max(1, Math.round(height * dpr));
  let resized = false;
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
    resized = true;
  }
  return { width, height, dpr, pixelW, pixelH, resized };
}

/**
 * Builds a complete camera descriptor from either a FreeCamera pose or an orbit/ortho state.
 * Coordinate convention: +X East, +Y Up (Minecraft height), +Z South (-Z North).
 */
export function buildViewCamera({ position, rotation, fovDeg = 60, ortho = false, orthoHalfHeight = 25, near = 0.15, far = 4096 }) {
  const { right, up, forward } = cameraBasis(rotation);
  return {
    position: [...position],
    rotation: [...rotation],
    right,
    up,
    forward,
    fovDeg: clamp(fovDeg, 5, 160),
    ortho: Boolean(ortho),
    orthoHalfHeight: Math.max(0.5, orthoHalfHeight),
    near,
    far,
  };
}

export function orbitStateToCamera(orbit) {
  const rotation = fromYawPitchRoll(orbit.yaw, orbit.pitch, 0);
  const { forward } = cameraBasis(rotation);
  const dist = Math.max(0.5, orbit.distance);
  const position = sub3(orbit.target, scale3(forward, dist));
  const fovRad = clamp(orbit.fovDeg ?? 55, 10, 140) * Math.PI / 180;
  const orthoHalfHeight = Math.max(0.5, dist * Math.tan(fovRad / 2));
  return buildViewCamera({
    position,
    rotation,
    fovDeg: orbit.fovDeg ?? 55,
    ortho: Boolean(orbit.ortho),
    orthoHalfHeight,
  });
}

/**
 * Column-major 4x4 WebGL view matrix.
 */
export function mat4View(cam) {
  const { right: r, up: u, forward: f, position: p } = cam;
  const bx = -f[0], by = -f[1], bz = -f[2];
  return new Float32Array([
    r[0], u[0], bx, 0,
    r[1], u[1], by, 0,
    r[2], u[2], bz, 0,
    -dot3(r, p), -dot3(u, p), -(bx * p[0] + by * p[1] + bz * p[2]), 1,
  ]);
}

/**
 * Column-major 4x4 WebGL projection matrix using exact width/height aspect ratio.
 */
export function mat4Projection(cam, width, height) {
  const aspect = Math.max(1e-4, width / Math.max(1, height));
  const near = cam.near, far = cam.far;
  if (cam.ortho) {
    const top = cam.orthoHalfHeight;
    const right = top * aspect;
    // Like Blender, orthographic views clip symmetrically around the eye: the orbit eye
    // sits close to its target, and a near plane in front of it would cut open the terrain.
    const nf = 1 / (-far - far);
    return new Float32Array([
      1 / right, 0, 0, 0,
      0, 1 / top, 0, 0,
      0, 0, 2 * nf, 0,
      0, 0, 0, 1,
    ]);
  }
  const f = 1 / Math.tan(cam.fovDeg * Math.PI / 360);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

export function mat4Mul(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4], b1 = b[col * 4 + 1], b2 = b[col * 4 + 2], b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

/**
 * Projects a 3D world point to CSS pixel coordinates { x, y, depth, inFront }.
 */
export function projectPoint(worldPt, cam, width, height) {
  const rel = sub3(worldPt, cam.position);
  const ex = dot3(cam.right, rel);
  const ey = dot3(cam.up, rel);
  const ez = dot3(cam.forward, rel); // positive in front of camera

  if (cam.ortho) {
    const scaleY = height / (2 * cam.orthoHalfHeight);
    return {
      x: width * 0.5 + ex * scaleY,
      y: height * 0.5 - ey * scaleY,
      depth: ez,
      inFront: ez > -cam.far,
      scalePerUnit: scaleY,
    };
  }

  if (ez <= cam.near * 0.5) {
    return { x: NaN, y: NaN, depth: ez, inFront: false, scalePerUnit: 0 };
  }
  const focal = height / (2 * Math.tan(cam.fovDeg * Math.PI / 360));
  return {
    x: width * 0.5 + (ex * focal) / ez,
    y: height * 0.5 - (ey * focal) / ez,
    depth: ez,
    inFront: true,
    scalePerUnit: focal / ez,
  };
}

/**
 * Clips a 3D line segment [a, b] against the camera near plane and projects to 2D CSS pixels.
 */
export function projectSegment(a, b, cam, width, height) {
  if (cam.ortho) {
    const pa = projectPoint(a, cam, width, height);
    const pb = projectPoint(b, cam, width, height);
    return [[pa.x, pa.y], [pb.x, pb.y]];
  }
  const near = cam.near;
  const da = dot3(cam.forward, sub3(a, cam.position));
  const db = dot3(cam.forward, sub3(b, cam.position));
  if (da < near && db < near) return null;
  let p0 = a, p1 = b;
  if (da < near) {
    const t = (near - da) / (db - da);
    p0 = add3(a, scale3(sub3(b, a), t));
  } else if (db < near) {
    const t = (near - da) / (db - da);
    p1 = add3(a, scale3(sub3(b, a), t));
  }
  const pa = projectPoint(p0, cam, width, height);
  const pb = projectPoint(p1, cam, width, height);
  return [[pa.x, pa.y], [pb.x, pb.y]];
}

/**
 * Computes a world-space ray { origin, dir } from CSS pixel coordinates (sx, sy).
 */
export function screenRay(sx, sy, cam, width, height) {
  const aspect = Math.max(1e-4, width / Math.max(1, height));
  const ndcX = (sx / Math.max(1, width)) * 2 - 1;
  const ndcY = 1 - (sy / Math.max(1, height)) * 2;

  if (cam.ortho) {
    const halfH = cam.orthoHalfHeight;
    const halfW = halfH * aspect;
    const origin = add3(
      cam.position,
      add3(scale3(cam.right, ndcX * halfW), scale3(cam.up, ndcY * halfH)),
    );
    return { origin, dir: [...cam.forward] };
  }

  const tanHalf = Math.tan(cam.fovDeg * Math.PI / 360);
  const dir = norm3(add3(
    cam.forward,
    add3(scale3(cam.right, ndcX * tanHalf * aspect), scale3(cam.up, ndcY * tanHalf)),
  ));
  return { origin: [...cam.position], dir };
}

/**
 * Intersects a ray with a plane defined by (planeOrigin, planeNormal).
 */
export function intersectRayPlane(ray, planeOrigin, planeNormal) {
  const denom = dot3(planeNormal, ray.dir);
  if (Math.abs(denom) < 1e-7) return null;
  const t = dot3(sub3(planeOrigin, ray.origin), planeNormal) / denom;
  if (t < -1e4) return null;
  return add3(ray.origin, scale3(ray.dir, t));
}

/**
 * Returns the parameter `s` along the infinite line (axisOrigin + s * axisDir)
 * closest to `ray`. Used for Blender-style single-axis Grab (G -> X / Y / Z).
 */
export function closestAxisParamToRay(axisOrigin, axisDir, ray) {
  const u = norm3(axisDir);
  const v = norm3(ray.dir);
  const w0 = sub3(axisOrigin, ray.origin);
  const b = dot3(u, v);
  const d = dot3(u, w0);
  const e = dot3(v, w0);
  const denom = 1 - b * b;
  if (denom < 1e-6) return 0;
  return (b * e - d) / denom;
}

/**
 * Computes CSS-pixel distance from point (px, py) to 2D segment [a, b].
 */
export function distToSegment2D(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
