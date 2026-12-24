import { flushSync, untrack } from 'svelte';
import { defaultDemoTrack } from '../backend.js';
import { createViewport } from '../rendering/viewport3d.js';
import { createTimelineAndCurveEditors } from '../rendering/editors2d.js';
import { createPreview } from './preview-controller.js';
import { createTerrainController } from './terrain-controller.js';
import { bindEditorShortcuts } from './editor-shortcuts.js';
import { editorStorage } from './editor-storage.js';
import { createRecordingActions } from './recording-actions.js';
import { classifyMaskError, hasActiveMask, inspectBridgeMaskResponse, toBridgeMaskPayload } from '../core/mask.js';
import {
  clone,
  fromMinecraftAngles,
  fromYawPitchRoll,
  getKeyTangentMode,
  sampleTrack,
  toYawPitchRoll,
  validateTrack,
} from '../core/model.js';

/**
 * Lifecycle wiring for one ReplayEditor instance: creates imperative renderers,
 * connects DOM/keyboard listeners, and drives renderer updates via Svelte 5 effects.
 *
 * @param {HTMLElement} root
 * @param {import('./editor-view.svelte.js').EditorView} view
 * @param {import('../backend.js').EditorBackend} backend
 * @param {Pick<import('../index.js').ReplayEditorProps, 'recordingPath' | 'storageKey' | 'onStatus'>} options
 */
