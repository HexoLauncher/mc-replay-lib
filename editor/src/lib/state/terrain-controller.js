import { TerrainStore, createTerrainLoader } from '../core/terrain-live.js';
import { sampleTrack } from '../core/model.js';

/**
 * Coordinates live terrain chunk streaming for one editor instance.
 *
 * @param {{
 *   view: import('./editor-view.svelte.js').EditorView,
 *   backend: import('../backend.js').EditorBackend,
 *   viewport: { applyTerrainChanges: (store: TerrainStore, changes: any) => void },
 *   signal: AbortSignal,
 *   status: (message: string) => void,
 * }} context
 */
export function createTerrainController({ view, backend, viewport, signal, status }) {
  const { cameraDocument, playback, replayData, viewport: viewportState } = view;
  const store = new TerrainStore();
  let work = new AbortController();
  let errorShown = false;
  /** True once a mesh arrived since the last reset; later scrub updates stay silent. */
  let loadedOnce = false;
  let endOperation = null;

  function finishOperation() {
    endOperation?.();
    endOperation = null;
  }

  const loader = createTerrainLoader({
    loadMesh: (body, reqSignal) => backend.terrainMesh(body, AbortSignal.any([work.signal, reqSignal])),
    known: () => store.knownList(),
    debounceMs: 90,
    abortInflight: true,
    onMesh(parsed, info) {
      if (signal.aborted) return;
      const changes = store.apply(parsed);
      viewport.applyTerrainChanges(store, changes);
      if (changes.missing.length) {
        reset();
        request(sampleTrack(cameraDocument.track, playback.playhead));
        return;
      }
      errorShown = false;
      loadedOnce = true;
      finishOperation();
      viewportState.setTerrainLoaded(info, parsed);
    },
    onError(error) {
      if (signal.aborted || error.name === 'AbortError') return;
      finishOperation();
      viewportState.setTerrainError(error.message);
      if (!errorShown) status(`地形載入失敗：${error.message}`);
      errorShown = true;
    },
  });

  function reset() {
    loadedOnce = false;
    finishOperation();
    viewport.applyTerrainChanges(store, { removed: store.clear(), dirty: [] });
    loader.invalidate();
    work.abort();
    work = new AbortController();
    viewportState.resetTerrainInfo();
  }

  function request(sample, distance = viewportState.distance) {
    if (!replayData.backendOnline || !replayData.summary || !sample) return;
    if (!loadedOnce && !endOperation) endOperation = view.beginOperation('正在載入地形…');
    const pos = sample.pose?.position;
    const center = pos ? [Math.floor(pos[0] / 16), Math.floor(pos[2] / 16)] : null;
    loader.request(sample.replay_ms ?? 0, center, distance);
  }

  function reload() {
    if (!replayData.backendOnline || !replayData.summary) {
      status('請先透過 Rust 後端開啟錄影檔');
      return;
    }
    reset();
    request(sampleTrack(cameraDocument.track, playback.playhead));
  }

  function dispose() {
    finishOperation();
    work.abort();
    loader.invalidate();
  }

  return { reset, request, reload, dispose };
}
