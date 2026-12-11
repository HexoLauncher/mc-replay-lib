// Run with node scripts/check-depth-reproj.mjs [--proxy-depth=48]. No dependencies.
import { parseFrameContainer } from '../editor/client-preview.js';
import { renderedFrameCamera, unprojectDepthSample, projectDepthSample, reprojectBackdropUV } from '../editor/viewport3d.js';
import { add3, scale3 } from '../editor/math3d.js';
import { forward, fromMinecraftAngles, fromYawPitchRoll } from '../editor/model.js';

export function decodeBMP(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.byteLength < 54 || v.getUint16(0, true) !== 0x4d42 || v.getUint32(14, true) < 40) throw Error('Invalid BMP');
  const offset = v.getUint32(10, true), width = v.getInt32(18, true), signedHeight = v.getInt32(22, true);
  const height = Math.abs(signedHeight), bits = v.getUint16(28, true), stride = Math.ceil(width * bits / 32) * 4;
  if (width <= 0 || !height || ![24, 32].includes(bits) || v.getUint32(30, true) !== 0 || v.getUint16(26, true) !== 1 || offset + stride * height > bytes.length) throw Error('Unsupported/truncated BMP');
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const src = offset + (signedHeight < 0 ? y : height - 1 - y) * stride + x * bits / 8;
    rgb.set([bytes[src + 2], bytes[src + 1], bytes[src]], (y * width + x) * 3);
  }
  return { width, height, rgb };
}

const base = process.env.EDITOR_URL || 'http://127.0.0.1:7878';
async function json(path) {
  const r = await fetch(base + path);
  if (!r.ok) throw Error(`${path}: HTTP ${r.status}`);
  return r.json();
}
async function frame(pose, depth = false) {
  const r = await fetch(base + '/api/replay/frame', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...pose, interactive: false, ...(depth ? { depth: true } : {}) }), signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw Error(`Frame HTTP ${r.status}: ${await r.text()}`);
  const buffer = await r.arrayBuffer();
  if (r.headers.get('Content-Type')?.startsWith('application/x-mcreplay-frame')) {
    const parsed = parseFrameContainer(buffer);
    return { ...decodeBMP(parsed.bmp), depth: parsed.depth };
  }
  return { ...decodeBMP(new Uint8Array(buffer)), reason: r.headers.get('X-Bridge-Depth') };
}

function warp(source, captured, current, proxyDepth) {
  const { width: w, height: h } = source, count = w * h;
  const depthRGB = new Uint8Array(count * 3), proxyRGB = new Uint8Array(count * 3);
  const zbuf = new Float64Array(count).fill(Infinity), proxyMask = new Uint8Array(count);
  // Forward splat each colour pixel using its half-resolution depth sample.
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const uv = [(x + 0.5) / w, (y + 0.5) / h];
    const d = source.depth.data[Math.min(source.depth.height - 1, Math.floor(y / 2)) * source.depth.width + Math.min(source.depth.width - 1, Math.floor(x / 2))];
    const p = projectDepthSample(unprojectDepthSample(uv, d, captured), current);
    if (!p) continue;
    const tx = Math.round(p[0] * w - 0.5), ty = Math.round(p[1] * h - 0.5), z = d === 0 ? Number.MAX_VALUE : p[2];
    // A 2x2 splat closes sampling cracks; the z-buffer keeps the nearest surface.
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      const xx = tx + dx, yy = ty + dy, i = yy * w + xx;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h || z >= zbuf[i]) continue;
      zbuf[i] = z; depthRGB.set(source.rgb.subarray((y * w + x) * 3, (y * w + x) * 3 + 3), i * 3);
    }
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const uv = reprojectBackdropUV([(x + 0.5) / w, 1 - (y + 0.5) / h], current, captured, proxyDepth, w / h);
    if (!uv || uv.some(v => v < 0 || v >= 1)) continue;
    const sx = Math.floor(uv[0] * w), sy = Math.min(h - 1, Math.floor((1 - uv[1]) * h)), i = y * w + x;
    proxyRGB.set(source.rgb.subarray((sy * w + sx) * 3, (sy * w + sx) * 3 + 3), i * 3); proxyMask[i] = 1;
  }
  return { depthRGB, proxyRGB, zbuf, proxyMask };
}

async function main() {
  const { summary } = await json('/api/status');
  if (!summary) throw Error('No recording open in editor');
  const player = summary.trajectories.find(t => t.is_player && t.samples.length);
  if (!player) throw Error('Recording has no player trajectory');
  const path = await json(`/api/replay/entity-path?id=${player.entity_id}&start_ms=0&end_ms=${summary.duration_ms}`);
  const samples = path.samples.length ? path.samples : player.samples;
  const s = samples[Math.floor(samples.length / 2)];
  const pose = { replay_ms: s[0], position: [s[1], s[2] + 1.62, s[3]], forward: forward(fromMinecraftAngles(s[4] ?? 0, Math.max(12, s[5] ?? 0))), roll_deg: 0, fov_deg: 70, width: 800, height: 450 };
  const proxyDepth = Number(process.argv.find(a => a.startsWith('--proxy-depth='))?.split('=')[1] ?? 48);
  if (!Number.isFinite(proxyDepth) || proxyDepth <= 0) throw Error('Invalid proxy depth');
  console.log(`recording=${summary.file_name}; player=${player.entity_id}; pose=${JSON.stringify(pose)}`);
  console.log(`proxyDepth=${proxyDepth} (viewport orbit distance; default 48, override with --proxy-depth)`);
  const a = await frame(pose, true);
  if (!a.depth) { console.log(`bridge returned no depth${a.reason ? ` (${a.reason})` : ''}`); process.exitCode = 2; return; }
  const c = renderedFrameCamera(pose);
  const yaw = Math.atan2(-c.forward[0], -c.forward[2]) * 180 / Math.PI;
  const pitch = Math.asin(-c.forward[1]) * 180 / Math.PI;
  const variants = [ ['right 2', { position: add3(c.position, scale3(c.right, 2)) }], ['up 2', { position: add3(c.position, scale3(c.up, 2)) }], ['forward 4', { position: add3(c.position, scale3(c.forward, 4)) }], ['yaw 10', { forward: forward(fromYawPitchRoll(yaw + 10, pitch, 0)) }] ];
  for (const [label, change] of variants) {
    const next = { ...pose, ...change }, b = await frame(next), warped = warp(a, c, renderedFrameCamera(next), proxyDepth);
    if (b.width !== a.width || b.height !== a.height) throw Error('Frame dimensions changed');
    const errors = [0,0,0]; let covered = 0, depthCovered = 0, proxyCovered = 0;
    for (let i = 0; i < a.width * a.height; i++) {
      const hasDepth = Number.isFinite(warped.zbuf[i]);
      depthCovered += Number(hasDepth); proxyCovered += warped.proxyMask[i];
      if (!hasDepth || !warped.proxyMask[i]) continue;
      covered++;
      for (let k = 0; k < 3; k++) {
        const j = i * 3 + k;
        [a.rgb, warped.proxyRGB, warped.depthRGB].forEach((rgb, n) => { errors[n] += Math.abs(rgb[j] - b.rgb[j]); });
      }
    }
    const percent = n => (100 * n / (a.width * a.height)).toFixed(2);
    console.log(`${label}: MAE RGB/255 no warp / proxy plane / depth = ${errors.map(e => covered ? (e / (covered * 3)).toFixed(3) : 'n/a').join(' / ')}; common coverage=${percent(covered)}%; individual coverage no warp/proxy/depth=100/${percent(proxyCovered)}/${percent(depthCovered)}%`);
  }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