export function createEditor(root, view, backend, { recordingPath, storageKey, onStatus }) {
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  const {
    cameraDocument,
    maskDocument,
    exportState,
    playback,
    curveView,
    replayData,
    follow,
    viewport: viewportState,
    preview,
  } = view;

  const { invalidatePreview, requestPreview, resetPreview, setPreviewViewSettings } = createPreview(backend, {
    onImage: url => preview.setImage(url),
    onStatus: (text, state, detail) => preview.setStatus(text, state, detail),
  });

  function status(message) {
    if (signal.aborted) return;
    view.statusLine.post(message);
    onStatus?.(message);
  }

  function finishGesture(before, cancel, cancelLabel, commitLabel) {
    if (cancel) {
      cameraDocument.restoreTrack(before);
      status(cancelLabel);
      return;
    }
    try {
      validateTrack(cameraDocument.track);
      view.commitTrack(before, commitLabel);
    } catch (err) {
      cameraDocument.restoreTrack(before);
      status(err.message);
    }
  }

  function scheduleEntityFetch() {
    const sample = sampleTrack(cameraDocument.track, playback.playhead);
    replayData.scheduleEntityFetch(backend, sample?.replay_ms ?? 0, view.replayDuration, playback.playing, signal);
  }

  function setTrack(next, source) {
    cameraDocument.setTrack(next);
    playback.seek(cameraDocument.track.keyframes[0].output_ms);
    playback.stop();
    view.requestViewportReset();
    scheduleEntityFetch();
    status(source === 'demo' ? '已載入示範 3D 攝影機路徑' : `已載入路徑（${source}）`);
  }

  function finishMaskGesture(before, cancel, cancelLabel, commitLabel) {
    if (cancel) {
      maskDocument.restore(before);
      status(cancelLabel);
      return;
    }
    if (maskDocument.commit(before)) {
      status(commitLabel);
    }
  }

  function applyReplaySummary(summary, autoUseTrack = true) {
    resetPreview();
    terrain.reset();
    replayData.applySummary(summary);
    void replayData.loadBlockCatalog(backend, signal);
    if (autoUseTrack) {
      maskDocument.load(summary.mask ?? null);
      view.selectionKind = 'keyframe';
    }
    follow.syncTarget();
    view.archive.trimStart = '0';
    view.archive.trimEnd = (Math.max(100, summary.duration_ms) / 1000).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');

    if (autoUseTrack && summary.embedded_track?.keyframes?.length) {
      setTrack(summary.embedded_track, `${summary.file_name} 內嵌路徑`);
    } else if (autoUseTrack) {
      const point = summary.trajectories?.find(t => t.is_player && t.samples?.length)?.samples[0];
      const ground = summary.terrain;
      const pose = point
        ? { position: [point[1], point[2] + 3.5, point[3] + 6], rotation: fromMinecraftAngles(point[4], Math.max(15, point[5]), 0), fov_deg: 70 }
        : { position: [ground?.min_x ?? 0, (ground?.max_y ?? 64) + 24, ground?.min_z ?? 0], rotation: fromYawPitchRoll(0, 35, 0), fov_deg: 70 };
      const poseEnd = clone(pose);
      poseEnd.position = [pose.position[0] + 12, pose.position[1] + 2, pose.position[2] - 10];
      setTrack({
        keyframes: [
          { output_ms: 0, replay_ms: point?.[0] ?? 0, pose },
          { output_ms: Math.max(1000, summary.duration_ms), replay_ms: summary.duration_ms, pose: poseEnd },
        ],
      }, '錄影初始 3D 鏡頭');
    } else {
      view.requestViewportReset();
      scheduleEntityFetch();
    }
    preview.pollNow();
  }

  const viewport = createViewport(view.refs.viewport3d, view.refs.viewportHud, {
    select(index, additive) {
      view.selectionKind = 'keyframe';
      cameraDocument.selectKey(index, additive);
      playback.playhead = cameraDocument.track.keyframes[cameraDocument.selected].output_ms;
      view.stopPlayback();
    },
    selectMaskBox: (id, openTab = false) => flushSync(() => {
      view.selectMaskBox(id, openTab);
      view.stopPlayback();
    }),
    addMaskBox: (min, max) => flushSync(() => {
      const box = maskDocument.addBox({ min, max });
      view.selectionKind = 'mask';
      view.selectPropertyTab('viewMaskPane');
      status(`已新增遮罩盒：${box.name}`);
      return box;
    }),
    beginMaskEdit: () => (view.stopPlayback(), maskDocument.snapshot()),
    mutateMaskBoxLive: (id, patch) => flushSync(() => {
      maskDocument.mutateBoxLive(id, patch);
    }),
    restoreMaskSchedule: snapshot => flushSync(() => {
      maskDocument.restore(snapshot);
    }),
    finishMaskEdit: (before, cancel, label) => finishMaskGesture(before, cancel, '已取消遮罩編輯', label),
    begin: () => (view.stopPlayback(), clone(cameraDocument.track)),
    restoreWorkingTrack: snapshot => { cameraDocument.track = clone(snapshot); },
    moveSelected3D: (nextPos, delta) => flushSync(() => {
      cameraDocument.moveSelected3D(nextPos, delta, playback.playhead, playback.autoKey, ms => view.snapTime(ms));
    }),
    moveHandle3D: (index, side, nextPos) => flushSync(() => {
      cameraDocument.moveHandle3D(index, side, nextPos);
    }),
    rotateSelectedQuaternion: rotation => flushSync(() => {
      cameraDocument.rotateSelected(rotation, playback.playhead, playback.autoKey, ms => view.snapTime(ms));
    }),
    rotateSelected3D: (yaw, pitch, roll) => flushSync(() => {
      cameraDocument.rotateSelected(fromYawPitchRoll(yaw, pitch, roll), playback.playhead, playback.autoKey, ms => view.snapTime(ms));
    }),
    editCameraPose: (...args) => flushSync(() => view.editCameraPose(...args)),
    insertKeyframeFromViewport: (cam, isCamView) => view.insertKeyframeFromViewport(cam, isCamView),
    duplicateSelected: () => view.duplicateSelectedKey(),
    deleteSelected: () => view.deleteActiveSelection(),
    clickMarker: (idx, createKey) => view.handleMarkerInteraction(idx, createKey),
    clickEntity: (ent, moveThere) => view.clickEntity(ent, moveThere),
    finish: (before, cancel, label) => finishGesture(before, cancel, '已取消變形操作', label),
    onContextRestored() {
      if (viewport.getViewState().shadingMode !== 'rendered') return;
      invalidatePreview();
      view.requestPreviewRefresh();
    },
    onViewStateChange(vs) {
      viewportState.applyViewState(vs);
      if (vs.shadingMode !== 'rendered' || !replayData.backendOnline || !replayData.summary || exportState.isRunning) return;
      const sample = sampleTrack(cameraDocument.track, playback.playhead);
      requestPreview(sample, replayData.summary, replayData.backendOnline,
        renderedPreviewOptions(vs, { interactive: vs.interacting || playback.playing, priority: vs.interacting ? 'viewport' : 'camera' }));
    },
  }, view.refs.viewportRenderedBg, { root });

  /** Options for a Rendered-shading preview: viewport backdrop job plus the camera panel job. */
  function renderedPreviewOptions(vs, { interactive, priority }) {
    const cam = vs.activeCamera;
    return {
      interactive,
      priority,
      camera: { aspect: 16 / 9 },
      viewport: {
        aspect: vs.viewportSize[0] / Math.max(1, vs.viewportSize[1]),
        overrideCameraPose: { position: cam.position, forward: cam.forward, roll_deg: toYawPitchRoll(cam.rotation)[2], fov_deg: cam.fovDeg },
        proxyDepth: vs.spanBlocks / 2,
        shared: vs.viewMode === 'camera' && !vs.ortho,
        onFrameBlob: frame => viewport.setRenderedBackdrop(frame),
      },
    };
  }

  const editors2d = createTimelineAndCurveEditors({
    timelineCanvas: view.refs.timelineCanvas,
    curveCanvas: view.refs.curveCanvas,
    root,
    callbacks: {
      beginEdit: () => (view.stopPlayback(), clone(cameraDocument.track)),
      restoreWorkingTrack: snapshot => (cameraDocument.track = clone(snapshot)),
      snapTime: ms => view.snapTime(ms),
      snapDelta: deltaMs => view.snapDelta(deltaMs),
      scrubPlayhead(ms) {
        playback.seek(view.snapTime(ms));
        view.stopPlayback();
        scheduleEntityFetch();
      },
      seekReplayTime: repMs => view.seekOutputForReplayTime(repMs),
      selectKey: (idx, additive, jumpPlayhead = true, preserveMulti = false) => flushSync(() => {
        view.selectionKind = 'keyframe';
        cameraDocument.selectKey(idx, additive, preserveMulti);
        if (jumpPlayhead) playback.playhead = cameraDocument.track.keyframes[cameraDocument.selected].output_ms;
        view.stopPlayback();
      }),
      selectMaskBox: (id, openTab = false) => flushSync(() => {
        view.selectMaskBox(id, openTab);
        view.stopPlayback();
      }),
      beginMaskEdit: () => (view.stopPlayback(), maskDocument.snapshot()),
      mutateMaskBoxLive: (id, patch) => flushSync(() => {
        maskDocument.mutateBoxLive(id, patch);
      }),
      restoreMaskSchedule: snapshot => flushSync(() => {
        maskDocument.restore(snapshot);
      }),
      finishMaskEdit: (before, cancel, label) => finishMaskGesture(before, cancel, '已取消遮罩區間編輯', label),
      setBoxSelection(indices, additive) {
        cameraDocument.selectedSet = new Set(additive ? [...cameraDocument.selectedSet, ...indices] : indices);
        if (indices.length) cameraDocument.selected = indices.at(-1);
      },
      selectAllKeys(all) {
        cameraDocument.selectedSet = all ? new Set(cameraDocument.track.keyframes.map((_, i) => i)) : new Set([cameraDocument.selected]);
        status(all ? `已全選 ${cameraDocument.track.keyframes.length} 個關鍵影格` : '已取消多選');
      },
      setActiveChannel: ch => flushSync(() => curveView.activate(ch)),
      clickMarker: (idx, shiftKey) => view.handleMarkerInteraction(idx, shiftKey),
      onTrackMutatedLive(nextPlayhead = null) {
        cameraDocument.markTrackMutated();
        if (nextPlayhead != null) playback.playhead = nextPlayhead;
      },
      insertKeyAtPlayhead: () => view.insertKeyAtPlayhead(),
      duplicateSelected: () => view.duplicateSelectedKey(),
      deleteSelected: () => view.deleteActiveSelection(),
      cycleTangentMode() {
        const order = ['smooth', 'aligned', 'free', 'linear'];
        const cur = getKeyTangentMode(cameraDocument.track.keyframes[cameraDocument.selected]);
        view.applyTangentMode(order[(order.indexOf(cur) + 1) % order.length]);
      },
      finishEdit: (before, cancel, label) => finishGesture(before, cancel, '已取消編輯', label),
    },
  });

  viewportState.attachStorage(editorStorage(root, storageKey, 'mcReplay.viewSettings'));
  exportState.attachStorage(editorStorage(root, storageKey, 'mcReplay.exportSettings'));
  setPreviewViewSettings(viewportState.frameSettings);

  const terrain = createTerrainController({ view, backend, viewport, signal, status });
  const recordings = createRecordingActions({ view, backend, signal, status, applyReplaySummary, setTrack });
  view.attachRuntime({ backend, signal, viewport, editors2d, reloadTerrain: terrain.reload, scheduleEntityFetch, setTrack, status }, recordings);
  bindEditorShortcuts({ root, view, viewport, editors2d, recordings, signal });

  // Drive imperative renderers reactively via Svelte 5 effects
  let lastViewportReset = -1;
  let lastCurveReset = -1;
  let maskPushTimer = null;
  let maskPushAbort = null;
  let maskPushedOnce = false;
  let lastPushedMaskKey = '';

  const cleanupEffects = $effect.root(() => {
    $effect.pre(() => {
      const dur = cameraDocument.duration;
      if (untrack(() => playback.playhead) > dur) playback.seek(dur);
    });

    $effect(() => {
      const track = cameraDocument.track;
      cameraDocument.revision;
      const maskSchedule = maskDocument.schedule;
      maskDocument.revision;
      const selectedMaskId = maskDocument.selectedId;
      const selectionKind = view.selectionKind;
      const selected = cameraDocument.selected;
      const selectedSet = cameraDocument.selectedSet;
      const playhead = playback.playhead;
      const summary = replayData.summary;
      const markers = replayData.markers;
      replayData.backendOnline;
      replayData.liveEntities;
      const showTerrain = viewportState.showTerrain;
      const showEntities = viewportState.showEntities;
      const showGizmo = viewportState.showGizmo;
      const showMasks = viewportState.showMasks;
      const distance = viewportState.distance;
      const resetEpoch = view.viewportResetEpoch;

      untrack(() => {
        const resetView = resetEpoch !== lastViewportReset;
        lastViewportReset = resetEpoch;
        const sample = sampleTrack(track, playhead);
        terrain.request(sample, distance);
        viewport.update({
          track, selected, selectedSet, playhead,
          replayMs: sample?.replay_ms ?? 0,
          maskSchedule, selectedMaskId, selectionKind, showMasks,
          terrain: summary?.terrain ?? null,
          entities: replayData.interpolateEntitiesAt(sample?.replay_ms ?? 0),
          trajectories: summary?.trajectories ?? [],
          markers, showTerrain, showEntities, showGizmo,
        }, resetView);
      });
    });

    $effect(() => {
      const track = cameraDocument.track;
      cameraDocument.revision;
      const maskSchedule = maskDocument.schedule;
      maskDocument.revision;
      const selectedMaskId = maskDocument.selectedId;
      const selected = cameraDocument.selected;
      const selectedSet = cameraDocument.selectedSet;
      const playhead = playback.playhead;
      const replayDurationMs = view.replayDuration;
      const replaySummary = replayData.summary;
      const markers = replayData.markers;
      const activeChannel = curveView.activeChannel;
      const visibleChannels = curveView.visibleChannels;
      visibleChannels.size;
      const normalize = curveView.normalize;
      const resetEpoch = view.curveResetEpoch;

      untrack(() => {
        const resetZoom = resetEpoch !== lastCurveReset;
        lastCurveReset = resetEpoch;
        editors2d.update({
          track, selected, selectedSet, playhead, replayDurationMs,
          replaySummary, markers, activeChannel, visibleChannels, normalize,
          maskSchedule, selectedMaskId,
        }, resetZoom);
      });
    });

    // Live debounced (~150ms) mask push to preview bridge
    $effect(() => {
      const maskSchedule = maskDocument.schedule;
      maskDocument.revision;
      const online = replayData.backendOnline && preview.online;
      const summary = replayData.summary;
      const exporting = exportState.isRunning;

      untrack(() => {
        if (maskPushTimer) {
          clearTimeout(maskPushTimer);
          maskPushTimer = null;
        }
        if (!backend.setMask || !online || !summary || exporting) return;
        const payload = toBridgeMaskPayload(maskSchedule);
        const key = `${summary.path}|${JSON.stringify(payload)}`;
        const isEmptyOff = !hasActiveMask(maskSchedule) && payload.mode === 'off' && payload.boxes.length === 0 && !payload.blocks;
        if (isEmptyOff && !maskPushedOnce) return;
        if (key === lastPushedMaskKey) return;

        maskPushTimer = setTimeout(async () => {
          maskPushTimer = null;
          maskPushAbort?.abort();
          const controller = new AbortController();
          maskPushAbort = controller;
          const onAbort = () => controller.abort();
          signal.addEventListener('abort', onAbort, { once: true });
          try {
            const res = await backend.setMask(payload, controller.signal);
            if (signal.aborted || controller.signal.aborted) return;
            maskPushedOnce = true;
            lastPushedMaskKey = key;
            maskDocument.setBridgeFeedback(inspectBridgeMaskResponse(payload, res));
            invalidatePreview();
            view.requestPreviewRefresh();
          } catch (err) {
            if (signal.aborted || controller.signal.aborted) return;
            const info = classifyMaskError(err);
            maskDocument.setBridgeFeedback({
              error: info.message,
              unsupported: info.unsupported,
            });
            if (info.unsupported) {
              status(info.message);
            }
          } finally {
            signal.removeEventListener('abort', onAbort);
            if (maskPushAbort === controller) maskPushAbort = null;
          }
        }, 150);
      });
    });

    $effect(() => {
      const track = cameraDocument.track;
      cameraDocument.revision;
      const playhead = playback.playhead;
      const playing = playback.playing;
      const summary = replayData.summary;
      const online = replayData.backendOnline;
      const rendered = viewportState.isRendered;
      const fog = viewportState.fog;
      const shaders = viewportState.shaders;
      const shaderPack = viewportState.requestedShaderPack;
      const previewStarting = preview.starting;
      const exporting = exportState.isRunning;
      view.previewRefreshEpoch;

      untrack(() => {
        setPreviewViewSettings({ renderDistance: viewportState.distance, fog, shaders, shaderPack });
        if (exporting) return;
        if (!online || !summary || previewStarting) return;
        const sample = sampleTrack(track, playhead);
        const vs = viewport.getViewState();
        const useViewport = rendered || vs.shadingMode === 'rendered';
        const interactive = playing || vs.interacting;
        if (useViewport) {
          // Rendered shading: the viewport backdrop and the camera panel share the one client.
          requestPreview(sample, summary, online,
            renderedPreviewOptions(vs, { interactive, priority: vs.interacting ? 'viewport' : 'camera' }));
        } else {
          requestPreview(sample, summary, online, { interactive, target: 'camera', aspect: 16 / 9, proxyDepth: vs.spanBlocks / 2 });
        }
      });
    });
  });

  async function start() {
    viewportState.persist();
    preview.startPolling(backend, signal, {
      onShaderStatus: (online, shaders) => viewportState.applyShaderStatus(online, shaders),
      onInvalidate: () => {
        invalidatePreview();
        view.requestPreviewRefresh();
      },
    });
    try {
      const demo = backend.demoTrack ? await backend.demoTrack(signal) : defaultDemoTrack();
      signal.throwIfAborted();
      setTrack(demo, 'demo');
    } catch {}
    let endOperation = null;
    try {
      if (recordingPath?.trim()) {
        endOperation = view.beginOperation(`正在開啟 ${recordingPath.trim()}…`);
        const { summary } = await backend.openReplay(recordingPath.trim(), signal);
        signal.throwIfAborted();
        replayData.setBackendOnline(true);
        applyReplaySummary(summary, true);
      } else {
        const data = await backend.status(signal);
        signal.throwIfAborted();
        replayData.setBackendOnline(Boolean(data.ok));
        if (data.summary) applyReplaySummary(data.summary, true);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (recordingPath?.trim()) status(`開啟失敗：${error.message}`);
      else replayData.setBackendOnline(false);
    } finally {
      endOperation?.();
    }
  }

  function dispose() {
    lifecycle.abort();
    if (maskPushTimer) clearTimeout(maskPushTimer);
    maskPushAbort?.abort();
    cleanupEffects();
    exportState.dispose();
    view.statusLine.dispose();
    preview.dispose();
    replayData.dispose();
    terrain.dispose();
    playback.stop();
    resetPreview();
    viewport.dispose();
    editors2d.dispose();
    recordings.dispose();
    view.pathDialogOpen = false;
    view.archiveDialogOpen = false;
    view.detachRuntime();
  }

  return { start, dispose };
}
