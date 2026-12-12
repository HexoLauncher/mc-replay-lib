import {
  cameraBasis, clamp, clone, cubic, fromMinecraftAngles, fromYawPitchRoll,
  movePositionKey, multiply, normalize, sampleTrack, toYawPitchRoll, wrapAngle180,
} from '../core/model.js';
import {
  add3, buildViewCamera, closestAxisParamToRay, cross3, dist3, distToSegment2D,
  dot3, intersectRayPlane, len3, mat4Mul, mat4Projection, mat4View, norm3,
  orbitStateToCamera, projectPoint, projectSegment, scale3, screenRay, sub3,
  syncCanvasSize,
} from '../core/math3d.js';
import { buildChunkMesh, quadIndices, VERTEX_BYTES } from '../core/terrain-live.js';
import { isBoxActiveAt } from '../core/mask.js';
import {
  GIMBAL_RINGS, GIZMO_PLANES, applyGimbalDelta, formatAbsoluteAngles, formatDelta,
  gimbalFrame, gimbalRingPoints, maskBoxCenter, moveMaskBox, ringAngleToDelta,
} from '../core/gimbal.js';

const AXIS_COLORS = {
  x: '#ff3352',
  y: '#8bdc00',
  z: '#2890ff',
};
const MASK_FACE_HIT_RADIUS = 17;
const AXIS_VECS = {
  x: [1, 0, 0],
  y: [0, 1, 0],
  z: [0, 0, 1],
};

const VERT_SRC = `#version 300 es
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec4 aColor;
uniform mat4 uVP;
out vec4 vColor;
void main() {
  vColor = aColor;
  gl_Position = uVP * vec4(aPos, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision mediump float;
in vec4 vColor;
out vec4 outColor;
void main() {
  outColor = vColor;
}`;

/** Capture basis reconstructed from the exact (rounded) bridge request. */
export function renderedFrameCamera(pose) {
  const f = norm3(pose.forward);
  const rotation = fromYawPitchRoll(Math.atan2(-f[0], -f[2]) * 180 / Math.PI,
    Math.asin(clamp(-f[1], -1, 1)) * 180 / Math.PI, pose.roll_deg ?? 0);
  return { ...buildViewCamera({ position: pose.position, rotation, fovDeg: pose.fov_deg }),
    aspect: pose.width / pose.height };
}

/** Reference for the shader: UVs use a bottom-left origin. The proxy is the
 * capture's forward-facing plane at its target distance. Rotation is exact;
 * translation is exact only for points on this plane (no depth was captured). */
export function reprojectBackdropUV(uv, current, captured, depth, aspect) {
  const x = (uv[0] * 2 - 1) * aspect, y = uv[1] * 2 - 1;
  const lateral = add3(scale3(current.right, x), scale3(current.up, y));
  const origin = current.ortho ? add3(current.position, scale3(lateral, current.orthoHalfHeight)) : current.position;
  const ray = current.ortho ? current.forward : add3(current.forward, scale3(lateral, Math.tan(current.fovDeg * Math.PI / 360)));
  const delta = sub3(origin, captured.position);
  const denom = dot3(ray, captured.forward);
  if (denom <= 1e-6) return null;
  const t = (depth - dot3(delta, captured.forward)) / denom;
  if (t <= 0) return null;
  const p = add3(delta, scale3(ray, t));
  const z = dot3(p, captured.forward), tan = Math.tan(captured.fovDeg * Math.PI / 360);
  return [0.5 + dot3(p, captured.right) / (2 * z * tan * captured.aspect),
    0.5 + dot3(p, captured.up) / (2 * z * tan)];
}

/** Top-down depth pixel centre to homogeneous world point (sky has w=0). */
export function unprojectDepthSample(uv, depth, camera) {
  const tan = Math.tan(camera.fovDeg * Math.PI / 360);
  const ray = add3(camera.forward, add3(scale3(camera.right, (2 * uv[0] - 1) * tan * camera.aspect),
    scale3(camera.up, (1 - 2 * uv[1]) * tan)));
  return depth === 0 ? [...ray, 0] : [...add3(camera.position, scale3(ray, depth)), 1];
}

export function projectDepthSample(point, camera, aspect = camera.aspect) {
  const p = sub3(point.slice(0, 3), scale3(camera.position, point[3]));
  const z = dot3(p, camera.forward);
  const h = camera.ortho ? camera.orthoHalfHeight * point[3] : z * Math.tan(camera.fovDeg * Math.PI / 360);
  if (z <= 0 || h === 0) return null;
  return [0.5 + dot3(p, camera.right) / (2 * h * aspect), 0.5 - dot3(p, camera.up) / (2 * h), z];
}

export function depthQuadDiscontinuous(depths) {
  const min = Math.min(...depths), max = Math.max(...depths);
  return min === 0 ? max > 0 : max / min > 1.15 && max - min > 0.75;
}

const DEPTH_VERT = `#version 300 es
precision highp float;
uniform highp sampler2D uDepthMap;
uniform mat4 uVP;
uniform mat3 uThenBasis;
uniform vec3 uPosition;
uniform vec2 uThenScale;
out vec2 vUV;
void main() {
  ivec2 size = textureSize(uDepthMap, 0);
  ivec2 cell = ivec2(gl_InstanceID % (size.x - 1), gl_InstanceID / (size.x - 1));
  float a = texelFetch(uDepthMap, cell, 0).r;
  float b = texelFetch(uDepthMap, cell + ivec2(1,0), 0).r;
  float c = texelFetch(uDepthMap, cell + ivec2(0,1), 0).r;
  float d = texelFetch(uDepthMap, cell + ivec2(1,1), 0).r;
  float lo = min(min(a,b),min(c,d)), hi = max(max(a,b),max(c,d));
  if ((lo == 0.0 && hi > 0.0) || (lo > 0.0 && hi / lo > 1.15 && hi - lo > 0.75)) {
    gl_Position = vec4(2,2,2,1); vUV = vec2(0); return;
  }
  const ivec2 corners[6] = ivec2[6](ivec2(0,0),ivec2(1,0),ivec2(1,1),ivec2(0,0),ivec2(1,1),ivec2(0,1));
  ivec2 pixel = cell + corners[gl_VertexID];
  vUV = (vec2(pixel) + 0.5) / vec2(size);
  float depth = texelFetch(uDepthMap, pixel, 0).r;
  vec3 ray = uThenBasis * vec3((vUV * vec2(2,-2) + vec2(-1,1)) * uThenScale, 1);
  gl_Position = uVP * (depth == 0.0 ? vec4(ray,0) : vec4(uPosition + ray * depth,1));
  // Infinite directions lie on the far plane; orthographic directions have w=0
  // and naturally produce no area, leaving the proxy filler visible.
  if (depth == 0.0) gl_Position.z = gl_Position.w * 0.999999;
}`;
const IMAGE_FRAG = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uImage;
uniform vec2 uTexel;
uniform float uBlur, uAlpha;
out vec4 outColor;
void main() {
  vec3 color = vec3(0);
  for (int x=-1; x<=1; x++) for (int y=-1; y<=1; y++)
    color += texture(uImage, vUV + vec2(x,y) * uTexel * uBlur).rgb / 9.0;
  outColor = vec4(color,uAlpha);
}`;

const BACKDROP_VERT = `#version 300 es
out vec2 vUV;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUV = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
const BACKDROP_FRAG = `#version 300 es
precision highp float;
in vec2 vUV;
out vec4 outColor;
uniform sampler2D uImage;
uniform mat3 uNowBasis, uThenBasis;
uniform vec3 uDelta;
uniform vec2 uNowScale, uThenScale, uTexel;
uniform float uDepth, uOrtho, uBlur, uAlpha;
void main() {
  vec2 xy = (vUV * 2.0 - 1.0) * uNowScale;
  vec3 lateral = uNowBasis * vec3(xy, 0.0);
  vec3 origin = uDelta + lateral * uOrtho;
  vec3 ray = uNowBasis[2] + lateral * (1.0 - uOrtho);
  float denom = dot(ray, uThenBasis[2]);
  float t = (uDepth - dot(origin, uThenBasis[2])) / max(denom, 0.000001);
  vec3 p = origin + ray * t;
  float z = dot(p, uThenBasis[2]);
  vec2 uv = 0.5 + vec2(dot(p, uThenBasis[0]), dot(p, uThenBasis[1])) / (2.0 * max(z, 0.000001) * uThenScale);
  vec3 color = vec3(61.0 / 255.0);
  if (denom > 0.000001 && t > 0.0 && all(greaterThanEqual(uv, vec2(0))) && all(lessThanEqual(uv, vec2(1)))) {
    // ImageBitmap rows are top-down; UNPACK_FLIP_Y_WEBGL does not flip bitmaps.
    uv.y = 1.0 - uv.y;
    color = vec3(0);
    for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) {
      color += texture(uImage, uv + vec2(float(x), float(y)) * uTexel * uBlur).rgb / 9.0;
    }
  }
  outColor = vec4(color, uAlpha);
}`;

function compileShaderPair(gl, vsSrc, fsSrc) {
  const compile = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      gl.deleteShader(s);
      return null;
    }
    return s;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

function compileProgram(gl) {
  const prog = compileShaderPair(gl, VERT_SRC, FRAG_SRC);
  if (!prog) return null;
  return { prog, uVP: gl.getUniformLocation(prog, 'uVP') };
}

function hexRgba(hex, alpha = 1) {
  const v = parseInt(hex.replace('#', ''), 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255, alpha];
}

function terrainBiomeColor(y, minY, spanY) {
  const norm = clamp((y - minY) / Math.max(1, spanY), 0, 1);
  if (y <= 62) return [0.16 + norm * 0.08, 0.34 + norm * 0.14, 0.58 + norm * 0.16];
  if (y > 112) return [0.68 + norm * 0.18, 0.73 + norm * 0.18, 0.78 + norm * 0.16];
  if (y > 92) return [0.42 + norm * 0.16, 0.45 + norm * 0.15, 0.48 + norm * 0.14];
  return [0.21 + norm * 0.20, 0.42 + norm * 0.22, 0.24 + norm * 0.12];
}

/**
 * Builds a shaded 3D Minecraft block-stepped terrain triangle buffer (pos3 + rgba4 = 7 floats/vertex).
 */
function buildTerrainMeshData(terrain) {
  if (!terrain || !terrain.width || !terrain.depth || !terrain.heights?.length) return null;
  const { width: w, depth: d, step, min_x: minX, min_z: minZ, min_y: minY, max_y: maxY, heights: h } = terrain;
  const spanY = Math.max(1, maxY - minY);
  const stride = Math.max(1, Math.ceil(Math.max(w, d) / 140));
  const blockSize = step * stride;
  const verts = [];

  const pushQuad = (p0, p1, p2, p3, r, g, b, a = 0.94) => {
    verts.push(
      p0[0], p0[1], p0[2], r, g, b, a,
      p1[0], p1[1], p1[2], r, g, b, a,
      p2[0], p2[1], p2[2], r, g, b, a,
      p0[0], p0[1], p0[2], r, g, b, a,
      p2[0], p2[1], p2[2], r, g, b, a,
      p3[0], p3[1], p3[2], r, g, b, a,
    );
  };

  const sampleH = (gx, gz) => {
    if (gx < 0 || gz < 0 || gx >= w || gz >= d) return -32768;
    return h[gz * w + gx];
  };

  for (let gz = 0; gz < d; gz += stride) {
    for (let gx = 0; gx < w; gx += stride) {
      const y = sampleH(gx, gz);
      if (y <= -32000) continue;
      const x0 = minX + gx * step, x1 = x0 + blockSize;
      const z0 = minZ + gz * step, z1 = z0 + blockSize;
      const topY = y + 1;
      const [br, bg, bb] = terrainBiomeColor(y, minY, spanY);
      const checker = (((gx / stride) ^ (gz / stride)) & 1) ? 0.96 : 1.03;
      const contour = (y % 8 === 0) ? 0.91 : 1.0;
      const tr = clamp(br * checker * contour, 0, 1);
      const tg = clamp(bg * checker * contour, 0, 1);
      const tb = clamp(bb * checker * contour, 0, 1);

      // Top face (+Y)
      pushQuad([x0, topY, z0], [x0, topY, z1], [x1, topY, z1], [x1, topY, z0], tr, tg, tb, 0.95);

      // 4 vertical cliff skirts to neighboring columns so height differences have real 3D volume
      const neighbors = [
        [sampleH(gx - stride, gz), [x0, topY, z0], [x0, topY, z1], 0.72], // -X West
        [sampleH(gx + stride, gz), [x1, topY, z1], [x1, topY, z0], 0.82], // +X East
        [sampleH(gx, gz - stride), [x1, topY, z0], [x0, topY, z0], 0.66], // -Z North
        [sampleH(gx, gz + stride), [x0, topY, z1], [x1, topY, z1], 0.88], // +Z South
      ];
      for (const [ny, a, b, shade] of neighbors) {
        const botY = ny <= -32000 ? Math.max(minY - 2, topY - 6) : ny + 1;
        if (botY < topY) {
          pushQuad(
            a,
            [a[0], botY, a[2]],
            [b[0], botY, b[2]],
            b,
            tr * shade,
            tg * shade,
            tb * shade,
            0.95,
          );
        }
      }
    }
  }
  return new Float32Array(verts);
}

