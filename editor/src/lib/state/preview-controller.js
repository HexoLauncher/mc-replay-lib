import { parseFrameContainer } from '../core/client-preview.js';
import { forward, toYawPitchRoll } from '../core/model.js';

/**
 * Live preview frames from the resident Minecraft client (client-mod/ via
 * `POST /api/replay/frame`). Only the newest request per target ('camera' and
 * 'viewport') is kept: while one frame is in flight, later camera/time changes
 * replace the queued one instead of piling up. In Rendered shading both targets
 * share the single client, prioritizing the active interaction and refreshing
 * the other target once idle (or sharing one frame in Camera View).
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
    ...(viewSettings.shaderPack ? { shader_pack: viewSettings.shaderPack } : {}),
  };
}

/**
 * Returns true when a single viewport frame (with matching pose and vertical
 * FOV, and width >= camera width at the same height) can feed both the 3D
 * viewport backdrop and a center-cropped 16:9 camera preview.
 */
export function canShareCameraFrame(viewportBody, cameraBody) {
  if (!viewportBody || !cameraBody) return false;
  if (viewportBody.replay_ms !== cameraBody.replay_ms) return false;
  if (viewportBody.height !== cameraBody.height || viewportBody.width < cameraBody.width) return false;
  if (Math.abs(viewportBody.roll_deg - cameraBody.roll_deg) > 0.05) return false;
  if (Math.abs(viewportBody.fov_deg - cameraBody.fov_deg) > 0.05) return false;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(viewportBody.position[i] - cameraBody.position[i]) > 1e-3) return false;
    if (Math.abs(viewportBody.forward[i] - cameraBody.forward[i]) > 1e-4) return false;
  }
  return true;
}

/**
 * Synchronously copies the centered `targetWidth × targetHeight` slice out of a
 * wider decoded ImageBitmap before ownership of the bitmap transfers to WebGL.
 */
function captureSharedCameraCrop(bitmap, targetWidth, targetHeight) {
  const srcW = bitmap?.width ?? 0;
  const srcH = bitmap?.height ?? 0;
  if (!srcW || !srcH || (srcW === targetWidth && srcH === targetHeight)) return null;
  if (srcW < targetWidth || srcH < targetHeight) return null;
  const sx = Math.round((srcW - targetWidth) / 2);
  const sy = Math.round((srcH - targetHeight) / 2);
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(bitmap, sx, sy, targetWidth, targetHeight, 0, 0, targetWidth, targetHeight);
      return () => canvas.convertToBlob({ type: 'image/png' });
    }
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(bitmap, sx, sy, targetWidth, targetHeight, 0, 0, targetWidth, targetHeight);
      return () => new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    }
  }
  return null;
}

/**
 * @param {import('../backend.js').EditorBackend} backend
 * @param {{ onImage?: (url: string | null) => void, onStatus?: (text: string, state: string, detail?: string) => void }} [callbacks]
 */
