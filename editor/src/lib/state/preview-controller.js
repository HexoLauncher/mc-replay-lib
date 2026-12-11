import { parseFrameContainer } from '../core/client-preview.js';
import { forward, toYawPitchRoll } from '../core/model.js';

/**
 * Live preview frames from the resident Minecraft client (client-mod/ via
 * `POST /api/replay/frame`). Only the newest request is kept: while one frame is
 * in flight, later camera/time changes replace the queued one instead of piling up.
 */

export function frameRequestBody(sample, options = {}, viewSettings = {}) {
  const interactive = Boolean(options.interactive);
  const height = interactive ? 225 : 450;
  const aspect = (options.aspect && Number.isFinite(options.aspect)) ? options.aspect : (16 / 9);
  const width = Math.min(1600, Math.max(160, Math.round((height * aspect) / 8) * 8));
  const pose = options.overrideCameraPose ?? {
    position: sample.pose.position,
    forward: forward(sample.pose.rotation),
    roll_deg: toYawPitchRoll(sample.pose.rotation)[2],
    fov_deg: sample.pose.fov_deg,
  };
  return {
    replay_ms: Math.max(0, Math.round(sample.replay_ms)),
    width,
    height,
    interactive,
    ...(options.target === 'viewport' ? { depth: true } : {}),
    position: pose.position.map(v => Number(v.toFixed(3))),
    forward: pose.forward.map(v => Number(v.toFixed(5))),
    roll_deg: Number((pose.roll_deg ?? 0).toFixed(2)),
    fov_deg: Number((pose.fov_deg ?? 70).toFixed(2)),
    ...(Number.isFinite(viewSettings.renderDistance) ? { render_distance: viewSettings.renderDistance } : {}),
    ...(typeof viewSettings.fog === 'boolean' ? { fog: viewSettings.fog } : {}),
    ...(typeof viewSettings.shaders === 'boolean' ? { shaders: viewSettings.shaders } : {}),
  };
}

/**
 * @param {import('../backend.js').EditorBackend} backend
 * @param {{ onImage?: (url: string | null) => void, onStatus?: (text: string, state: string) => void }} [callbacks]
 */
export function createPreview(backend, { onImage, onStatus } = {}) {
  const retiredUrls = new Map();
  let pendingRequest;


  let desiredFrame = null;
  let frameBusy = false;
  let frameTimer = null;
  let settleTimer = null;
  let completedFrameKey = '';
  let epoch = 0;
  let frameObjectUrl = null;
  let viewportFrameConsumer = null;
  /** Client view settings sent with every frame: render distance (chunks) and fog. */
  let viewSettings = {};

  function setPreviewViewSettings(settings) {
    viewSettings = { ...settings };
  }

  function setStatus(text, state = '') {
    onStatus?.(text, state);
  }

  function resetPreview() {
    epoch++;
    pendingRequest?.abort();
    completedFrameKey = '';
    desiredFrame = null;
    clearTimeout(frameTimer);
    clearTimeout(settleTimer);
    frameTimer = null;
    settleTimer = null;
    viewportFrameConsumer?.(null);
    viewportFrameConsumer = null;
    if (frameObjectUrl) URL.revokeObjectURL(frameObjectUrl);
    frameObjectUrl = null;
    for (const [url, timer] of retiredUrls) {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
    }
    retiredUrls.clear();
    onImage?.(null);
  }

  /** Forget the last completed frame so the next request always renders. */
  function invalidatePreview() {
    completedFrameKey = '';
  }

  /** Builds the bridge request body for a camera pose (exported for tests). */
  function requestPreview(sample, summary, online, options = {}) {
    if (!sample || !summary || !online) return;
    if (options.target === 'viewport') viewportFrameConsumer = options.onFrameBlob;
    const body = frameRequestBody(sample, options, viewSettings);
    const key = `${options.target ?? 'camera'}:${JSON.stringify(body)}`;
    // target 'viewport' feeds the 3D viewport's Rendered shading and leaves the camera panel alone.
    desiredFrame = { body, key, epoch, onFrameBlob: options.onFrameBlob, target: options.target ?? 'camera',
      proxyDepth: options.proxyDepth, interactive: Boolean(options.interactive) };
    if (!frameBusy && !frameTimer && key !== completedFrameKey) {
      frameTimer = setTimeout(runFrameRender, options.interactive ? 8 : 16);
    }
    // A sharper frame once interaction pauses.
    clearTimeout(settleTimer);
    if (options.interactive) {
      settleTimer = setTimeout(() => {
        requestPreview(sample, summary, online, { ...options, interactive: false });
      }, 95);
    }
  }

  async function runFrameRender() {
    frameTimer = null;
    if (frameBusy || !desiredFrame || desiredFrame.key === completedFrameKey) return;
    const job = desiredFrame;
    frameBusy = true;
    if (!completedFrameKey) setStatus('正在向 Minecraft 客戶端要求畫面…', 'busy');

    const t0 = performance.now();
    try {
      pendingRequest = new AbortController();
      const res = await backend.frame(job.body, pendingRequest.signal);
      let blob, depth = null;
      if (res.headers.get('Content-Type')?.split(';')[0].trim() === 'application/x-mcreplay-frame') {
        const frame = parseFrameContainer(await res.arrayBuffer());
        blob = new Blob([frame.bmp], { type: 'image/bmp' });
        depth = frame.depth;
      } else blob = await res.blob();
      if (job.epoch !== epoch) return;

      if (job.target === 'viewport' && job.onFrameBlob) {
        // Decode away from pointer handlers; the viewport owns and closes the bitmap.
        const bitmap = await createImageBitmap(blob);
        if (job.epoch !== epoch) { bitmap.close(); return; }
        job.onFrameBlob({ bitmap, depth, pose: job.body, proxyDepth: job.proxyDepth, interactive: job.interactive });
      } else {
        const prevUrl = frameObjectUrl;
        frameObjectUrl = URL.createObjectURL(blob);
        onImage?.(frameObjectUrl);
        if (prevUrl) retiredUrls.set(prevUrl, setTimeout(() => {
          URL.revokeObjectURL(prevUrl);
          retiredUrls.delete(prevUrl);
        }, 250));
      }

      completedFrameKey = job.key;
      const clientMs = Number(res.headers.get('X-Render-Elapsed-Ms')) || 0;
      const totalMs = performance.now() - t0;
      setStatus(`${job.body.width}×${job.body.height} · 錄影 ${(job.body.replay_ms / 1000).toFixed(2)}s · ${totalMs.toFixed(0)} ms（客戶端 ${clientMs.toFixed(0)} ms）`, 'ok');
    } catch (error) {
      if (job.epoch === epoch) {
        completedFrameKey = job.key;
        if (error?.starting) {
          setStatus(error.progress || error.message || '預覽客戶端啟動中…', 'starting');
        } else {
          setStatus(error.message, 'error');
        }
      }
    } finally {
      frameBusy = false;
      pendingRequest = undefined;
      if (desiredFrame && desiredFrame.key !== completedFrameKey) {
        frameTimer = setTimeout(runFrameRender, 10);
      }
    }
  }


  return { setPreviewViewSettings, resetPreview, invalidatePreview, requestPreview };
}