export function createViewport(canvas, hudCanvas, callbacks, renderedBgImg = null, { root } = {}) {
  const wrapper = canvas.parentElement;
  const ownerDocument = canvas.ownerDocument ?? globalThis.document;
  const events = ownerDocument.defaultView ?? globalThis.window;
  const listeners = new AbortController();
  const listen = (target, type, callback, options) => {
    target.addEventListener(type, callback, { ...options, signal: listeners.signal });
  };
  let disposed = false;
  let pointerId;
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: true, premultipliedAlpha: false });
  const fallbackCtx = gl ? null : canvas.getContext('2d');
  const hudCtx = hudCanvas.getContext('2d');
  let contextLost = false;
  const isContextLost = () => contextLost || gl?.isContextLost?.();
  let glProg, glBuffers;
  let transformMode = 'move';
  let shadingMode = 'solid'; // 'solid' (heightmap) | 'rendered' (real Minecraft client frames)
  let hasRenderedBackdrop = false;
  let backdropProg, backdropVao, backdropUniforms;
  let pendingBackdrop = null, backdrop = null, previousBackdrop = null, fadeStarted = 0;
  let meshProg, copyProg, meshU, copyU;
  let composite = null;
  const deleteFrame = frame => { if (frame) { gl.deleteTexture(frame.texture); if (frame.depthTexture) gl.deleteTexture(frame.depthTexture); } };
  let renderRaf = null, viewNotificationPending = false;
  // Kept bounded for performance.now() profiling through the viewport API.
  const renderTimings = [];
  if (renderedBgImg) renderedBgImg.hidden = true;

  function initGlResources() {
    if (!gl || isContextLost()) return;
    const uniforms = (program, names) => Object.fromEntries(
      names.map(name => [name, gl.getUniformLocation(program, name)]),
    );
    glProg = compileProgram(gl);
    backdropProg = compileShaderPair(gl, BACKDROP_VERT, BACKDROP_FRAG);
    backdropVao = backdropProg ? gl.createVertexArray() : null;
    backdropUniforms = backdropProg && uniforms(backdropProg, [
      'uImage', 'uNowBasis', 'uThenBasis', 'uDelta', 'uNowScale', 'uThenScale',
      'uTexel', 'uDepth', 'uOrtho', 'uBlur', 'uAlpha',
    ]);
    meshProg = compileShaderPair(gl, DEPTH_VERT, IMAGE_FRAG);
    copyProg = compileShaderPair(gl, BACKDROP_VERT, IMAGE_FRAG);
    meshU = meshProg && uniforms(meshProg, [
      'uDepthMap', 'uVP', 'uThenBasis', 'uPosition', 'uThenScale', 'uImage', 'uTexel', 'uBlur', 'uAlpha',
    ]);
    copyU = copyProg && uniforms(copyProg, ['uImage', 'uTexel', 'uBlur', 'uAlpha']);
    if (!glProg) return;
    glBuffers = {
      terrainVao: gl.createVertexArray(),
      terrainBuf: gl.createBuffer(),
      terrainCount: 0,
      dynVao: gl.createVertexArray(),
      dynBuf: gl.createBuffer(),
      triVao: gl.createVertexArray(),
      triBuf: gl.createBuffer(),
      // Live terrain: one vertex buffer per chunk, sharing a quad index buffer.
      tileIndexBuf: gl.createBuffer(),
      tileIndexQuads: 0,
      tiles: new Map(),
    };
    for (const [vao, buf] of [
      [glBuffers.terrainVao, glBuffers.terrainBuf],
      [glBuffers.dynVao, glBuffers.dynBuf],
      [glBuffers.triVao, glBuffers.triBuf],
    ]) {
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
    }
    gl.bindVertexArray(null);
  }
  initGlResources();

  function releaseGlResources(deleteGpuResources) {
    clearRenderedBackdrop(deleteGpuResources);
    if (deleteGpuResources) {
      if (glBuffers) {
        for (const key of glBuffers.tiles.keys()) dropTileBuffers(key);
        for (const buffer of [glBuffers.terrainBuf, glBuffers.dynBuf, glBuffers.triBuf, glBuffers.tileIndexBuf]) gl.deleteBuffer(buffer);
        for (const vao of [glBuffers.terrainVao, glBuffers.dynVao, glBuffers.triVao]) gl.deleteVertexArray(vao);
      }
      if (backdropVao) gl.deleteVertexArray(backdropVao);
      for (const program of [glProg?.prog, backdropProg, meshProg, copyProg]) if (program) gl.deleteProgram(program);
    }
    glProg = glBuffers = null;
    backdropProg = backdropVao = backdropUniforms = null;
    meshProg = copyProg = meshU = copyU = null;
  }

  /** The shared index buffer covers the largest chunk mesh; grown in steps. */
  function ensureQuadIndices(quads) {
    if (quads <= glBuffers.tileIndexQuads) return;
    const size = Math.max(4096, 2 ** Math.ceil(Math.log2(quads)));
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, glBuffers.tileIndexBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, quadIndices(size), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    glBuffers.tileIndexQuads = size;
  }

  function dropTileBuffers(key) {
    const entry = glBuffers?.tiles.get(key);
    if (!entry) return;
    gl.deleteVertexArray(entry.vao);
    gl.deleteBuffer(entry.vbo);
    glBuffers.tiles.delete(key);
  }

  /** Uploads rebuilt chunk meshes from the live terrain store (see terrain-live.js). */
  function applyTerrainChanges(store, changes) {
    if (disposed) return;
    state.liveTerrain = store;
    if (glBuffers && !isContextLost()) {
      for (const key of changes.removed ?? []) dropTileBuffers(key);
      for (const key of changes.dirty ?? []) {
        const chunk = store.chunks.get(key);
        if (!chunk) {
          dropTileBuffers(key);
          continue;
        }
        const mesh = buildChunkMesh(store, chunk);
        ensureQuadIndices(mesh.quads);
        let entry = glBuffers.tiles.get(key);
        if (!entry) {
          entry = { vao: gl.createVertexArray(), vbo: gl.createBuffer(), quads: 0 };
          gl.bindVertexArray(entry.vao);
          gl.bindBuffer(gl.ARRAY_BUFFER, entry.vbo);
          gl.enableVertexAttribArray(0);
          gl.vertexAttribPointer(0, 3, gl.FLOAT, false, VERTEX_BYTES, 0);
          gl.enableVertexAttribArray(1);
          gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, VERTEX_BYTES, 12);
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, glBuffers.tileIndexBuf);
          gl.bindVertexArray(null);
          glBuffers.tiles.set(key, entry);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.vbo);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.data, gl.STATIC_DRAW);
        entry.quads = mesh.quads;
      }
    }
    render();
  }

  function hasLiveTerrain() {
    return Boolean(state.liveTerrain?.size);
  }

  /** Terrain surface Y at a column, from the live map or the overview heightmap. */
  function terrainHeightAt(x, z) {
    if (hasLiveTerrain()) return state.liveTerrain.heightAt(x, z);
    const t = state.terrain;
    if (!t) return null;
    const gx = Math.floor((x - t.min_x) / t.step);
    const gz = Math.floor((z - t.min_z) / t.step);
    if (gx < 0 || gz < 0 || gx >= t.width || gz >= t.depth) return null;
    const h = t.heights[gz * t.width + gx];
    return h > -32000 ? h : null;
  }

  function terrainMinY() {
    if (hasLiveTerrain() && Number.isFinite(state.liveTerrain.minY)) return state.liveTerrain.minY;
    return state.terrain && Number.isFinite(state.terrain.min_y) ? state.terrain.min_y : null;
  }

  let state = {
    track: null,
    selected: 0,
    selectedSet: new Set([0]),
    playhead: 0,
    terrain: null,
    liveTerrain: null,
    entities: [],
    trajectories: [],
    markers: [],
    showTerrain: true,
    showEntities: true,
    showGizmo: true,
    showMasks: true,
    replayMs: 0,
    maskSchedule: { mode: 'off', boxes: [] },
    selectedMaskId: null,
  };

  let draftMaskBox = null;

  let lastTerrainRef = null;
  let hasFramedOnce = false;

  // Viewport Camera State
  const orbit = {
    target: [0, 82, 0],
    yaw: -35,
    pitch: 28,
    distance: 48,
    fovDeg: 55,
    ortho: false,
    alignedAxis: null, // e.g. '+Y', '-Z', '+X'
    userOrthoPref: false,
  };

  let viewMode = 'orbit'; // 'orbit' | 'camera'
  let lockCameraToView = true;
  let activeHandleTarget = null; // null (keyframe pose) | { index, side: 'in' | 'out' }
  let hoverInfo = null;

  // Active interaction / Blender modal state
  // pointerDrag: { kind: 'orbit' | 'pan' | 'gizmoAxis' | 'gizmoPlane' | 'gizmoFree' | 'handleDrag' }
  let pointerDrag = null;
  // modal: { kind: 'grab' | 'rotate' | 'fly', ... }
  let modal = null;
  const flyKeys = new Set();
  let flyRaf = null, flyLastNow = 0, flySpeed = 24;

  function getActiveViewCamera() {
    if (viewMode === 'camera' && state.track?.keyframes?.length) {
      const sample = sampleTrack(state.track, state.playhead) ?? { pose: state.track.keyframes[state.selected]?.pose };
      if (sample?.pose) {
        return buildViewCamera({
          position: sample.pose.position,
          rotation: sample.pose.rotation,
          fovDeg: sample.pose.fov_deg,
          ortho: false,
        });
      }
    }
    return orbitStateToCamera(orbit);
  }

  function syncOrbitFromCameraPose(pose) {
    const [yaw, pitch] = toYawPitchRoll(pose.rotation);
    const { forward } = cameraBasis(pose.rotation);
    const curDist = clamp(dist3(pose.position, orbit.target), 8, 90);
    orbit.yaw = yaw;
    orbit.pitch = clamp(pitch, -89.5, 89.5);
    orbit.distance = curDist;
    orbit.target = add3(pose.position, scale3(forward, curDist));
  }

  function applyOrbitToLockedCamera(beforeSnapshot = null) {
    if (viewMode !== 'camera' || !lockCameraToView || !state.track) return;
    const cam = orbitStateToCamera(orbit);
    callbacks.editCameraPose?.(cam.position, orbit.yaw, orbit.pitch, null, beforeSnapshot);
  }

  function setCameraView(enabled) {
    const next = enabled ?? (viewMode !== 'camera');
    if (next && state.track?.keyframes?.length) {
      const sample = sampleTrack(state.track, state.playhead);
      if (sample?.pose) syncOrbitFromCameraPose(sample.pose);
      viewMode = 'camera';
    } else {
      if (viewMode === 'camera' && state.track?.keyframes?.length) {
        const sample = sampleTrack(state.track, state.playhead);
        if (sample?.pose) syncOrbitFromCameraPose(sample.pose);
      }
      viewMode = 'orbit';
    }
    notifyViewStateChange();
    render();
  }

  function setLockCameraToView(locked) {
    lockCameraToView = Boolean(locked);
    notifyViewStateChange();
    render();
  }

  function alignActiveCameraToView() {
    if (!state.track) return;
    const cam = getActiveViewCamera();
    const [yaw, pitch] = toYawPitchRoll(cam.rotation);
    const before = callbacks.begin?.();
    callbacks.editCameraPose?.(cam.position, yaw, pitch, null, before, true, '已將攝影機對齊至目前 3D 視角 (Ctrl+Alt+0)');
    syncOrbitFromCameraPose({ position: cam.position, rotation: fromYawPitchRoll(yaw, pitch, 0) });
    viewMode = 'camera';
    notifyViewStateChange();
    render();
  }

  function snapAxisView(axisId) {
    if (viewMode === 'camera') viewMode = 'orbit';
    // Clicking the same axis again flips to opposite (Blender convention)
    if (orbit.alignedAxis === axisId) {
      axisId = (axisId.startsWith('+') ? '-' : '+') + axisId.slice(1);
    }
    orbit.alignedAxis = axisId;
    orbit.ortho = true;
    if (axisId === '+Y') { orbit.yaw = 0; orbit.pitch = 89.85; }
    else if (axisId === '-Y') { orbit.yaw = 0; orbit.pitch = -89.85; }
    else if (axisId === '-Z') { orbit.yaw = 0; orbit.pitch = 0; }
    else if (axisId === '+Z') { orbit.yaw = 180; orbit.pitch = 0; }
    else if (axisId === '+X') { orbit.yaw = -90; orbit.pitch = 0; }
    else if (axisId === '-X') { orbit.yaw = 90; orbit.pitch = 0; }
    notifyViewStateChange();
    render();
  }

  function toggleOrtho() {
    if (viewMode === 'camera') viewMode = 'orbit';
    orbit.ortho = !orbit.ortho;
    orbit.userOrthoPref = orbit.ortho;
    if (!orbit.ortho) orbit.alignedAxis = null;
    notifyViewStateChange();
    render();
  }

  function frameBounds(points) {
    if (!points.length) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of points) {
      if (!p) continue;
      if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
      if (p[2] < minZ) minZ = p[2]; if (p[2] > maxZ) maxZ = p[2];
    }
    if (!Number.isFinite(minX)) return;
    orbit.target = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
    const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
    orbit.distance = clamp(Math.max(16, diag * 1.15), 8, 900);
    if (viewMode === 'camera') viewMode = 'orbit';
    notifyViewStateChange();
    render();
  }

  function frameSelected() {
    const maskBox = state.selectionKind === 'mask' && state.selectedMaskId
      ? state.maskSchedule?.boxes?.find(b => b.id === state.selectedMaskId) : null;
    if (maskBox) {
      frameBounds([maskBox.min, maskBox.max.map(v => v + 1)]);
      return;
    }
    const key = state.track?.keyframes?.[state.selected];
    if (!key) return;
    const f = cameraBasis(key.pose.rotation).forward;
    orbit.target = [...key.pose.position];
    orbit.distance = Math.min(orbit.distance, 26);
    if (viewMode === 'camera') viewMode = 'orbit';
    void f;
    notifyViewStateChange();
    render();
  }

  function frameAll() {
    const pts = [];
    if (state.track?.keyframes?.length) {
      for (const k of state.track.keyframes) {
        pts.push(k.pose.position);
        if (k.position_in) pts.push(k.position_in);
        if (k.position_out) pts.push(k.position_out);
      }
    }
    if (state.showEntities && state.entities?.length) {
      for (const e of state.entities.slice(0, 16)) {
        if (e.is_player) pts.push(e.position);
      }
    }
    frameBounds(pts);
  }

  function getViewState() {
    // Blender wording: "User Perspective", "Top Orthographic", "Camera Perspective"
    let label = orbit.ortho ? 'User Orthographic' : 'User Perspective';
    if (viewMode === 'camera') {
      label = lockCameraToView ? 'Camera Perspective · 鎖定鏡頭' : 'Camera Perspective';
    } else if (orbit.alignedAxis === '+Y') label = 'Top Orthographic';
    else if (orbit.alignedAxis === '-Y') label = 'Bottom Orthographic';
    else if (orbit.alignedAxis === '-Z') label = 'Front Orthographic';
    else if (orbit.alignedAxis === '+Z') label = 'Back Orthographic';
    else if (orbit.alignedAxis === '+X') label = 'Right Orthographic';
    else if (orbit.alignedAxis === '-X') label = 'Left Orthographic';
    return {
      viewMode,
      shadingMode,
      transformMode,
      interacting: Boolean(modal || pointerDrag),
      ortho: orbit.ortho,
      alignedAxis: orbit.alignedAxis,
      lockCameraToView,
      label,
      activeCamera: getActiveViewCamera(),
      viewportSize: [Math.max(160, wrapper.clientWidth || 800), Math.max(90, wrapper.clientHeight || 450)],
      centerChunk: [Math.floor(orbit.target[0] / 16), Math.floor(orbit.target[2] / 16)],
      spanBlocks: orbit.distance * 2,
      modalText: formatModalStatus(),
    };
  }

  /**
   * Screen-space (viewport CSS px) positions of every interactive handle, taken from the same
   * geometry the hit test uses. For automation and tests; the editor UI does not call it.
   */
  function getHandleScreenPoints() {
    const width = Math.max(1, wrapper.clientWidth), height = Math.max(1, wrapper.clientHeight);
    const cam = getActiveViewCamera();
    const xy = p => ({ x: p.x, y: p.y, inFront: p.inFront });
    const gizmoPoints = (origin, planeNormals) => {
      const gizmo = computeGizmoGeometry(origin, cam, width, height);
      if (!gizmo) return null;
      return {
        center: xy(gizmo.center),
        axes: Object.fromEntries(gizmo.axes.map(a => [a.axis, xy(a.tip)])),
        planes: Object.fromEntries(gizmo.planes.filter(pl => planeNormals.includes(pl.normal)).map(pl => [pl.normal, { x: pl.mid.x, y: pl.mid.y, inFront: pl.inFront }])),
      };
    };
    const key = state.track?.keyframes?.[state.selected];
    const maskBox = selectedMaskBox();
    return {
      width, height,
      keyframes: (state.track?.keyframes ?? []).map(k => xy(projectPoint(k.pose.position, cam, width, height))),
      gizmo: key && transformMode === 'move' && state.showGizmo && !maskBox && viewMode !== 'camera' ? gizmoPoints(key.pose.position, ['y']) : null,
      rings: Object.fromEntries(rotationRings(cam, width, height).map(r => [r.axis, r.points.map(xy)])),
      maskGizmo: maskGizmoBox() ? gizmoPoints(maskBoxCenter(maskGizmoBox()), ['x', 'y', 'z']) : null,
      maskFaces: maskBox ? maskFaceHandles(maskBox).map(f => ({ id: f.id, ...xy(projectPoint(f.center, cam, width, height)) })) : [],
    };
  }

  function setShadingMode(mode) {
    if (!['solid', 'rendered'].includes(mode)) return;
    shadingMode = mode;
    if (mode === 'solid' && renderRaf !== null) {
      cancelAnimationFrame(renderRaf);
      renderRaf = null;
      viewNotificationPending = false;
    }
    if (renderedBgImg) {
      renderedBgImg.hidden = true;
    }
    notifyViewStateChange();
    render();
  }

  function cycleShadingMode() {
    setShadingMode(shadingMode === 'solid' ? 'rendered' : 'solid');
  }

  function clearRenderedBackdrop(deleteGpuResources) {
    pendingBackdrop?.bitmap.close();
    pendingBackdrop = null;
    if (deleteGpuResources) {
      for (const old of [backdrop, previousBackdrop]) deleteFrame(old);
      if (composite) {
        gl.deleteFramebuffer(composite.fbo); gl.deleteTexture(composite.texture); gl.deleteRenderbuffer(composite.depth);
      }
    }
    composite = backdrop = previousBackdrop = null;
    hasRenderedBackdrop = false;
  }

  function setRenderedBackdrop(frame) {
    if (!frame) {
      clearRenderedBackdrop(gl && !isContextLost());
    } else if (disposed || !backdropProg || isContextLost()) {
      frame.bitmap.close();
      return;
    } else {
      pendingBackdrop?.bitmap.close();
      pendingBackdrop = frame;
    }
    render();
  }

  function drawBackdrop(cam, width, height) {
    if (!backdropProg) return;
    if (pendingBackdrop) {
      const frame = pendingBackdrop;
      pendingBackdrop = null;
      const texture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame.bitmap);
      frame.bitmap.close();
      let depthTexture = null;
      if (frame.depth && meshProg && copyProg) {
        depthTexture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, depthTexture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, frame.depth.width, frame.depth.height, 0, gl.RED, gl.FLOAT, frame.depth.data);
      }
      deleteFrame(previousBackdrop);
      previousBackdrop = backdrop;
      backdrop = { ...frame, texture, depthTexture, camera: renderedFrameCamera(frame.pose) };
      fadeStarted = performance.now();
      hasRenderedBackdrop = true;
    }
    if (!backdrop) return;
    gl.disable(gl.DEPTH_TEST);
    // Crossfade RGB while keeping the already opaque background opaque.
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(backdropProg);
    gl.bindVertexArray(backdropVao);
    const u = backdropUniforms;
    const basis = c => [...c.right, ...c.up, ...c.forward];
    const nowScale = cam.ortho ? cam.orthoHalfHeight : Math.tan(cam.fovDeg * Math.PI / 360);
    gl.uniformMatrix3fv(u.uNowBasis, false, basis(cam));
    gl.uniform2f(u.uNowScale, nowScale * width / height, nowScale);
    gl.uniform1f(u.uOrtho, cam.ortho ? 1 : 0);
    gl.uniform1i(u.uImage, 0);
    gl.activeTexture(gl.TEXTURE0);
    const draw = (frame, alpha) => {
      const useMesh = frame.depthTexture && frame.depth.width > 1 && frame.depth.height > 1;
      if (useMesh) {
        if (!composite) composite = { fbo: gl.createFramebuffer(), texture: gl.createTexture(), depth: gl.createRenderbuffer() };
        gl.bindFramebuffer(gl.FRAMEBUFFER, composite.fbo);
        if (composite.width !== canvas.width || composite.height !== canvas.height) {
          composite.width = canvas.width; composite.height = canvas.height;
          gl.bindTexture(gl.TEXTURE_2D, composite.texture);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, canvas.width, canvas.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, composite.texture, 0);
          gl.bindRenderbuffer(gl.RENDERBUFFER, composite.depth);
          gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, canvas.width, canvas.height);
          gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, composite.depth);
        }
        gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      }
      gl.useProgram(backdropProg);
      gl.disable(gl.DEPTH_TEST);
      gl.depthMask(false);
      const old = frame.camera, depth = Math.max(0.5, frame.proxyDepth ?? 48);
      const tan = Math.tan(old.fovDeg * Math.PI / 360);
      const delta = sub3(cam.position, old.position);
      const motion = len3(sub3(cam.forward, old.forward)) + len3(sub3(cam.right, old.right)) / 2 + len3(delta) / depth;
      const blur = clamp(motion * 8 + (pointerDrag || modal?.kind === 'fly' ? 0.6 : 0), 0, 3);
      gl.bindTexture(gl.TEXTURE_2D, frame.texture);
      gl.uniformMatrix3fv(u.uThenBasis, false, basis(old));
      gl.uniform3fv(u.uDelta, delta);
      gl.uniform2f(u.uThenScale, tan * old.aspect, tan);
      gl.uniform2f(u.uTexel, 1 / frame.pose.width, 1 / frame.pose.height);
      gl.uniform1f(u.uDepth, depth);
      gl.uniform1f(u.uBlur, blur);
      gl.uniform1f(u.uAlpha, useMesh ? 1 : alpha);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (useMesh) {
        gl.useProgram(meshProg);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(true);
        gl.uniformMatrix4fv(meshU.uVP, false, mat4Mul(mat4Projection(cam, width, height), mat4View(cam)));
        gl.uniformMatrix3fv(meshU.uThenBasis, false, basis(old));
        gl.uniform3fv(meshU.uPosition, old.position);
        gl.uniform2f(meshU.uThenScale, tan * old.aspect, tan);
        gl.uniform1i(meshU.uImage, 0);
        gl.uniform2f(meshU.uTexel, 1 / frame.pose.width, 1 / frame.pose.height);
        gl.uniform1f(meshU.uBlur, blur); gl.uniform1f(meshU.uAlpha, 1);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, frame.depthTexture);
        gl.uniform1i(meshU.uDepthMap, 1);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, (frame.depth.width - 1) * (frame.depth.height - 1));
        gl.activeTexture(gl.TEXTURE0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.disable(gl.DEPTH_TEST);
        gl.depthMask(false);
        gl.useProgram(copyProg);
        gl.bindTexture(gl.TEXTURE_2D, composite.texture);
        gl.uniform1i(copyU.uImage, 0); gl.uniform2f(copyU.uTexel, 0, 0);
        gl.uniform1f(copyU.uBlur, 0); gl.uniform1f(copyU.uAlpha, alpha);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };
    const fade = backdrop.interactive ? 1 : clamp((performance.now() - fadeStarted) / 120, 0, 1);
    if (previousBackdrop && fade < 1) { draw(previousBackdrop, 1); draw(backdrop, fade); render(); }
    else {
      draw(backdrop, 1);
      deleteFrame(previousBackdrop);
      previousBackdrop = null;
    }
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.DEPTH_TEST);
  }

  function formatModalStatus() {
    if (!modal) return '';
    if (modal.kind === 'grab') {
      const d = modal.currentDelta ?? [0, 0, 0];
      const constraintName = modal.constraint
        ? `${modal.local ? '局部' : '全域'} ${modal.plane ? `平面 ¬${modal.axis.toUpperCase()}` : `${modal.axis.toUpperCase()} 軸`}`
        : '視角平面';
      const numStr = modal.numInput ? ` [輸入: ${modal.numInput}]` : '';
      return `${modal.maskBoxId ? '移動遮罩盒（整格吸附）' : '移動'} Grab (${constraintName})${numStr}: Δ(${d[0].toFixed(2)}, ${d[1].toFixed(2)}, ${d[2].toFixed(2)}) · LMB/Enter 確認 · RMB/Esc 取消 · X/Y/Z 鎖定軸 · Shift+軸 鎖定平面`;
    }
    if (modal.kind === 'rotate') {
      const ring = modal.axis ? GIMBAL_RINGS[modal.axis] : null;
      const numStr = modal.numInput ? ` [輸入: ${modal.numInput}]` : '';
      const change = ring ? `Δ${ring.label} ${formatDelta(modal.delta)}` : `視圖軸 Δ${formatDelta(modal.delta)}`;
      return `旋轉 ${formatAbsoluteAngles(modal.angles)} · ${change}${numStr} · X=Pitch（偏航後的右軸） Y=Yaw（世界 Y 軸） Z=Roll（前向軸），再按一次回到視圖軸 · Shift 微調 · Ctrl 吸附 5° · Enter 確認 / Esc 取消`;
    }
    if (modal.kind === 'fly') {
      return `飛行導覽 Fly (速度 ${flySpeed.toFixed(0)} m/s) · WASD 移動 · E/Space 上升 · Q/C 下降 · 滾輪調速 · LMB/Enter 確認 · RMB/Esc 取消`;
    }
    return '';
  }

  function uploadTerrainIfChanged() {
    if (state.terrain === lastTerrainRef) return;
    lastTerrainRef = state.terrain;
    if (!gl || !glBuffers) return;
    const mesh = buildTerrainMeshData(state.terrain);
    if (!mesh || !mesh.length) {
      glBuffers.terrainCount = 0;
      return;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, glBuffers.terrainBuf);
    gl.bufferData(gl.ARRAY_BUFFER, mesh, gl.STATIC_DRAW);
    glBuffers.terrainCount = mesh.length / 7;
  }

  function referenceGridY() {
    const key = state.track?.keyframes?.[state.selected];
    if (state.terrain && Number.isFinite(state.terrain.min_y)) {
      return clamp(Math.round((key?.pose.position[1] ?? 70) - 12), state.terrain.min_y, state.terrain.max_y + 2);
    }
    return Math.round((key?.pose.position[1] ?? orbit.target[1]) - 10);
  }

  function raycastTerrainBlock(ray) {
    const maxDist = clamp(orbit.distance * 4 + 120, 120, 480);
    const hasSurface = hasLiveTerrain() || Boolean(state.terrain);
    if (hasSurface) {
      let prevT = 0.5;
      let prevAbove = null;
      for (let t = 0.5; t <= maxDist; t += 0.75) {
        const p = add3(ray.origin, scale3(ray.dir, t));
        const h = terrainHeightAt(p[0], p[2]);
        if (h === null) {
          prevAbove = null;
          prevT = t;
          continue;
        }
        const above = p[1] - h;
        if (above <= 0 && prevAbove !== null && prevAbove >= 0) {
          let lo = prevT, hi = t;
          for (let it = 0; it < 6; it++) {
            const mid = (lo + hi) * 0.5;
            const mp = add3(ray.origin, scale3(ray.dir, mid));
            const mh = terrainHeightAt(mp[0], mp[2]);
            if (mh !== null && mp[1] <= mh) hi = mid;
            else lo = mid;
          }
          const hp = add3(ray.origin, scale3(ray.dir, hi));
          const hh = terrainHeightAt(hp[0], hp[2]) ?? hp[1];
          return [Math.floor(hp[0]), Math.floor(hh), Math.floor(hp[2])];
        }
        prevAbove = above;
        prevT = t;
      }
    }
    const fallbackY = state.showTerrain && terrainMinY() !== null ? Math.round(terrainMinY()) : referenceGridY();
    const planeHit = intersectRayPlane(ray, [0, fallbackY, 0], [0, 1, 0]);
    if (planeHit) return [Math.floor(planeHit[0]), Math.floor(fallbackY), Math.floor(planeHit[2])];
    return [Math.floor(orbit.target[0]), Math.floor(fallbackY), Math.floor(orbit.target[2])];
  }

  function intersectRayAABB(ray, bMin, bMax) {
    let tMin = -Infinity, tMax = Infinity;
    for (let i = 0; i < 3; i++) {
      const d = ray.dir[i];
      if (Math.abs(d) < 1e-8) {
        if (ray.origin[i] < bMin[i] || ray.origin[i] > bMax[i]) return null;
      } else {
        let t1 = (bMin[i] - ray.origin[i]) / d;
        let t2 = (bMax[i] - ray.origin[i]) / d;
        if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
        tMin = Math.max(tMin, t1);
        tMax = Math.min(tMax, t2);
        if (tMin > tMax) return null;
      }
    }
    const t = tMin >= 0 ? tMin : tMax;
    if (t < 0) return null;
    return { t, point: add3(ray.origin, scale3(ray.dir, t)) };
  }

  function maskFaceHandles(box) {
    const x0 = box.min[0], y0 = box.min[1], z0 = box.min[2];
    const x1 = box.max[0] + 1, y1 = box.max[1] + 1, z1 = box.max[2] + 1;
    const cx = (x0 + x1) * 0.5, cy = (y0 + y1) * 0.5, cz = (z0 + z1) * 0.5;
    return [
      { id: '-X', corner: 'min', axis: 0, normal: [-1, 0, 0], center: [x0, cy, cz] },
      { id: '+X', corner: 'max', axis: 0, normal: [1, 0, 0], center: [x1, cy, cz] },
      { id: '-Y', corner: 'min', axis: 1, normal: [0, -1, 0], center: [cx, y0, cz] },
      { id: '+Y', corner: 'max', axis: 1, normal: [0, 1, 0], center: [cx, y1, cz] },
      { id: '-Z', corner: 'min', axis: 2, normal: [0, 0, -1], center: [cx, cy, z0] },
      { id: '+Z', corner: 'max', axis: 2, normal: [0, 0, 1], center: [cx, cy, z1] },
    ];
  }

  function buildSceneLinesAndTris(cam) {
    const lines = []; // 7 floats per vertex (2 vertices per segment)
    const tris = [];  // 7 floats per vertex (3 vertices per triangle)

    const pushLine = (a, b, r, g, bCol, alpha = 1) => {
      lines.push(a[0], a[1], a[2], r, g, bCol, alpha, b[0], b[1], b[2], r, g, bCol, alpha);
    };
    const pushTri = (a, b, c, r, g, bCol, alpha = 1) => {
      tris.push(
        a[0], a[1], a[2], r, g, bCol, alpha,
        b[0], b[1], b[2], r, g, bCol, alpha,
        c[0], c[1], c[2], r, g, bCol, alpha,
      );
    };

    // 1. Blender-style 3D World Reference Grid around target
    const terrainFloor = state.showTerrain ? terrainMinY() : null;
    const gridY = terrainFloor !== null ? terrainFloor - 0.05 : referenceGridY();
    const span = clamp(Math.ceil(orbit.distance * 2.2 / 16) * 16, 48, 512);
    const step = span > 256 ? 16 : span > 96 ? 8 : 4;
    const cx = Math.round(orbit.target[0] / 16) * 16;
    const cz = Math.round(orbit.target[2] / 16) * 16;
    // The real client's frame already shows the ground; a floor grid on top only adds noise.
    const showGrid = !(shadingMode === 'rendered' && hasRenderedBackdrop);
    for (let x = cx - span; showGrid && x <= cx + span; x += step) {
      const isChunk = (x % 16 === 0);
      const isAxis = (x === 0);
      if (isAxis) pushLine([x, gridY, cz - span], [x, gridY, cz + span], 0.16, 0.56, 1.0, 0.8);
      else pushLine([x, gridY, cz - span], [x, gridY, cz + span], 0.33, 0.33, 0.33, isChunk ? 0.75 : 0.35);
    }
    for (let z = cz - span; showGrid && z <= cz + span; z += step) {
      const isChunk = (z % 16 === 0);
      const isAxis = (z === 0);
      if (isAxis) pushLine([cx - span, gridY, z], [cx + span, gridY, z], 1.0, 0.2, 0.32, 0.8);
      else pushLine([cx - span, gridY, z], [cx + span, gridY, z], 0.33, 0.33, 0.33, isChunk ? 0.75 : 0.35);
    }

    // Orbit Pivot 3D Crosshair (subtle)
    if (viewMode !== 'camera') {
      const s = clamp(orbit.distance * 0.022, 0.2, 2.5);
      const t = orbit.target;
      pushLine([t[0] - s, t[1], t[2]], [t[0] + s, t[1], t[2]], 1.0, 0.2, 0.32, 0.6);
      pushLine([t[0], t[1] - s, t[2]], [t[0], t[1] + s, t[2]], 0.55, 0.86, 0.0, 0.6);
      pushLine([t[0], t[1], t[2] - s], [t[0], t[1], t[2] + s], 0.16, 0.56, 1.0, 0.6);
    }

    // 2. Player & Entity Trajectories + 3D Live Entities
    if (state.showEntities) {
      for (const traj of state.trajectories ?? []) {
        if (!traj.samples || traj.samples.length < 2) continue;
        const [r, g, bCol, al] = traj.is_player ? [0.49, 0.71, 1.0, 0.68] : [0.55, 0.62, 0.72, 0.32];
        for (let i = 1; i < traj.samples.length; i++) {
          const a = traj.samples[i - 1], b = traj.samples[i];
          pushLine([a[1], a[2] + 0.1, a[3]], [b[1], b[2] + 0.1, b[3]], r, g, bCol, al);
        }
      }
      for (const ent of state.entities ?? []) {
        const [ex, ey, ez] = ent.position;
        const hw = ent.is_player ? 0.32 : 0.28;
        const h = ent.is_player ? 1.8 : 1.3;
        const [r, g, bCol] = ent.is_player ? [0.28, 0.62, 1.0] : [0.62, 0.70, 0.82];
        const corners = [
          [ex - hw, ey, ez - hw], [ex + hw, ey, ez - hw], [ex + hw, ey, ez + hw], [ex - hw, ey, ez + hw],
          [ex - hw, ey + h, ez - hw], [ex + hw, ey + h, ez - hw], [ex + hw, ey + h, ez + hw], [ex - hw, ey + h, ez + hw],
        ];
        for (let i = 0; i < 4; i++) {
          pushLine(corners[i], corners[(i + 1) % 4], r, g, bCol, 0.9);
          pushLine(corners[i + 4], corners[4 + ((i + 1) % 4)], r, g, bCol, 0.9);
          pushLine(corners[i], corners[i + 4], r, g, bCol, 0.9);
        }
        // Eye look vector
        const eyeY = ey + (ent.is_player ? 1.62 : h * 0.85);
        const lookRot = fromMinecraftAngles(ent.yaw ?? 0, ent.pitch ?? 0, 0);
        const lookDir = cameraBasis(lookRot).forward;
        pushLine([ex, eyeY, ez], add3([ex, eyeY, ez], scale3(lookDir, ent.is_player ? 2.6 : 1.4)), 0.98, 0.84, 0.42, 0.95);
      }
    }

    // 3. 3D Markers
    for (const m of state.markers ?? []) {
      if (!m.position) continue;
      const [mx, my, mz] = m.position;
      pushLine([mx, gridY, mz], [mx, my, mz], 0.05, 0.05, 0.05, 0.35);
      pushLine([mx - 0.4, my, mz], [mx + 0.4, my, mz], 0.05, 0.05, 0.05, 0.9);
      pushLine([mx, my - 0.4, mz], [mx, my + 0.4, mz], 0.05, 0.05, 0.05, 0.9);
      pushLine([mx, my, mz - 0.4], [mx, my, mz + 0.4], 0.05, 0.05, 0.05, 0.9);
    }

    // 3b. Block Mask Boxes (Blender object-outline colors: #ffaa40 selected active, #f15800 selected dimmed, grey unselected)
    if (state.showMasks) {
      const pushBox = (bMin, bMax, lineCol, lineAlpha, fillAlpha) => {
        const [x0, y0, z0] = bMin;
        const [x1, y1, z1] = [bMax[0] + 1, bMax[1] + 1, bMax[2] + 1];
        const c = [
          [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1],
          [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1],
        ];
        const [r, g, bCol] = lineCol;
        for (let i = 0; i < 4; i++) {
          pushLine(c[i], c[(i + 1) % 4], r, g, bCol, lineAlpha);
          pushLine(c[i + 4], c[4 + ((i + 1) % 4)], r, g, bCol, lineAlpha);
          pushLine(c[i], c[i + 4], r, g, bCol, lineAlpha);
        }
        if (fillAlpha > 0) {
          const faces = [
            [0, 1, 2, 3], [4, 5, 6, 7],
            [0, 1, 5, 4], [2, 3, 7, 6],
            [1, 2, 6, 5], [3, 0, 4, 7],
          ];
          for (const [a, b, d, e] of faces) {
            pushTri(c[a], c[b], c[d], r, g, bCol, fillAlpha);
            pushTri(c[a], c[d], c[e], r, g, bCol, fillAlpha);
          }
        }
      };

      const schedule = state.maskSchedule;
      const modeOff = !schedule || schedule.mode === 'off';
      for (const box of schedule?.boxes ?? []) {
        const isSel = box.id === state.selectedMaskId;
        const active = !modeOff && isBoxActiveAt(box, state.replayMs ?? 0);
        if (isSel) {
          pushBox(
            box.min, box.max,
            active ? [1.0, 0.667, 0.251] : [0.945, 0.345, 0.0],
            active ? 0.96 : 0.6,
            active ? 0.16 : 0.07,
          );
        } else {
          pushBox(
            box.min, box.max,
            active ? [0.72, 0.72, 0.72] : [0.46, 0.46, 0.46],
            active ? 0.75 : 0.35,
            active ? 0.09 : 0.03,
          );
        }
      }
      if (draftMaskBox) {
        pushBox(draftMaskBox.min, draftMaskBox.max, [1.0, 0.667, 0.251], 0.98, 0.2);
      }
    }

    // 4. 3D Camera Bezier Spline + Elevation Stalks + Camera Pyramids
    const keys = state.track?.keyframes ?? [];
    for (let i = 0; i < keys.length - 1; i++) {
      const a = keys[i], b = keys[i + 1];
      const p0 = a.pose.position;
      const p3 = b.pose.position;
      const p1 = a.position_out ?? p0.map((v, ax) => v + (p3[ax] - v) / 3);
      const p2 = b.position_in ?? p0.map((v, ax) => v + 2 * (p3[ax] - v) / 3);
      const steps = 32;
      let prev = p0;
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const cur = [0, 1, 2].map(ax => cubic(p0[ax], p1[ax], p2[ax], p3[ax], t));
        pushLine(prev, cur, 0.86, 0.86, 0.86, 0.9);
        prev = cur;
      }
    }

    // Helper to draw a Blender-style 3D Camera Pyramid
    const drawCameraPyramid = (pose, scaleLen, color, fillAlpha = 0) => {
      const { right, up, forward: fwd } = cameraBasis(pose.rotation);
      const halfH = Math.tan(clamp(pose.fov_deg, 15, 130) * Math.PI / 360) * scaleLen;
      const halfW = halfH * (16 / 9);
      const center = add3(pose.position, scale3(fwd, scaleLen));
      const tl = add3(center, add3(scale3(right, -halfW), scale3(up, halfH)));
      const tr = add3(center, add3(scale3(right, halfW), scale3(up, halfH)));
      const br = add3(center, add3(scale3(right, halfW), scale3(up, -halfH)));
      const bl = add3(center, add3(scale3(right, -halfW), scale3(up, -halfH)));
      const [r, g, bCol, al] = color;

      pushLine(pose.position, tl, r, g, bCol, al);
      pushLine(pose.position, tr, r, g, bCol, al);
      pushLine(pose.position, br, r, g, bCol, al);
      pushLine(pose.position, bl, r, g, bCol, al);
      pushLine(tl, tr, r, g, bCol, al);
      pushLine(tr, br, r, g, bCol, al);
      pushLine(br, bl, r, g, bCol, al);
      pushLine(bl, tl, r, g, bCol, al);

      // Blender's signature Up-Indicator Triangle above top edge of camera frame!
      const triBaseL = add3(center, add3(scale3(right, -halfW * 0.55), scale3(up, halfH * 1.12)));
      const triBaseR = add3(center, add3(scale3(right, halfW * 0.55), scale3(up, halfH * 1.12)));
      const triApex = add3(center, scale3(up, halfH * 1.62));
      pushLine(triBaseL, triBaseR, r, g, bCol, al);
      pushLine(triBaseR, triApex, r, g, bCol, al);
      pushLine(triApex, triBaseL, r, g, bCol, al);
      pushTri(triBaseL, triBaseR, triApex, r, g, bCol, Math.max(0.38, fillAlpha));

      if (fillAlpha > 0) {
        pushTri(tl, tr, br, r, g, bCol, fillAlpha);
        pushTri(tl, br, bl, r, g, bCol, fillAlpha);
      }
    };

    keys.forEach((k, idx) => {
      const pos = k.pose.position;
      // Height stalk down to reference grid or terrain surface
      let floorY = gridY;
      if (state.showTerrain) {
        const th = terrainHeightAt(pos[0], pos[2]);
        if (th !== null) floorY = th + 1;
      }
      pushLine(pos, [pos[0], floorY, pos[2]], 0.1, 0.1, 0.1, 0.35);

      const isActive = idx === state.selected;
      const isMulti = state.selectedSet?.has(idx);
      const col = isActive
        ? [1.0, 0.667, 0.25, 1.0] // Blender active object
        : isMulti
          ? [0.945, 0.345, 0.0, 0.95] // Blender selected object
          : [0.04, 0.04, 0.04, 0.85]; // unselected wire
      const pyrScale = clamp(dist3(pos, cam.position) * 0.045, 0.9, 4.2);
      if (viewMode !== 'camera' || !isActive) {
        drawCameraPyramid(k.pose, pyrScale, col, isActive ? 0.16 : 0.06);
      }
    });

    // Live playhead camera frustum (when not looking through it in Camera View)
    if (viewMode !== 'camera' && state.track?.keyframes?.length) {
      const sample = sampleTrack(state.track, state.playhead);
      if (sample?.pose) {
        const pyrScale = clamp(dist3(sample.pose.position, cam.position) * 0.055, 1.2, 5.0);
        drawCameraPyramid(sample.pose, pyrScale, [0.45, 0.62, 0.92, 0.95], 0.12);
      }
    }

    // 5. Modal Constraint Infinite Guide Line (Blender X / Y / Z axis line!)
    if (modal?.kind === 'grab' && modal.constraint && modal.startOrigin) {
      const axes = modal.axesDirs ?? [];
      for (const [axisKey, dir] of axes) {
        const [r, g, bCol] = hexRgba(AXIS_COLORS[axisKey], 0.92);
        pushLine(
          sub3(modal.startOrigin, scale3(dir, 2000)),
          add3(modal.startOrigin, scale3(dir, 2000)),
          r, g, bCol, 0.92,
        );
      }
    }

    return {
      lines: new Float32Array(lines),
      tris: new Float32Array(tris),
    };
  }

  function renderWebGL(cam, width, height) {
    gl.viewport(0, 0, canvas.width, canvas.height);

    const useRenderedBg = shadingMode === 'rendered' && backdropProg && (hasRenderedBackdrop || pendingBackdrop);

    if (useRenderedBg) {
      gl.clearColor(61 / 255, 61 / 255, 61 / 255, 1);
    } else {
      // Blender's default viewport background.
      gl.clearColor(0.239, 0.239, 0.239, 1.0);
    }

    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    if (useRenderedBg) drawBackdrop(cam, width, height);

    const proj = mat4Projection(cam, width, height);
    const vp = mat4Mul(proj, mat4View(cam));

    if (!useRenderedBg) {
      gl.useProgram(glProg.prog);
      gl.uniformMatrix4fv(glProg.uVP, false, vp);
      if (state.showTerrain && hasLiveTerrain()) {
        for (const entry of glBuffers.tiles.values()) {
          if (!entry.quads) continue;
          gl.bindVertexArray(entry.vao);
          gl.drawElements(gl.TRIANGLES, entry.quads * 6, gl.UNSIGNED_INT, 0);
        }
      } else {
        uploadTerrainIfChanged();
        if (state.showTerrain && glBuffers.terrainCount > 0) {
          gl.bindVertexArray(glBuffers.terrainVao);
          gl.drawArrays(gl.TRIANGLES, 0, glBuffers.terrainCount);
        }
      }
    }

    gl.useProgram(glProg.prog);
    gl.uniformMatrix4fv(glProg.uVP, false, vp);

    const { lines, tris } = buildSceneLinesAndTris(cam);
    if (tris.length > 0) {
      gl.bindVertexArray(glBuffers.triVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, glBuffers.triBuf);
      gl.bufferData(gl.ARRAY_BUFFER, tris, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, tris.length / 7);
    }
    if (lines.length > 0) {
      gl.bindVertexArray(glBuffers.dynVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, glBuffers.dynBuf);
      gl.bufferData(gl.ARRAY_BUFFER, lines, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.LINES, 0, lines.length / 7);
    }
    gl.bindVertexArray(null);
  }

  function renderSoftwareFallback(cam, width, height, dpr) {
    fallbackCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    fallbackCtx.fillStyle = '#3d3d3d';
    fallbackCtx.fillRect(0, 0, width, height);
    const { lines } = buildSceneLinesAndTris(cam);
    for (let i = 0; i < lines.length; i += 14) {
      const a = [lines[i], lines[i + 1], lines[i + 2]];
      const b = [lines[i + 7], lines[i + 8], lines[i + 9]];
      const seg = projectSegment(a, b, cam, width, height);
      if (!seg) continue;
      fallbackCtx.strokeStyle = `rgba(${Math.round(lines[i + 3] * 255)},${Math.round(lines[i + 4] * 255)},${Math.round(lines[i + 5] * 255)},${lines[i + 6]})`;
      fallbackCtx.lineWidth = 1.3;
      fallbackCtx.beginPath();
      fallbackCtx.moveTo(seg[0][0], seg[0][1]);
      fallbackCtx.lineTo(seg[1][0], seg[1][1]);
      fallbackCtx.stroke();
    }
  }

  function computeGizmoGeometry(origin, cam, width, height) {
    const center = projectPoint(origin, cam, width, height);
    if (!center.inFront) return null;
    const worldLen = cam.ortho
      ? cam.orthoHalfHeight * (128 / Math.max(120, height))
      : dist3(origin, cam.position) * (128 / Math.max(120, height)) * Math.tan(cam.fovDeg * Math.PI / 360);

    const axes = ['x', 'y', 'z'].map(axis => {
      const tipWorld = add3(origin, scale3(AXIS_VECS[axis], worldLen));
      const tip = projectPoint(tipWorld, cam, width, height);
      return { axis, color: AXIS_COLORS[axis], tipWorld, tip };
    });

    // Plane squares (one per normal axis), each spanning 0.32 of the arrow length in its two axes.
    const planes = GIZMO_PLANES.map(({ normal, axes: [a, b] }) => {
      const at = (ka, kb) => projectPoint(
        add3(origin, add3(scale3(AXIS_VECS[a], worldLen * ka), scale3(AXIS_VECS[b], worldLen * kb))), cam, width, height);
      const pa = at(0.32, 0), pb = at(0, 0.32), far = at(0.32, 0.32);
      return {
        normal, pa, pb, far, color: AXIS_COLORS[normal],
        inFront: pa.inFront && pb.inFront && far.inFront,
        mid: { x: (center.x + far.x) / 2, y: (center.y + far.y) / 2 },
      };
    });
    return { origin, center, worldLen, axes, planes, pXZ: planes[0].far };
  }

  /** Draws the translate gizmo (axis arrows, plane squares, centre disc) at a projected origin. */
  function drawMoveGizmo(gizmo, planeNormals) {
    for (const plane of gizmo.planes) {
      if (!planeNormals.includes(plane.normal) || !plane.inFront) continue;
      const hovered = hoverInfo?.kind === 'gizmoPlane' && hoverInfo.axis === plane.normal;
      hudCtx.fillStyle = hovered ? 'rgba(255, 255, 255, 0.4)' : `${plane.color}38`;
      hudCtx.strokeStyle = plane.color;
      hudCtx.lineWidth = hovered ? 1.8 : 1.2;
      hudCtx.beginPath();
      hudCtx.moveTo(gizmo.center.x, gizmo.center.y);
      hudCtx.lineTo(plane.pa.x, plane.pa.y);
      hudCtx.lineTo(plane.far.x, plane.far.y);
      hudCtx.lineTo(plane.pb.x, plane.pb.y);
      hudCtx.closePath();
      hudCtx.fill();
      hudCtx.stroke();
    }

    for (const a of gizmo.axes) {
      if (!a.tip.inFront) continue;
      const hovered = hoverInfo?.kind === 'gizmoAxis' && hoverInfo.axis === a.axis;
      hudCtx.strokeStyle = hovered ? '#ffffff' : a.color;
      hudCtx.fillStyle = hovered ? '#ffffff' : a.color;
      hudCtx.lineWidth = hovered ? 3.2 : 2.4;
      hudCtx.beginPath();
      hudCtx.moveTo(gizmo.center.x, gizmo.center.y);
      hudCtx.lineTo(a.tip.x, a.tip.y);
      hudCtx.stroke();

      // Arrowhead cone in screen space
      const dx = a.tip.x - gizmo.center.x, dy = a.tip.y - gizmo.center.y;
      const L = Math.hypot(dx, dy) || 1;
      const ux = dx / L, uy = dy / L;
      hudCtx.beginPath();
      hudCtx.moveTo(a.tip.x + ux * 4, a.tip.y + uy * 4);
      hudCtx.lineTo(a.tip.x - ux * 9 - uy * 4.5, a.tip.y - uy * 9 + ux * 4.5);
      hudCtx.lineTo(a.tip.x - ux * 9 + uy * 4.5, a.tip.y - uy * 9 - ux * 4.5);
      hudCtx.closePath();
      hudCtx.fill();
    }

    // Centre view-plane ring
    hudCtx.fillStyle = hoverInfo?.kind === 'gizmoFree' ? 'rgba(255,255,255,0.45)' : 'rgba(30,30,30,0.6)';
    hudCtx.strokeStyle = '#ffffff';
    hudCtx.lineWidth = 1.8;
    hudCtx.beginPath();
    hudCtx.arc(gizmo.center.x, gizmo.center.y, 7.5, 0, Math.PI * 2);
    hudCtx.fill();
    hudCtx.stroke();
  }

  /** Hit test of the translate gizmo; `planeNormals` picks which plane squares are live. */
  function hitMoveGizmo(gizmo, x, y, planeNormals, origin, extra = {}) {
    if (Math.hypot(x - gizmo.center.x, y - gizmo.center.y) <= 10) {
      return { kind: 'gizmoFree', origin, ...extra };
    }
    for (const a of gizmo.axes) {
      if (!a.tip.inFront) continue;
      if (distToSegment2D(x, y, gizmo.center.x, gizmo.center.y, a.tip.x, a.tip.y) <= 8) {
        return { kind: 'gizmoAxis', axis: a.axis, origin, ...extra };
      }
    }
    for (const plane of gizmo.planes) {
      if (planeNormals.includes(plane.normal) && plane.inFront && Math.hypot(x - plane.mid.x, y - plane.mid.y) <= 13) {
        return { kind: 'gizmoPlane', axis: plane.normal, origin, ...extra };
      }
    }
    return null;
  }

  /** The mask box that owns the selection (and its handles), when the viewport should show them. */
  function selectedMaskBox() {
    if (!state.showMasks || !state.selectedMaskId || viewMode === 'camera') return null;
    if (state.selectionKind === 'keyframe') return null;
    return state.maskSchedule?.boxes?.find(b => b.id === state.selectedMaskId) ?? null;
  }

  /** Mask box that currently shows the translate gizmo (Move tool, gizmo visible, no modal running). */
  function maskGizmoBox() {
    if (!state.showGizmo || modal || transformMode !== 'move') return null;
    return selectedMaskBox();
  }

  /** Yaw (world Y), Pitch (yawed right axis) and Roll (forward axis) rings of the selected camera key. */
  function rotationRings(cam, width, height) {
    const key = state.track?.keyframes?.[state.selected];
    if (!key || transformMode !== 'rotate' || !state.showGizmo || viewMode === 'camera' || modal) return [];
    const gizmo = computeGizmoGeometry(key.pose.position, cam, width, height);
    if (!gizmo) return [];
    const frame = gimbalFrame(key.pose.rotation);
    return ['y', 'x', 'z'].map(axis => ({
      axis,
      label: GIMBAL_RINGS[axis].label,
      points: gimbalRingPoints(frame, axis, key.pose.position, gizmo.worldLen)
        .map(point => projectPoint(point, cam, width, height)),
    }));
  }

  function computeNavGizmo(cam, width) {
    const cx = width - 48, cy = 48, radius = 34;
    const items = [
      { id: '+X', label: 'X', vec: [1, 0, 0], color: AXIS_COLORS.x, filled: true },
      { id: '-X', label: '', vec: [-1, 0, 0], color: AXIS_COLORS.x, filled: false },
      { id: '+Y', label: 'Y', vec: [0, 1, 0], color: AXIS_COLORS.y, filled: true },
      { id: '-Y', label: '', vec: [0, -1, 0], color: AXIS_COLORS.y, filled: false },
      { id: '+Z', label: 'Z', vec: [0, 0, 1], color: AXIS_COLORS.z, filled: true },
      { id: '-Z', label: '', vec: [0, 0, -1], color: AXIS_COLORS.z, filled: false },
    ].map(item => {
      const sx = dot3(cam.right, item.vec);
      const sy = dot3(cam.up, item.vec);
      const sz = -dot3(cam.forward, item.vec); // positive toward viewer
      return {
        ...item,
        x: cx + sx * (radius - 8),
        y: cy - sy * (radius - 8),
        z: sz,
        r: item.filled ? 8.5 : 6.5,
      };
    }).sort((a, b) => a.z - b.z);
    return { cx, cy, radius, items };
  }

  function renderHud(cam, width, height, dpr) {
    hudCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    hudCtx.clearRect(0, 0, width, height);

    const keys = state.track?.keyframes ?? [];
    const selKey = keys[state.selected];

    // 1. Motion Path Frame Ticks along 3D Spline
    if (keys.length >= 2 && viewMode !== 'camera') {
      const totalOut = keys.at(-1).output_ms;
      const tickStep = Math.max(100, Math.round(totalOut / 48));
      hudCtx.fillStyle = 'rgba(230, 230, 230, 0.55)';
      for (let t = tickStep; t < totalOut; t += tickStep) {
        const s = sampleTrack(state.track, t);
        if (!s?.pose) continue;
        const p = projectPoint(s.pose.position, cam, width, height);
        if (p.inFront) {
          hudCtx.beginPath();
          hudCtx.arc(p.x, p.y, 1.8, 0, Math.PI * 2);
          hudCtx.fill();
        }
      }
    }

    // 2. Selected Keyframe 3D Bezier Position Handles
    if (selKey && viewMode !== 'camera') {
      const kp = projectPoint(selKey.pose.position, cam, width, height);
      for (const [side, neighbor] of [['in', keys[state.selected - 1]], ['out', keys[state.selected + 1]]]) {
        if (!neighbor) continue;
        const a = side === 'in' ? neighbor : selKey;
        const b = side === 'in' ? selKey : neighbor;
        const hWorld = selKey[`position_${side}`]
          ?? a.pose.position.map((v, ax) => v + (b.pose.position[ax] - v) * (side === 'in' ? 2 / 3 : 1 / 3));
        const seg = projectSegment(selKey.pose.position, hWorld, cam, width, height);
        if (seg) {
          hudCtx.strokeStyle = '#f0af90';
          hudCtx.lineWidth = 1.5;
          hudCtx.beginPath();
          hudCtx.moveTo(seg[0][0], seg[0][1]);
          hudCtx.lineTo(seg[1][0], seg[1][1]);
          hudCtx.stroke();
        }
        const hp = projectPoint(hWorld, cam, width, height);
        if (hp.inFront) {
          const isTarget = activeHandleTarget?.index === state.selected && activeHandleTarget?.side === side;
          hudCtx.fillStyle = isTarget ? '#ff8500' : '#1a1a1a';
          hudCtx.strokeStyle = isTarget ? '#ffffff' : '#f0af90';
          hudCtx.lineWidth = 1.4;
          hudCtx.beginPath();
          hudCtx.arc(hp.x, hp.y, 4.2, 0, Math.PI * 2);
          hudCtx.fill();
          hudCtx.stroke();
        }
      }
      void kp;
    }

    // 3. Keyframe Center Dots & Crisp Labels
    hudCtx.font = '600 11px Inter, "Segoe UI", sans-serif';
    keys.forEach((k, idx) => {
      if (viewMode === 'camera' && idx === state.selected) return;
      const p = projectPoint(k.pose.position, cam, width, height);
      if (!p.inFront) return;
      const isSel = idx === state.selected;
      const isMulti = state.selectedSet?.has(idx);
      hudCtx.fillStyle = isSel ? '#ffaa40' : (isMulti ? '#f15800' : '#1a1a1a');
      hudCtx.strokeStyle = isSel ? '#ffffff' : (isMulti ? '#ffd0a8' : '#d9d9d9');
      hudCtx.lineWidth = 1.3;
      hudCtx.beginPath();
      hudCtx.arc(p.x, p.y, isSel ? 4.8 : 3.8, 0, Math.PI * 2);
      hudCtx.fill();
      hudCtx.stroke();

      hudCtx.fillStyle = isSel ? '#ffaa40' : '#d9d9d9';
      hudCtx.fillText(`#${idx + 1}`, p.x + 8, p.y - 6);
    });

    // 4. Player Nametags & Marker Labels in 3D
    if (state.showEntities) {
      hudCtx.font = '11px Inter, "Segoe UI", sans-serif';
      for (const ent of state.entities ?? []) {
        if (!ent.is_player) continue;
        const p = projectPoint([ent.position[0], ent.position[1] + 2.05, ent.position[2]], cam, width, height);
        if (!p.inFront) continue;
        const label = ent.name || `Player #${ent.id}`;
        const tw = hudCtx.measureText(label).width;
        hudCtx.fillStyle = 'rgba(24, 24, 24, 0.75)';
        hudCtx.fillRect(p.x - tw / 2 - 5, p.y - 11, tw + 10, 15);
        hudCtx.fillStyle = '#e6e6e6';
        hudCtx.fillText(label, p.x - tw / 2, p.y);
      }
    }
    for (const [idx, m] of (state.markers ?? []).entries()) {
      if (!m.position) continue;
      const p = projectPoint(m.position, cam, width, height);
      if (!p.inFront) continue;
      hudCtx.fillStyle = '#e6e6e6';
      hudCtx.beginPath();
      hudCtx.moveTo(p.x, p.y - 6);
      hudCtx.lineTo(p.x + 5, p.y);
      hudCtx.lineTo(p.x, p.y + 6);
      hudCtx.lineTo(p.x - 5, p.y);
      hudCtx.closePath();
      hudCtx.fill();
      if (m.name) {
        hudCtx.fillStyle = '#e6e6e6';
        hudCtx.fillText(m.name, p.x + 7, p.y + 3);
      }
      void idx;
    }

    // 4b. Mask Box Labels & Selected Box 6 Face Handles
    if (state.showMasks) {
      const schedule = state.maskSchedule;
      const modeOff = !schedule || schedule.mode === 'off';
      hudCtx.font = '600 11px Inter, "Segoe UI", sans-serif';
      for (const box of schedule?.boxes ?? []) {
        const isSel = box.id === state.selectedMaskId;
        const active = !modeOff && isBoxActiveAt(box, state.replayMs ?? 0);
        const topCenter = [
          (box.min[0] + box.max[0] + 1) * 0.5,
          box.max[1] + 1.15,
          (box.min[2] + box.max[2] + 1) * 0.5,
        ];
        const p = projectPoint(topCenter, cam, width, height);
        if (p.inFront) {
          const sx = box.max[0] - box.min[0] + 1;
          const sy = box.max[1] - box.min[1] + 1;
          const sz = box.max[2] - box.min[2] + 1;
          const label = isSel ? `${box.name} (${sx}×${sy}×${sz})` : box.name;
          const tw = hudCtx.measureText(label).width;
          hudCtx.fillStyle = isSel ? 'rgba(28, 22, 18, 0.85)' : 'rgba(24, 24, 24, 0.68)';
          hudCtx.fillRect(p.x - tw / 2 - 5, p.y - 11, tw + 10, 15);
          hudCtx.strokeStyle = isSel ? (active ? '#ffaa40' : '#f15800') : (active ? '#a0a0a0' : '#606060');
          hudCtx.lineWidth = 1;
          hudCtx.strokeRect(p.x - tw / 2 - 5, p.y - 11, tw + 10, 15);
          hudCtx.fillStyle = isSel ? (active ? '#ffaa40' : '#f18a4c') : (active ? '#d8d8d8' : '#969696');
          hudCtx.fillText(label, p.x - tw / 2, p.y);
        }

        if (isSel && viewMode !== 'camera' && !modal && selectedMaskBox()?.id === box.id) {
          for (const face of maskFaceHandles(box)) {
            const fp = projectPoint(face.center, cam, width, height);
            if (!fp.inFront) continue;
            const hovered = hoverInfo?.kind === 'maskFace' && hoverInfo.boxId === box.id && hoverInfo.face.id === face.id;
            const sz = hovered ? 8 : 6;
            hudCtx.fillStyle = hovered ? '#ffaa40' : '#1e1e1e';
            hudCtx.strokeStyle = hovered ? '#ffffff' : (active ? '#ffaa40' : '#f15800');
            hudCtx.lineWidth = hovered ? 1.8 : 1.4;
            hudCtx.fillRect(fp.x - sz, fp.y - sz, sz * 2, sz * 2);
            hudCtx.strokeRect(fp.x - sz, fp.y - sz, sz * 2, sz * 2);
          }
        }
      }
      if (transformMode === 'maskBox' && !modal) {
        const hint = '遮罩盒工具：在地形上拖曳繪製區域（預設高 8 格）· Esc 退出';
        hudCtx.font = '600 11px Inter, "Segoe UI", sans-serif';
        const tw = hudCtx.measureText(hint).width;
        hudCtx.fillStyle = 'rgba(28, 22, 18, 0.88)';
        hudCtx.fillRect(width / 2 - tw / 2 - 10, height - 30, tw + 20, 22);
        hudCtx.strokeStyle = '#ffaa40';
        hudCtx.lineWidth = 1;
        hudCtx.strokeRect(width / 2 - tw / 2 - 10, height - 30, tw + 20, 22);
        hudCtx.fillStyle = '#ffaa40';
        hudCtx.fillText(hint, width / 2 - tw / 2, height - 15);
      }
    }

    for (const ring of rotationRings(cam, width, height)) {
      hudCtx.strokeStyle = hoverInfo?.kind === 'rotateRing' && hoverInfo.axis === ring.axis ? '#ffffff' : AXIS_COLORS[ring.axis];
      hudCtx.lineWidth = 2.5;
      hudCtx.beginPath();
      for (let i = 1; i < ring.points.length; i++) {
        const a = ring.points[i - 1], b = ring.points[i];
        if (!a.inFront || !b.inFront) continue;
        hudCtx.moveTo(a.x, a.y); hudCtx.lineTo(b.x, b.y);
      }
      hudCtx.stroke();
      const tag = ring.points[6];
      if (tag?.inFront) {
        hudCtx.font = '600 10px Inter, "Segoe UI", sans-serif';
        hudCtx.fillStyle = AXIS_COLORS[ring.axis];
        hudCtx.fillText(ring.label, tag.x + 6, tag.y - 4);
      }
    }
    // 5. 3D Transform Move Gizmo on Selected Target
    if (transformMode === 'move' && state.showGizmo && viewMode !== 'camera' && !modal && selKey && !selectedMaskBox()) {
      const gizmoOrigin = activeHandleTarget
        ? (selKey[`position_${activeHandleTarget.side}`] ?? selKey.pose.position)
        : selKey.pose.position;
      const gizmo = computeGizmoGeometry(gizmoOrigin, cam, width, height);
      if (gizmo) drawMoveGizmo(gizmo, ['y']);
    }

    // 5b. Translate gizmo (axes + plane squares) at the centre of the selected mask box
    const gizmoBox = maskGizmoBox();
    if (gizmoBox) {
      const gizmo = computeGizmoGeometry(maskBoxCenter(gizmoBox), cam, width, height);
      if (gizmo) drawMoveGizmo(gizmo, ['x', 'y', 'z']);
    }

    // 6. Blender Camera View Passepartout (16:9 Sensor Frame)
    if (viewMode === 'camera') {
      const margin = 18;
      const availW = Math.max(40, width - margin * 2);
      const availH = Math.max(40, height - margin * 2);
      const targetAspect = 16 / 9;
      let fw = availW, fh = availW / targetAspect;
      if (fh > availH) { fh = availH; fw = availH * targetAspect; }
      const fx = (width - fw) / 2, fy = (height - fh) / 2;

      hudCtx.fillStyle = 'rgba(0, 0, 0, 0.5)';
      hudCtx.fillRect(0, 0, width, fy);
      hudCtx.fillRect(0, fy + fh, width, height - (fy + fh));
      hudCtx.fillRect(0, fy, fx, fh);
      hudCtx.fillRect(fx + fw, fy, width - (fx + fw), fh);

      hudCtx.strokeStyle = lockCameraToView ? '#ff5050' : '#000000';
      hudCtx.lineWidth = lockCameraToView ? 1.8 : 1.3;
      hudCtx.setLineDash(lockCameraToView ? [7, 4] : []);
      hudCtx.strokeRect(fx, fy, fw, fh);
      hudCtx.setLineDash([]);

      // Rule-of-thirds subtle composition guides
      hudCtx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      hudCtx.lineWidth = 1;
      hudCtx.beginPath();
      hudCtx.moveTo(fx + fw / 3, fy); hudCtx.lineTo(fx + fw / 3, fy + fh);
      hudCtx.moveTo(fx + (2 * fw) / 3, fy); hudCtx.lineTo(fx + (2 * fw) / 3, fy + fh);
      hudCtx.moveTo(fx, fy + fh / 3); hudCtx.lineTo(fx + fw, fy + fh / 3);
      hudCtx.moveTo(fx, fy + (2 * fh) / 3); hudCtx.lineTo(fx + fw, fy + (2 * fh) / 3);
      hudCtx.stroke();
    }

    // 7. Top-Right Interactive Blender Axis Navigation Gizmo
    if (viewMode !== 'camera') {
      const nav = computeNavGizmo(cam, width);
      hudCtx.fillStyle = hoverInfo?.kind === 'navOrbit' ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0)';
      hudCtx.strokeStyle = 'rgba(255, 255, 255, 0)';
      hudCtx.lineWidth = 1;
      hudCtx.beginPath();
      hudCtx.arc(nav.cx, nav.cy, nav.radius + 4, 0, Math.PI * 2);
      hudCtx.fill();
      hudCtx.stroke();

      for (const item of nav.items) {
        if (item.filled) {
          hudCtx.strokeStyle = item.color;
          hudCtx.lineWidth = 2;
          hudCtx.beginPath();
          hudCtx.moveTo(nav.cx, nav.cy);
          hudCtx.lineTo(item.x, item.y);
          hudCtx.stroke();
        }
        const isHov = hoverInfo?.kind === 'navAxis' && hoverInfo.axisId === item.id;
        hudCtx.fillStyle = item.color;
        hudCtx.globalAlpha = item.filled ? 1 : 0.38;
        hudCtx.beginPath();
        hudCtx.arc(item.x, item.y, item.r, 0, Math.PI * 2);
        hudCtx.fill();
        hudCtx.globalAlpha = 1;
        if (isHov) {
          hudCtx.strokeStyle = '#ffffff';
          hudCtx.lineWidth = 1.6;
          hudCtx.stroke();
        }
        if (item.label) {
          hudCtx.fillStyle = '#000000';
          hudCtx.font = '700 10px Inter, sans-serif';
          const tw = hudCtx.measureText(item.label).width;
          hudCtx.fillText(item.label, item.x - tw / 2, item.y + 3.5);
        }
      }
    }

    // 8. Top-Left Blender Viewport Info Overlay
    const vs = getViewState();
    const shadeTag = shadingMode !== 'rendered'
      ? ''
      : (hasRenderedBackdrop || pendingBackdrop ? ' · Rendered (Minecraft)' : ' · Rendered（等待 Minecraft 畫面）');
    const textX = 54; // clear of the tool shelf
    hudCtx.font = '500 12px Inter, "Segoe UI", sans-serif';
    hudCtx.fillStyle = '#e6e6e6';
    hudCtx.fillText(`${vs.label}${shadeTag}`, textX, 22);
    if (selKey) {
      const [yaw, pitch, roll] = toYawPitchRoll(selKey.pose.rotation);
      const p = selKey.pose.position;
      hudCtx.font = '11px Inter, "Segoe UI", sans-serif';
      hudCtx.fillStyle = '#b4b4b4';
      const targetTag = activeHandleTarget ? ` [手把 ${activeHandleTarget.side.toUpperCase()}]` : '';
      hudCtx.fillText(
        `影格 #${state.selected + 1}${targetTag} · XYZ (${p[0].toFixed(1)}, ${p[1].toFixed(1)}, ${p[2].toFixed(1)}) · YPR (${yaw.toFixed(1)}°, ${pitch.toFixed(1)}°, ${roll.toFixed(1)}°) · FOV ${selKey.pose.fov_deg.toFixed(0)}°`,
        textX, 38,
      );
    }

    // Modal status banner at bottom of viewport
    if (modal) {
      const text = formatModalStatus();
      hudCtx.fillStyle = 'rgba(24, 24, 24, 0.9)';
      hudCtx.fillRect(0, height - 28, width, 28);
      hudCtx.strokeStyle = '#4772b3';
      hudCtx.lineWidth = 1;
      hudCtx.beginPath();
      hudCtx.moveTo(0, height - 28);
      hudCtx.lineTo(width, height - 28);
      hudCtx.stroke();
      hudCtx.fillStyle = '#e6e6e6';
      hudCtx.font = '500 11.5px Inter, "Segoe UI", sans-serif';
      hudCtx.fillText(text, 12, height - 10);
    }
  }

  function notifyViewStateChange() {
    if (shadingMode !== 'rendered') { callbacks.onViewStateChange?.(getViewState()); return; }
    viewNotificationPending = true;
    render();
  }

  function render() {
    if (disposed || isContextLost()) return;
    // Solid keeps its existing synchronous interaction behavior.
    if (shadingMode !== 'rendered') { renderNow(); return; }
    if (renderRaf !== null) return;
    renderRaf = requestAnimationFrame(() => {
      renderRaf = null;
      if (viewNotificationPending) {
        viewNotificationPending = false;
        callbacks.onViewStateChange?.(getViewState());
      }
      renderNow();
    });
  }

  function renderNow() {
    if (disposed || isContextLost()) return;
    const start = performance.now();
    const { width, height, dpr } = syncCanvasSize(canvas, wrapper);
    syncCanvasSize(hudCanvas, wrapper);
    const cam = getActiveViewCamera();
    if (gl && glProg) renderWebGL(cam, width, height);
    else if (fallbackCtx) renderSoftwareFallback(cam, width, height, dpr);
    renderHud(cam, width, height, dpr);
    renderTimings.push(performance.now() - start);
    if (renderTimings.length > 240) renderTimings.shift();
  }

  function localPoint(event) {
    const rect = wrapper.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top, width: Math.max(1, rect.width), height: Math.max(1, rect.height) };
  }

  function hitTest(pt) {
    const { x, y, width, height } = pt;
    const cam = getActiveViewCamera();

    // 1. Top-Right Navigation Gizmo
    if (viewMode !== 'camera') {
      const nav = computeNavGizmo(cam, width);
      if (Math.hypot(x - nav.cx, y - nav.cy) <= nav.radius + 6) {
        for (let i = nav.items.length - 1; i >= 0; i--) {
          const it = nav.items[i];
          if (Math.hypot(x - it.x, y - it.y) <= it.r + 3) {
            return { kind: 'navAxis', axisId: it.id };
          }
        }
        return { kind: 'navOrbit' };
      }
    }

    // 1b. Selected Mask Box Face Handles (resize). Where they overlap an axis arrow of the
    // translate gizmo the visible dot wins, except right at the arrow head.
    let faceHit = null;
    {
      const selBox = selectedMaskBox();
      if (selBox) {
        let bestDist = MASK_FACE_HIT_RADIUS;
        for (const face of maskFaceHandles(selBox)) {
          const fp = projectPoint(face.center, cam, width, height);
          if (!fp.inFront) continue;
          const d = Math.hypot(x - fp.x, y - fp.y);
          if (d < bestDist) {
            bestDist = d;
            faceHit = { kind: 'maskFace', boxId: selBox.id, face };
          }
        }
      }
    }
    const gizmoBox = maskGizmoBox();
    if (gizmoBox) {
      const origin = maskBoxCenter(gizmoBox);
      const gizmo = computeGizmoGeometry(origin, cam, width, height);
      const hit = gizmo && hitMoveGizmo(gizmo, x, y, ['x', 'y', 'z'], origin, { target: 'mask', boxId: gizmoBox.id });
      if (hit) {
        const tip = hit.kind === 'gizmoAxis' ? gizmo.axes.find(a => a.axis === hit.axis).tip : null;
        const atArrowHead = tip && Math.hypot(x - tip.x, y - tip.y) <= 14;
        if (!faceHit || hit.kind !== 'gizmoAxis' || atArrowHead) return hit;
      }
    }
    if (faceHit) return faceHit;

    const keys = state.track?.keyframes ?? [];
    const selKey = keys[state.selected];

    let ringHit = null, ringDistance = 8;
    for (const ring of rotationRings(cam, width, height)) {
      for (let i = 1; i < ring.points.length; i++) {
        const a = ring.points[i - 1], b = ring.points[i];
        if (!a.inFront || !b.inFront) continue;
        const distance = distToSegment2D(x, y, a.x, a.y, b.x, b.y);
        if (distance < ringDistance) { ringDistance = distance; ringHit = { kind: 'rotateRing', axis: ring.axis }; }
      }
    }
    if (ringHit) return ringHit;
    // 2. 3D Transform Gizmo of the selected keyframe (the mask gizmo was resolved above)
    if (!gizmoBox && transformMode === 'move' && state.showGizmo && viewMode !== 'camera' && selKey && !selectedMaskBox()) {
      const gizmoOrigin = activeHandleTarget
        ? (selKey[`position_${activeHandleTarget.side}`] ?? selKey.pose.position)
        : selKey.pose.position;
      const gizmo = computeGizmoGeometry(gizmoOrigin, cam, width, height);
      const hit = gizmo && hitMoveGizmo(gizmo, x, y, ['y'], gizmoOrigin);
      if (hit) return hit;
    }

    // 3. Selected Keyframe 3D Bezier Handles
    if (selKey && viewMode !== 'camera') {
      for (const [side, neighbor] of [['in', keys[state.selected - 1]], ['out', keys[state.selected + 1]]]) {
        if (!neighbor) continue;
        const a = side === 'in' ? neighbor : selKey;
        const b = side === 'in' ? selKey : neighbor;
        const hWorld = selKey[`position_${side}`]
          ?? a.pose.position.map((v, ax) => v + (b.pose.position[ax] - v) * (side === 'in' ? 2 / 3 : 1 / 3));
        const hp = projectPoint(hWorld, cam, width, height);
        if (hp.inFront && Math.hypot(x - hp.x, y - hp.y) <= 9) {
          return { kind: 'bezierHandle', index: state.selected, side, worldPos: hWorld };
        }
      }
    }

    // 4. Keyframe Camera Nodes
    if (viewMode !== 'camera') {
      let bestKey = null, bestDist = 13;
      keys.forEach((k, idx) => {
        const p = projectPoint(k.pose.position, cam, width, height);
        if (!p.inFront) return;
        const d = Math.hypot(x - p.x, y - p.y);
        if (d < bestDist) { bestDist = d; bestKey = { kind: 'keyframe', index: idx }; }
      });
      if (bestKey) return bestKey;
    }

    // 5. Markers
    for (const [idx, m] of (state.markers ?? []).entries()) {
      if (!m.position) continue;
      const p = projectPoint(m.position, cam, width, height);
      if (p.inFront && Math.hypot(x - p.x, y - p.y) <= 10) {
        return { kind: 'marker', index: idx };
      }
    }

    // 6. Live Entities
    if (state.showEntities) {
      for (const ent of state.entities ?? []) {
        const p = projectPoint([ent.position[0], ent.position[1] + 0.9, ent.position[2]], cam, width, height);
        if (p.inFront && Math.hypot(x - p.x, y - p.y) <= 13) {
          return { kind: 'entity', entity: ent };
        }
      }
    }

    // 7. Mask Boxes (ray-AABB hit)
    if (state.showMasks && state.maskSchedule?.boxes?.length && viewMode !== 'camera') {
      const ray = screenRay(x, y, cam, width, height);
      let bestBox = null;
      for (const box of state.maskSchedule.boxes) {
        const hit = intersectRayAABB(ray, box.min, [box.max[0] + 1, box.max[1] + 1, box.max[2] + 1]);
        if (hit && (!bestBox || hit.t < bestBox.t)) {
          bestBox = { kind: 'maskBox', boxId: box.id, hitPoint: hit.point, t: hit.t };
        }
      }
      if (bestBox) return bestBox;
    }

    return null;
  }

  // --- Modal Grab (G) & Rotate (R) & Fly (Shift+~) ---
  function getEditedOrigin() {
    const selKey = state.track?.keyframes?.[state.selected];
    if (!selKey) return [0, 80, 0];
    if (activeHandleTarget && activeHandleTarget.index === state.selected) {
      const side = activeHandleTarget.side;
      const neighbor = state.track.keyframes[state.selected + (side === 'in' ? -1 : 1)];
      if (neighbor) {
        const a = side === 'in' ? neighbor : selKey;
        const b = side === 'in' ? selKey : neighbor;
        return [...(selKey[`position_${side}`] ?? a.pose.position.map((v, ax) => v + (b.pose.position[ax] - v) * (side === 'in' ? 2 / 3 : 1 / 3)))];
      }
    }
    return [...selKey.pose.position];
  }

  function applyGrabDelta(delta) {
    if (!modal || modal.kind !== 'grab') return;
    if (modal.maskBoxId) {
      // Mask boxes always move by whole blocks.
      const next = moveMaskBox(modal.startBox, delta);
      modal.currentDelta = next.step;
      callbacks.mutateMaskBoxLive?.(modal.maskBoxId, { min: next.min, max: next.max });
      notifyViewStateChange();
      render();
      return;
    }
    modal.currentDelta = delta;
    // Restore from modal.before then apply clean delta so axis switches never accumulate drift
    callbacks.restoreWorkingTrack?.(modal.before);
    const nextPos = add3(modal.startOrigin, delta);
    if (modal.handleTarget) {
      callbacks.moveHandle3D?.(modal.handleTarget.index, modal.handleTarget.side, nextPos);
    } else {
      callbacks.moveSelected3D?.(nextPos, delta);
    }
    if (viewMode === 'camera') {
      const sample = sampleTrack(state.track, state.playhead);
      if (sample?.pose) syncOrbitFromCameraPose(sample.pose);
    }
    notifyViewStateChange();
    render();
  }

  function recomputeGrabFromPointer(pt) {
    if (!modal || modal.kind !== 'grab') return;
    const cam = modal.startCam;
    if (modal.numInput && Number.isFinite(Number(modal.numInput))) {
      const val = Number(modal.numInput);
      const dir = modal.axesDirs?.[0]?.[1] ?? cam.right;
      applyGrabDelta(scale3(dir, val));
      return;
    }

    const startRay = screenRay(modal.startPt.x, modal.startPt.y, cam, pt.width, pt.height);
    const curRay = screenRay(pt.x, pt.y, cam, pt.width, pt.height);
    let delta = [0, 0, 0];

    if (!modal.constraint) {
      const p0 = intersectRayPlane(startRay, modal.startOrigin, cam.forward);
      const p1 = intersectRayPlane(curRay, modal.startOrigin, cam.forward);
      if (p0 && p1) delta = sub3(p1, p0);
    } else if (!modal.plane) {
      const dir = modal.axesDirs[0][1];
      const s0 = closestAxisParamToRay(modal.startOrigin, dir, startRay);
      const s1 = closestAxisParamToRay(modal.startOrigin, dir, curRay);
      delta = scale3(dir, s1 - s0);
    } else {
      const normal = modal.planeNormal;
      const p0 = intersectRayPlane(startRay, modal.startOrigin, normal);
      const p1 = intersectRayPlane(curRay, modal.startOrigin, normal);
      if (p0 && p1) delta = sub3(p1, p0);
    }

    if (pt.shiftKey) delta = scale3(delta, 0.15);
    if (pt.ctrlKey) delta = delta.map(v => Math.round(v * 2) / 2);
    applyGrabDelta(delta);
  }

  function configureGrabConstraint(axis, isPlane) {
    if (!modal || modal.kind !== 'grab') return;
    const selKey = modal.before?.keyframes?.[state.selected];
    const camBasis = selKey ? cameraBasis(selKey.pose.rotation) : { right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1] };
    const localMap = { x: camBasis.right, y: camBasis.up, z: scale3(camBasis.forward, -1) };

    if (!isPlane && modal.constraint && !modal.plane && modal.axis === axis) {
      if (!modal.local && !modal.maskBoxId) {
        modal.local = true;
      } else {
        modal.constraint = false;
        modal.local = false;
        modal.axis = null;
        modal.axesDirs = [];
        recomputeGrabFromPointer(modal.lastPt);
        return;
      }
    } else {
      modal.constraint = true;
      modal.plane = Boolean(isPlane);
      modal.axis = axis;
      modal.local = false;
    }

    const getDir = ax => (modal.local ? localMap[ax] : AXIS_VECS[ax]);
    if (modal.plane) {
      modal.planeNormal = getDir(axis);
      modal.axesDirs = ['x', 'y', 'z'].filter(a => a !== axis).map(a => [a, getDir(a)]);
    } else {
      modal.axesDirs = [[axis, getDir(axis)]];
    }
    recomputeGrabFromPointer(modal.lastPt);
  }

  function startGrabModal(startPt, presetConstraint = null) {
    const maskBox = selectedMaskBox();
    if (!maskBox && !state.track?.keyframes?.length) return;
    cancelModal(true);
    const pt = startPt ?? { x: wrapper.clientWidth / 2, y: wrapper.clientHeight / 2, width: Math.max(1, wrapper.clientWidth), height: Math.max(1, wrapper.clientHeight) };
    const common = {
      kind: 'grab',
      startCam: getActiveViewCamera(),
      startPt: pt,
      lastPt: pt,
      constraint: false,
      plane: false,
      axis: null,
      local: false,
      axesDirs: [],
      numInput: '',
      currentDelta: [0, 0, 0],
    };
    if (maskBox) {
      modal = {
        ...common,
        before: null,
        maskBoxId: maskBox.id,
        maskBefore: callbacks.beginMaskEdit?.(),
        startBox: { min: [...maskBox.min], max: [...maskBox.max] },
        startOrigin: maskBoxCenter(maskBox),
        handleTarget: null,
      };
    } else {
      modal = {
        ...common,
        before: callbacks.begin?.(),
        startOrigin: getEditedOrigin(),
        handleTarget: activeHandleTarget ? { ...activeHandleTarget } : null,
      };
    }
    if (presetConstraint) configureGrabConstraint(presetConstraint.axis, presetConstraint.plane);
    notifyViewStateChange();
    render();
  }

  function startRotateModal(startPt, axis = null) {
    if (!state.track?.keyframes?.length) return;
    cancelModal(true);
    const before = callbacks.begin?.();
    const selKey = state.track.keyframes[state.selected];
    const angles = toYawPitchRoll(selKey.pose.rotation);
    const pt = startPt ?? { x: wrapper.clientWidth / 2, y: wrapper.clientHeight / 2 };
    modal = {
      kind: 'rotate',
      before,
      startAngles: angles,
      startRotation: [...selKey.pose.rotation],
      startCam: getActiveViewCamera(),
      origin: [...selKey.pose.position],
      angle: 0,
      startPt: pt,
      lastPt: pt,
      axis,
      numInput: '',
      // Absolute angles of the edited key right now, and the change of the controlled angle.
      angles,
      delta: 0,
    };
    notifyViewStateChange();
    render();
  }

  /**
   * Gimbal rotation: with a ring (X = Pitch about the yawed right axis, Y = Yaw about world Y,
   * Z = Roll about the forward axis) only that one angle changes; with no ring the key turns
   * about the view axis like a trackball.
   */
  function recomputeRotateFromPointer(pt) {
    if (!modal || modal.kind !== 'rotate') return;
    const cam = modal.startCam;
    const width = pt.width ?? wrapper.clientWidth;
    const height = pt.height ?? wrapper.clientHeight;
    const center = projectPoint(modal.origin, cam, width, height);
    const frame = gimbalFrame(modal.startRotation);
    const axis = modal.axis ? frame[modal.axis].axis : scale3(cam.forward, -1);
    const ray0 = screenRay(modal.startPt.x, modal.startPt.y, cam, width, height);
    const ray1 = screenRay(pt.x, pt.y, cam, width, height);
    const p0 = intersectRayPlane(ray0, modal.origin, axis);
    const p1 = intersectRayPlane(ray1, modal.origin, axis);
    let angle;
    if (modal.axis && p0 && p1 && dist3(p0, modal.origin) > 1e-4 && dist3(p1, modal.origin) > 1e-4) {
      const u = norm3(sub3(p0, modal.origin)), v = norm3(sub3(p1, modal.origin));
      angle = Math.atan2(dot3(axis, cross3(u, v)), dot3(u, v)) * 180 / Math.PI;
    } else if (Math.hypot(modal.startPt.x - center.x, modal.startPt.y - center.y) > 12) {
      angle = -wrapAngle180((Math.atan2(pt.y - center.y, pt.x - center.x)
        - Math.atan2(modal.startPt.y - center.y, modal.startPt.x - center.x)) * 180 / Math.PI);
    } else {
      angle = (pt.x - modal.startPt.x) * 0.35;
    }
    if (pt.shiftKey) angle *= 0.2;
    if (pt.ctrlKey) angle = Math.round(angle / 5) * 5;
    const typed = modal.numInput && Number.isFinite(Number(modal.numInput)) ? Number(modal.numInput) : null;
    let rotation;
    if (modal.axis) {
      // A typed number is the change of the controlled angle itself (degrees).
      const wanted = typed ?? ringAngleToDelta(modal.axis, angle);
      const next = applyGimbalDelta(modal.startAngles, modal.axis, wanted);
      rotation = next.rotation;
      modal.angle = next.delta;
      modal.delta = next.delta;
    } else {
      if (typed !== null) angle = typed;
      const half = angle * Math.PI / 360;
      const delta = [...scale3(axis, Math.sin(half)), Math.cos(half)];
      rotation = normalize(multiply(delta, modal.startRotation));
      modal.angle = angle;
      modal.delta = angle;
    }
    modal.angles = toYawPitchRoll(rotation);
    callbacks.restoreWorkingTrack?.(modal.before);
    if (callbacks.rotateSelectedQuaternion) callbacks.rotateSelectedQuaternion(rotation);
    else callbacks.rotateSelected3D?.(...toYawPitchRoll(rotation));
    if (viewMode === 'camera') {
      const sample = sampleTrack(state.track, state.playhead);
      if (sample?.pose) syncOrbitFromCameraPose(sample.pose);
    }
    notifyViewStateChange();
    render();
  }

  function startFlyModal() {
    cancelModal(true);
    const cam = getActiveViewCamera();
    const [yaw, pitch, roll] = toYawPitchRoll(cam.rotation);
    const pilotsCamera = viewMode === 'camera' && lockCameraToView;
    const before = pilotsCamera ? callbacks.begin?.() : null;
    modal = {
      kind: 'fly',
      pilotsCamera,
      before,
      startOrbit: clone(orbit),
      pos: [...cam.position],
      yaw,
      pitch: clamp(pitch, -89.5, 89.5),
      roll: pilotsCamera ? roll : 0,
    };
    flyKeys.clear();
    canvas.focus();
    canvas.requestPointerLock?.();
    flyLastNow = performance.now();
    flyRaf = requestAnimationFrame(stepFly);
    notifyViewStateChange();
    render();
  }

  function applyFlyPose() {
    if (!modal || modal.kind !== 'fly') return;
    const rot = fromYawPitchRoll(modal.yaw, modal.pitch, modal.roll);
    const { forward } = cameraBasis(rot);
    orbit.yaw = modal.yaw;
    orbit.pitch = modal.pitch;
    orbit.ortho = false;
    orbit.alignedAxis = null;
    orbit.target = add3(modal.pos, scale3(forward, orbit.distance));
    if (modal.pilotsCamera) {
      callbacks.editCameraPose?.(modal.pos, modal.yaw, modal.pitch, modal.roll, modal.before);
    }
    notifyViewStateChange();
    render();
  }

  function stepFly(now) {
    if (!modal || modal.kind !== 'fly') return;
    const dt = Math.min(0.1, Math.max(0, (now - flyLastNow) / 1000));
    flyLastNow = now;
    const rot = fromYawPitchRoll(modal.yaw, modal.pitch, 0);
    const { right, forward } = cameraBasis(rot);
    let move = [0, 0, 0];
    if (flyKeys.has('KeyW')) move = add3(move, forward);
    if (flyKeys.has('KeyS')) move = sub3(move, forward);
    if (flyKeys.has('KeyD')) move = add3(move, right);
    if (flyKeys.has('KeyA')) move = sub3(move, right);
    if (flyKeys.has('KeyE') || flyKeys.has('Space')) move = add3(move, [0, 1, 0]);
    if (flyKeys.has('KeyQ') || flyKeys.has('KeyC')) move = sub3(move, [0, 1, 0]);

    if (len3(move) > 1e-5) {
      let mult = 1;
      if (flyKeys.has('ShiftLeft') || flyKeys.has('ShiftRight')) mult = 3.0;
      if (flyKeys.has('AltLeft') || flyKeys.has('AltRight')) mult = 0.25;
      modal.pos = add3(modal.pos, scale3(norm3(move), flySpeed * mult * dt));
      applyFlyPose();
    }
    flyRaf = requestAnimationFrame(stepFly);
  }

  function confirmModal() {
    if (!modal) return;
    const cur = modal;
    modal = null;
    cancelAnimationFrame(flyRaf);
    if (ownerDocument.pointerLockElement === canvas) ownerDocument.exitPointerLock?.();
    if (cur.maskBefore) {
      callbacks.finishMaskEdit?.(cur.maskBefore, false, '已移動遮罩盒');
    }
    if (cur.before) {
      const label = cur.kind === 'grab' ? '已移動攝影機關鍵影格 (3D)' : cur.kind === 'rotate' ? '已旋轉攝影機關鍵影格 (3D)' : '已透過飛行導覽更新攝影機位置';
      callbacks.finish?.(cur.before, false, label);
    }
    notifyViewStateChange();
    render();
  }

  function cancelModal(silent = false) {
    if (!modal) return;
    const cur = modal;
    modal = null;
    cancelAnimationFrame(flyRaf);
    if (ownerDocument.pointerLockElement === canvas) ownerDocument.exitPointerLock?.();
    if (cur.kind === 'fly' && cur.startOrbit) {
      Object.assign(orbit, cur.startOrbit);
    }
    if (cur.maskBefore) {
      callbacks.finishMaskEdit?.(cur.maskBefore, true);
    }
    if (cur.before) {
      callbacks.finish?.(cur.before, true);
    }
    if (!silent) {
      notifyViewStateChange();
      render();
    }
  }

  // --- Pointer Events ---
  listen(canvas, 'contextmenu', e => e.preventDefault());

  listen(canvas, 'pointerdown', event => {
    pointerId = event.pointerId;
    canvas.focus();
    const pt = localPoint(event);

    if (modal) {
      event.preventDefault();
      if (event.button === 0) confirmModal();
      else if (event.button === 2) cancelModal();
      return;
    }

    // Middle mouse OR Alt+Left: Blender Orbit (or Shift+MMB: Blender Pan, Ctrl+MMB: Zoom)
    const isMiddleLike = event.button === 1 || (event.button === 0 && event.altKey);
    const isRightPan = event.button === 2;
    if (isMiddleLike || isRightPan) {
      event.preventDefault();
      const mode = (event.shiftKey || isRightPan) ? 'pan' : (event.ctrlKey ? 'zoom' : 'orbit');
      const lockedEdit = viewMode === 'camera' && lockCameraToView;
      if (viewMode === 'camera' && !lockCameraToView) {
        // Leaving unlocked camera view when orbiting, just like Blender!
        const sample = sampleTrack(state.track, state.playhead);
        if (sample?.pose) syncOrbitFromCameraPose(sample.pose);
        viewMode = 'orbit';
      }
      pointerDrag = {
        kind: mode,
        startPt: pt,
        lastPt: pt,
        lockedEdit,
        before: lockedEdit ? callbacks.begin?.() : null,
      };
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }

    if (event.button !== 0) return;

    const hit = hitTest(pt);
    if (hit?.kind === 'navAxis') {
      snapAxisView(hit.axisId);
      return;
    }
    if (hit?.kind === 'navOrbit') {
      pointerDrag = { kind: 'orbit', startPt: pt, lastPt: pt, lockedEdit: false, before: null };
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }
    if (hit?.kind === 'maskFace') {
      const box = state.maskSchedule?.boxes?.find(b => b.id === hit.boxId);
      if (box) {
        const before = callbacks.beginMaskEdit?.();
        const cam = getActiveViewCamera();
        const startRay = screenRay(pt.x, pt.y, cam, pt.width, pt.height);
        const startParam = closestAxisParamToRay(hit.face.center, hit.face.normal, startRay);
        pointerDrag = {
          kind: 'maskFace',
          boxId: box.id,
          face: hit.face,
          startBox: { min: [...box.min], max: [...box.max] },
          startCam: cam,
          startParam,
          before,
          startPt: pt,
          lastPt: pt,
        };
        canvas.setPointerCapture?.(event.pointerId);
        return;
      }
    }
    if (transformMode === 'maskBox') {
      const cam = getActiveViewCamera();
      const ray = screenRay(pt.x, pt.y, cam, pt.width, pt.height);
      const startBlock = raycastTerrainBlock(ray);
      draftMaskBox = {
        min: [...startBlock],
        max: [startBlock[0], startBlock[1] + 7, startBlock[2]],
      };
      pointerDrag = {
        kind: 'maskDraw',
        startCam: cam,
        startBlock,
        startPt: pt,
        lastPt: pt,
      };
      canvas.setPointerCapture?.(event.pointerId);
      render();
      return;
    }
    if (hit?.kind === 'rotateRing') {
      startRotateModal(pt, hit.axis);
      pointerDrag = { kind: 'modalDrag' };
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }
    if (hit?.kind === 'gizmoAxis' || hit?.kind === 'gizmoPlane' || hit?.kind === 'gizmoFree') {
      startGrabModal(
        pt,
        hit.kind === 'gizmoAxis'
          ? { axis: hit.axis, plane: false }
          : hit.kind === 'gizmoPlane'
            ? { axis: hit.axis, plane: true }
            : null,
      );
      pointerDrag = { kind: 'modalDrag' };
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }
    if (hit?.kind === 'bezierHandle') {
      activeHandleTarget = { index: hit.index, side: hit.side };
      startGrabModal(pt, null);
      pointerDrag = { kind: 'modalDrag' };
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }
    if (hit?.kind === 'keyframe') {
      activeHandleTarget = null;
      callbacks.select?.(hit.index, event.shiftKey);
      // Blender's tweak: pressing on a keyframe and dragging moves it in the view plane.
      pointerDrag = { kind: 'keyTweak', startPt: pt, lastPt: pt };
      canvas.setPointerCapture?.(event.pointerId);
      return;
    }
    if (hit?.kind === 'marker') {
      callbacks.clickMarker?.(hit.index, event.shiftKey);
      return;
    }
    if (hit?.kind === 'entity') {
      callbacks.clickEntity?.(hit.entity, false);
      return;
    }
    if (hit?.kind === 'maskBox') {
      callbacks.selectMaskBox?.(hit.boxId, true);
      const box = state.maskSchedule?.boxes?.find(b => b.id === hit.boxId);
      if (box) {
        pointerDrag = {
          kind: 'maskBody',
          boxId: box.id,
          startBox: { min: [...box.min], max: [...box.max] },
          startHit: [...hit.hitPoint],
          startCam: getActiveViewCamera(),
          startPt: pt,
          lastPt: pt,
          before: null,
          moved: false,
        };
        canvas.setPointerCapture?.(event.pointerId);
      }
      return;
    }

    activeHandleTarget = null;
    render();
  });

  listen(events, 'pointermove', event => {
    if (root && pointerId !== event.pointerId && !wrapper.contains(event.target)
        && !(modal && root.contains(ownerDocument.activeElement))) return;
    // A drag whose mouse-up never reached the page (another window took the foreground and got the
    // release, e.g. the Minecraft preview client starting up) would otherwise stay "held" and keep
    // orbiting / moving things with every later mouse move. No button down = the drag is over.
    if (pointerDrag && event.buttons === 0 && event.pointerType !== 'touch') endPointerDrag();

    const pt = localPoint(event);
    pt.shiftKey = event.shiftKey;
    pt.ctrlKey = event.ctrlKey;

    if (modal?.kind === 'fly') {
      if (ownerDocument.pointerLockElement === canvas || event.buttons) {
        modal.yaw = wrapAngle180(modal.yaw - event.movementX * 0.16);
        modal.pitch = clamp(modal.pitch + event.movementY * 0.16, -89.5, 89.5);
        applyFlyPose();
      }
      return;
    }

    if (modal?.kind === 'grab') {
      modal.lastPt = pt;
      modal.numInput = '';
      recomputeGrabFromPointer(pt);
      return;
    }
    if (modal?.kind === 'rotate') {
      modal.lastPt = pt;
      modal.numInput = '';
      recomputeRotateFromPointer(pt);
      return;
    }

    if (pointerDrag?.kind === 'maskDraw') {
      const ray = screenRay(pt.x, pt.y, pointerDrag.startCam, pt.width, pt.height);
      const [sx, sy, sz] = pointerDrag.startBlock;
      const hitPt = intersectRayPlane(ray, [sx, sy, sz], [0, 1, 0]);
      if (hitPt) {
        const cx = Math.floor(hitPt[0]);
        const cz = Math.floor(hitPt[2]);
        draftMaskBox = {
          min: [Math.min(sx, cx), sy, Math.min(sz, cz)],
          max: [Math.max(sx, cx), sy + 7, Math.max(sz, cz)],
        };
        render();
      }
      return;
    }

    if (pointerDrag?.kind === 'maskFace') {
      const ray = screenRay(pt.x, pt.y, pointerDrag.startCam, pt.width, pt.height);
      const param = closestAxisParamToRay(pointerDrag.face.center, pointerDrag.face.normal, ray);
      const step = Math.round(param - pointerDrag.startParam);
      const axis = pointerDrag.face.axis;
      const sign = pointerDrag.face.normal[axis];
      const nextMin = [...pointerDrag.startBox.min];
      const nextMax = [...pointerDrag.startBox.max];
      if (pointerDrag.face.corner === 'min') {
        nextMin[axis] = Math.min(nextMax[axis], pointerDrag.startBox.min[axis] + step * sign);
      } else {
        nextMax[axis] = Math.max(nextMin[axis], pointerDrag.startBox.max[axis] + step * sign);
      }
      callbacks.mutateMaskBoxLive?.(pointerDrag.boxId, { min: nextMin, max: nextMax });
      return;
    }

    if (pointerDrag?.kind === 'maskBody') {
      if (!pointerDrag.moved && Math.hypot(pt.x - pointerDrag.startPt.x, pt.y - pointerDrag.startPt.y) < 4) return;
      if (!pointerDrag.moved) {
        pointerDrag.moved = true;
        pointerDrag.before = callbacks.beginMaskEdit?.();
      }
      const startRay = screenRay(pointerDrag.startPt.x, pointerDrag.startPt.y, pointerDrag.startCam, pt.width, pt.height);
      const curRay = screenRay(pt.x, pt.y, pointerDrag.startCam, pt.width, pt.height);
      let dx = 0, dy = 0, dz = 0;
      if (pt.shiftKey) {
        const s0 = closestAxisParamToRay(pointerDrag.startHit, [0, 1, 0], startRay);
        const s1 = closestAxisParamToRay(pointerDrag.startHit, [0, 1, 0], curRay);
        dy = Math.round(s1 - s0);
      } else {
        const p0 = intersectRayPlane(startRay, pointerDrag.startHit, [0, 1, 0]);
        const p1 = intersectRayPlane(curRay, pointerDrag.startHit, [0, 1, 0]);
        if (p0 && p1) {
          dx = Math.round(p1[0] - p0[0]);
          dz = Math.round(p1[2] - p0[2]);
        }
      }
      const nextMin = [
        pointerDrag.startBox.min[0] + dx,
        pointerDrag.startBox.min[1] + dy,
        pointerDrag.startBox.min[2] + dz,
      ];
      const nextMax = [
        pointerDrag.startBox.max[0] + dx,
        pointerDrag.startBox.max[1] + dy,
        pointerDrag.startBox.max[2] + dz,
      ];
      callbacks.mutateMaskBoxLive?.(pointerDrag.boxId, { min: nextMin, max: nextMax });
      return;
    }

    if (pointerDrag?.kind === 'keyTweak') {
      if (Math.hypot(pt.x - pointerDrag.startPt.x, pt.y - pointerDrag.startPt.y) < 4) return;
      startGrabModal(pointerDrag.startPt, null);
      pointerDrag = { kind: 'modalDrag' };
      if (modal?.kind === 'grab') {
        modal.lastPt = pt;
        recomputeGrabFromPointer(pt);
      }
      return;
    }

    if (pointerDrag) {
      const dx = pt.x - pointerDrag.lastPt.x;
      const dy = pt.y - pointerDrag.lastPt.y;
      pointerDrag.lastPt = pt;

      if (pointerDrag.kind === 'orbit') {
        if (orbit.alignedAxis && !orbit.userOrthoPref) {
          // Blender Auto-Perspective when orbiting out of Front/Side/Top Ortho
          orbit.ortho = false;
        }
        orbit.alignedAxis = null;
        orbit.yaw = wrapAngle180(orbit.yaw - dx * 0.36);
        orbit.pitch = clamp(orbit.pitch + dy * 0.32, -89.5, 89.5);
        if (pointerDrag.lockedEdit) applyOrbitToLockedCamera(pointerDrag.before);
      } else if (pointerDrag.kind === 'pan') {
        const cam = orbitStateToCamera(orbit);
        const unitsPerPx = cam.ortho
          ? (cam.orthoHalfHeight * 2) / Math.max(1, pt.height)
          : (2 * orbit.distance * Math.tan((orbit.fovDeg * Math.PI) / 360)) / Math.max(1, pt.height);
        orbit.target = add3(
          orbit.target,
          add3(scale3(cam.right, -dx * unitsPerPx), scale3(cam.up, dy * unitsPerPx)),
        );
        if (pointerDrag.lockedEdit) applyOrbitToLockedCamera(pointerDrag.before);
      } else if (pointerDrag.kind === 'zoom') {
        orbit.distance = clamp(orbit.distance * Math.pow(1.008, dy), 1, 2000);
        if (pointerDrag.lockedEdit) applyOrbitToLockedCamera(pointerDrag.before);
      }
      notifyViewStateChange();
      render();
      return;
    }

    // Hover feedback inside viewport
    if (event.target === canvas) {
      const nextHover = hitTest(pt);
      const changed = JSON.stringify(nextHover) !== JSON.stringify(hoverInfo);
      hoverInfo = nextHover;
      canvas.style.cursor = nextHover ? 'pointer' : (transformMode === 'maskBox' ? 'crosshair' : 'default');
      if (changed) render();
    }
  });

  listen(events, 'pointerup', event => {
    if (root && pointerId !== event.pointerId) return;
    endPointerDrag();
  });

  /** Ends the running pointer drag as a normal release (shared by pointerup and the recovery paths). */
  function endPointerDrag() {
    if (pointerId !== undefined && canvas.hasPointerCapture?.(pointerId)) canvas.releasePointerCapture(pointerId);
    pointerId = undefined;
    if (!pointerDrag) return;
    if (pointerDrag.kind === 'maskDraw') {
      const box = draftMaskBox;
      draftMaskBox = null;
      pointerDrag = null;
      transformMode = 'move';
      if (box) {
        callbacks.addMaskBox?.(box.min, box.max);
      }
      notifyViewStateChange();
      render();
      return;
    }
    if (pointerDrag.kind === 'maskFace') {
      const before = pointerDrag.before;
      pointerDrag = null;
      callbacks.finishMaskEdit?.(before, false, '已調整遮罩盒尺寸');
      return;
    }
    if (pointerDrag.kind === 'maskBody') {
      const { moved, before } = pointerDrag;
      pointerDrag = null;
      if (moved && before) {
        callbacks.finishMaskEdit?.(before, false, '已移動遮罩盒');
      }
      return;
    }
    if (pointerDrag.kind === 'modalDrag') {
      pointerDrag = null;
      confirmModal();
      return;
    }
    if (pointerDrag.kind === 'keyTweak') {
      pointerDrag = null; // a click: selection only
      return;
    }
    if (pointerDrag.lockedEdit && pointerDrag.before) {
      callbacks.finish?.(pointerDrag.before, false, '已透過鎖定視角更新攝影機姿態');
    }
    pointerDrag = null;
    // Not interacting any more: Rendered shading can now ask for the settled (high-res) frame.
    notifyViewStateChange();
  }

  // Losing the window mid-drag means the button may be released elsewhere: finish the drag now.
  listen(ownerDocument.defaultView ?? window, 'blur', () => { if (pointerDrag) endPointerDrag(); });

  listen(canvas, 'wheel', event => {
    event.preventDefault();
    if (modal?.kind === 'fly') {
      flySpeed = clamp(flySpeed * (event.deltaY < 0 ? 1.2 : 0.84), 2, 300);
      notifyViewStateChange();
      render();
      return;
    }
    const factor = event.deltaY > 0 ? 1.13 : 0.885;
    if (viewMode === 'camera' && !lockCameraToView) {
      const sample = sampleTrack(state.track, state.playhead);
      if (sample?.pose) syncOrbitFromCameraPose(sample.pose);
      viewMode = 'orbit';
    }
    const before = (viewMode === 'camera' && lockCameraToView) ? callbacks.begin?.() : null;
    orbit.distance = clamp(orbit.distance * factor, 0.8, 2500);
    if (before) {
      applyOrbitToLockedCamera(before);
      callbacks.finish?.(before, false, '已推拉攝影機距離');
    }
    notifyViewStateChange();
    render();
  }, { passive: false });

  // --- Keyboard (Blender Viewport Operators & Navigation) ---
  function handleKeyDown(event) {
    if (modal?.kind === 'fly') {
      flyKeys.add(event.code);
      if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyE', 'KeyQ', 'KeyC', 'Space'].includes(event.code)) event.preventDefault();
      if (event.key === 'Enter') { event.preventDefault(); confirmModal(); }
      else if (event.key === 'Escape') { event.preventDefault(); cancelModal(); }
      return;
    }

    if (modal) {
      if (event.key === 'Enter') { event.preventDefault(); confirmModal(); return; }
      if (event.key === 'Escape') { event.preventDefault(); cancelModal(); return; }
      const lower = event.key.toLowerCase();
      if (modal.kind === 'grab' && ['x', 'y', 'z'].includes(lower)) {
        event.preventDefault();
        configureGrabConstraint(lower, event.shiftKey);
        return;
      }
      if (modal.kind === 'rotate' && ['x', 'y', 'z'].includes(lower)) {
        event.preventDefault();
        modal.axis = modal.axis === lower ? null : lower;
        recomputeRotateFromPointer(modal.lastPt);
        return;
      }
      if (/^[0-9.\-]$/.test(event.key) || event.key === 'Backspace') {
        event.preventDefault();
        if (event.key === 'Backspace') modal.numInput = modal.numInput.slice(0, -1);
        else if (event.key === '-') modal.numInput = modal.numInput.startsWith('-') ? modal.numInput.slice(1) : '-' + modal.numInput;
        else modal.numInput += event.key;
        if (modal.kind === 'grab') recomputeGrabFromPointer(modal.lastPt);
        else if (modal.kind === 'rotate') recomputeRotateFromPointer(modal.lastPt);
        return;
      }
      return;
    }

    if (event.target.matches?.('input,select,textarea') || (root ?? ownerDocument).querySelector('dialog[open]')) return;
    const viewportActive = ownerDocument.activeElement === canvas || wrapper.matches(':hover');
    if (!viewportActive) return;

    const lower = event.key.toLowerCase();

    // Ctrl + Alt + 0: Align Active Camera to View (Blender classic!)
    if (event.ctrlKey && event.altKey && (event.code === 'Digit0' || event.code === 'Numpad0')) {
      event.preventDefault();
      alignActiveCameraToView();
      return;
    }

    // Shift + ~ / Shift + F: Blender Walk / Fly Navigation
    if (event.shiftKey && (event.code === 'Backquote' || lower === 'f')) {
      event.preventDefault();
      startFlyModal();
      return;
    }

    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (event.key === 'Escape' && transformMode === 'maskBox') {
      event.preventDefault();
      draftMaskBox = null;
      transformMode = 'move';
      notifyViewStateChange();
      render();
      return;
    }

    if (lower === 'g') { event.preventDefault(); startGrabModal(null, null); }
    else if (lower === 'r') { event.preventDefault(); startRotateModal(null); }
    else if (lower === 'z') { event.preventDefault(); cycleShadingMode(); }
    else if (lower === 'i') { event.preventDefault(); callbacks.insertKeyframeFromViewport?.(getActiveViewCamera(), viewMode === 'camera'); }
    else if (event.shiftKey && lower === 'd') {
      event.preventDefault();
      if (!selectedMaskBox()) callbacks.duplicateSelected?.();
      startGrabModal(null, null);
    }
    else if (lower === 'x') { event.preventDefault(); callbacks.deleteSelected?.(); }
    else if (event.code === 'Digit0' || event.code === 'Numpad0') { event.preventDefault(); setCameraView(); }
    else if (event.code === 'Digit7' || event.code === 'Numpad7') { event.preventDefault(); snapAxisView(event.ctrlKey ? '-Y' : '+Y'); }
    else if (event.code === 'Digit1' || event.code === 'Numpad1') { event.preventDefault(); snapAxisView(event.ctrlKey ? '+Z' : '-Z'); }
    else if (event.code === 'Digit3' || event.code === 'Numpad3') { event.preventDefault(); snapAxisView(event.ctrlKey ? '-X' : '+X'); }
    else if (event.code === 'Digit5' || event.code === 'Numpad5') { event.preventDefault(); toggleOrtho(); }
    else if (event.code === 'Digit9' || event.code === 'Numpad9') {
      event.preventDefault();
      orbit.yaw = wrapAngle180(orbit.yaw + 180);
      orbit.pitch = -orbit.pitch;
      render();
    }
    else if (event.key === 'Home') { event.preventDefault(); frameAll(); }
    else if (event.key === '.' || event.code === 'NumpadDecimal') { event.preventDefault(); frameSelected(); }
  }

  function handleKeyUp(event) { flyKeys.delete(event.code); }

  function clearInteraction() {
    if (pointerId !== undefined && canvas.hasPointerCapture?.(pointerId)) {
      canvas.releasePointerCapture(pointerId);
    }
    pointerId = undefined;
    const drag = pointerDrag;
    pointerDrag = null;
    draftMaskBox = null;
    if (modal) cancelModal();
    else if ((drag?.kind === 'maskFace' || drag?.kind === 'maskBody') && drag.before) {
      callbacks.finishMaskEdit?.(drag.before, true);
    } else if (drag?.lockedEdit && drag.before) callbacks.finish?.(drag.before, true);
    flyKeys.clear();
  }

  listen(events, 'pointercancel', event => {
    if (pointerId === event.pointerId) clearInteraction();
  });
  if (!root) {
    listen(events, 'keydown', handleKeyDown);
    listen(events, 'keyup', handleKeyUp);
  }
  if (gl) {
    listen(canvas, 'webglcontextlost', event => {
      event.preventDefault();
      contextLost = true;
      cancelAnimationFrame(renderRaf);
      renderRaf = null;
      // The GPU objects are already invalid. Keep the replay and terrain data on the CPU.
      releaseGlResources(false);
    });
    listen(canvas, 'webglcontextrestored', () => {
      if (disposed) return;
      contextLost = false;
      initGlResources();
      lastTerrainRef = undefined;
      if (state.liveTerrain) {
        applyTerrainChanges(state.liveTerrain, { dirty: state.liveTerrain.chunks.keys() });
      } else {
        render();
      }
      callbacks.onContextRestored?.();
    });
  }
  const observer = new ResizeObserver(() => render());
  observer.observe(wrapper);

  const api = {
    handleKeyDown,
    handleKeyUp,
    clearInteraction,
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.abort();
      observer.disconnect?.();
      delete canvas.mcrViewport;
      if (pointerId !== undefined && canvas.hasPointerCapture?.(pointerId)) {
        canvas.releasePointerCapture(pointerId);
      }
      cancelAnimationFrame(renderRaf);
      cancelAnimationFrame(flyRaf);
      flyKeys.clear();
      if (ownerDocument.pointerLockElement === canvas) ownerDocument.exitPointerLock?.();
      releaseGlResources(gl && !isContextLost());
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    },
    update(nextState, resetView = false) {
      state = { ...state, ...nextState };
      if (resetView || !hasFramedOnce) {
        hasFramedOnce = true;
        frameAll();
      } else {
        render();
      }
    },
    render,
    frameAll,
    frameSelected,
    setCameraView,
    setLockCameraToView,
    alignActiveCameraToView,
    snapAxisView,
    toggleOrtho,
    setShadingMode,
    cycleShadingMode,
    setRenderedBackdrop,
    getRenderTimings: () => [...renderTimings],
    applyTerrainChanges,
    setTransformMode(mode) {
      if (!['move', 'rotate', 'maskBox'].includes(mode)) return;
      cancelModal(true);
      draftMaskBox = null;
      transformMode = mode;
      activeHandleTarget = null;
      state.showGizmo = true;
      if (mode === 'rotate') {
        frameSelected();
        return;
      }
      notifyViewStateChange();
      render();
    },
    startFlyModal,
    startGrabModal: () => startGrabModal(null, null),
    startRotateModal: () => startRotateModal(null),
    getViewState,
    getHandleScreenPoints,
  };
  // Automation hook (e2e / live tests): the canvas carries its own viewport API.
  canvas.mcrViewport = api;
  return api;
}