export function createPreview(backend, { onImage, onStatus } = {}) {
  const retiredUrls = new Map();
  let pendingRequest;

  /** @type {{ camera: any, viewport: any }} */
  const desired = { camera: null, viewport: null };
  const completed = { camera: '', viewport: '' };
  let priorityTarget = 'camera';
  let isInteracting = false;
  let frameBusy = false;
  let frameTimer = null;
  let settleTimer = null;
  let epoch = 0;
  let frameObjectUrl = null;
  let viewportFrameConsumer = null;
  /** Client view settings sent with every frame. */
  let viewSettings = {};

  function setPreviewViewSettings(settings) {
    viewSettings = { ...settings };
  }

  function setStatus(text, state = '', detail = undefined) {
    onStatus?.(text, state, detail);
  }

  function isDirty(target) {
    const job = desired[target];
    return Boolean(job && job.key !== completed[target]);
  }

  function pickNextJob() {
    const primary = priorityTarget;
    const secondary = primary === 'viewport' ? 'camera' : 'viewport';
    if (isDirty(primary)) return desired[primary];
    if (!isInteracting && isDirty(secondary)) return desired[secondary];
    return null;
  }

  function deliverCameraBlob(blob) {
    const prevUrl = frameObjectUrl;
    frameObjectUrl = URL.createObjectURL(blob);
    onImage?.(frameObjectUrl);
    if (prevUrl) retiredUrls.set(prevUrl, setTimeout(() => {
      URL.revokeObjectURL(prevUrl);
      retiredUrls.delete(prevUrl);
    }, 250));
  }

  function pausePreview() {
    desired.camera = null;
    desired.viewport = null;
    isInteracting = false;
    clearTimeout(frameTimer);
    clearTimeout(settleTimer);
    frameTimer = null;
    settleTimer = null;
  }

  function resetPreview() {
    epoch++;
    pendingRequest?.abort();
    completed.camera = '';
    completed.viewport = '';
    priorityTarget = 'camera';
    pausePreview();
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
    setStatus('', '');
  }

  /** Forget the last completed frames so the next request always renders. */
  function invalidatePreview() {
    completed.camera = '';
    completed.viewport = '';
  }

  /** Builds and queues preview requests for camera, viewport, or both (exported for tests). */
  function requestPreview(sample, summary, online, options = {}) {
    if (!sample || !summary || !online) return;

    if (options.viewport) {
      const vp = options.viewport;
      viewportFrameConsumer = vp.onFrameBlob;
      const priority = options.priority === 'viewport' ? 'viewport' : 'camera';
      const interactive = Boolean(options.interactive);
      const camAspect = options.camera?.aspect ?? (16 / 9);

      let shared = false;
      if (vp.shared) {
        const sharedCamBody = frameRequestBody(sample, { target: 'camera', interactive, aspect: camAspect }, viewSettings);
        const sharedVpBody = frameRequestBody(sample, {
          target: 'viewport',
          interactive,
          aspect: vp.aspect,
          overrideCameraPose: vp.overrideCameraPose,
        }, viewSettings);
        if (canShareCameraFrame(sharedVpBody, sharedCamBody)) {
          shared = true;
          desired.viewport = {
            body: sharedVpBody,
            key: `viewport:${JSON.stringify(sharedVpBody)}`,
            epoch,
            target: 'viewport',
            onFrameBlob: vp.onFrameBlob,
            proxyDepth: vp.proxyDepth,
            interactive,
            sharedCamera: {
              key: `camera:${JSON.stringify(sharedCamBody)}`,
              width: sharedCamBody.width,
              height: sharedCamBody.height,
            },
          };
          desired.camera = null;
          priorityTarget = 'viewport';
          isInteracting = interactive;
        }
      }

      if (!shared) {
        const camInteractive = interactive && priority === 'camera';
        const vpInteractive = interactive && priority === 'viewport';
        const camBody = frameRequestBody(sample, { target: 'camera', interactive: camInteractive, aspect: camAspect }, viewSettings);
        const vpBody = frameRequestBody(sample, {
          target: 'viewport',
          interactive: vpInteractive,
          aspect: vp.aspect,
          overrideCameraPose: vp.overrideCameraPose,
        }, viewSettings);
        desired.camera = {
          body: camBody,
          key: `camera:${JSON.stringify(camBody)}`,
          epoch,
          target: 'camera',
          interactive: camInteractive,
        };
        desired.viewport = {
          body: vpBody,
          key: `viewport:${JSON.stringify(vpBody)}`,
          epoch,
          target: 'viewport',
          onFrameBlob: vp.onFrameBlob,
          proxyDepth: vp.proxyDepth,
          interactive: vpInteractive,
        };
        priorityTarget = priority;
        isInteracting = interactive;
      }
    } else {
      const target = options.target ?? 'camera';
      const other = target === 'viewport' ? 'camera' : 'viewport';
      if (target === 'viewport') viewportFrameConsumer = options.onFrameBlob;
      const body = frameRequestBody(sample, options, viewSettings);
      const key = `${target}:${JSON.stringify(body)}`;
      desired[target] = {
        body,
        key,
        epoch,
        onFrameBlob: options.onFrameBlob,
        target,
        proxyDepth: options.proxyDepth,
        interactive: Boolean(options.interactive),
      };
      desired[other] = null;
      priorityTarget = target;
      isInteracting = Boolean(options.interactive);
    }

    const next = pickNextJob();
    if (!frameBusy && !frameTimer && next) {
      frameTimer = setTimeout(runFrameRender, next.interactive ? 8 : 16);
    }
    // A sharper frame once interaction pauses (and idle catch-up for the other target).
    clearTimeout(settleTimer);
    if (options.interactive) {
      settleTimer = setTimeout(() => {
        requestPreview(sample, summary, online, { ...options, interactive: false });
      }, 95);
    }
  }

  async function runFrameRender() {
    frameTimer = null;
    const job = pickNextJob();
    if (frameBusy || !job) return;
    frameBusy = true;
    if (!completed.camera && !completed.viewport) setStatus('正在向 Minecraft 客戶端要求畫面…', 'busy');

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
        const encodeSharedCrop = job.sharedCamera
          ? captureSharedCameraCrop(bitmap, job.sharedCamera.width, job.sharedCamera.height)
          : null;
        job.onFrameBlob({ bitmap, depth, pose: job.body, proxyDepth: job.proxyDepth, interactive: job.interactive });
        if (job.sharedCamera) {
          const camBlob = encodeSharedCrop ? (await encodeSharedCrop()) ?? blob : blob;
          if (job.epoch !== epoch) return;
          deliverCameraBlob(camBlob);
          completed.camera = job.sharedCamera.key;
        }
      } else {
        deliverCameraBlob(blob);
      }

      completed[job.target] = job.key;
      const clientMs = Number(res.headers.get('X-Render-Elapsed-Ms')) || 0;
      const totalMs = performance.now() - t0;
      if (job.target === 'camera' || job.sharedCamera || !frameObjectUrl) {
        const statusW = job.sharedCamera ? job.sharedCamera.width : job.body.width;
        const statusH = job.sharedCamera ? job.sharedCamera.height : job.body.height;
        setStatus(
          `錄影 ${(job.body.replay_ms / 1000).toFixed(2)}s`,
          'ok',
          `解析度 ${statusW}×${statusH}；本次取得畫面花了 ${totalMs.toFixed(0)} ms（其中客戶端算繪 ${clientMs.toFixed(0)} ms）`,
        );
      }
    } catch (error) {
      if (job.epoch === epoch) {
        completed[job.target] = job.key;
        if (job.sharedCamera) completed.camera = job.sharedCamera.key;
        if (error?.starting) {
          setStatus(error.progress || error.message || '預覽客戶端啟動中…', 'starting');
        } else {
          setStatus(error.message, 'error');
        }
      }
    } finally {
      frameBusy = false;
      pendingRequest = undefined;
      const next = pickNextJob();
      if (next) {
        frameTimer = setTimeout(runFrameRender, next.target === job.target ? 10 : 16);
      }
    }
  }

  return { setPreviewViewSettings, pausePreview, resetPreview, invalidatePreview, requestPreview };
}
