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
      viewportState.setTerrainLoaded(info, parsed);
    },
    onError(error) {
      if (signal.aborted || error.name === 'AbortError') return;
      viewportState.setTerrainError(error.message);
      if (!errorShown) status(`地形載入失敗：${error.message}`);
      errorShown = true;
    },
  });

  function reset() {
    viewport.applyTerrainChanges(store, { removed: store.clear(), dirty: [] });
    loader.invalidate();
    work.abort();
    work = new AbortController();
    viewportState.resetTerrainInfo();
  }

  function request(sample, distance = viewportState.distance) {
    if (!replayData.backendOnline || !replayData.summary || !sample) return;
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
    status('正在重新載入地形…');
  }

  function dispose() {
    work.abort();
    loader.invalidate();
  }

  return { reset, request, reload, dispose };
}
