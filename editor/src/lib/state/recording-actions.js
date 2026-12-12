import { defaultDemoTrack } from '../backend.js';
import {
  cleanTrackForExport, exportReplayModTimelinesLocal, importAnyTrackJsonLocal, trackToMarkersLocal,
} from '../core/model.js';

/** @typedef {import('../types.js').CameraTrack} CameraTrack */
/** @typedef {import('../types.js').ReplaySummary} ReplaySummary */

/**
 * @param {{
 *   view: import('./editor-view.svelte.js').EditorView,
 *   backend: import('../backend.js').EditorBackend,
 *   signal: AbortSignal,
 *   status: (message: string) => void,
 *   applyReplaySummary: (summary: ReplaySummary, autoUseTrack?: boolean) => void,
 *   setTrack: (track: CameraTrack, source: string) => void,
 * }} context
 */
export function createRecordingActions(context) {
  const { view, backend, signal, status, applyReplaySummary, setTrack } = context;

  const openReplay = () => {
    if (!view.replayData.backendOnline) {
      status('請先執行 cargo run --bin mc-replay-editor 啟動本地解析後端');
      return;
    }
    view.refs.replayFile?.click();
  };

  const handleReplayFile = async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    const done = view.beginOperation(`正在上傳並解析 ${file.name}…`);
    try {
      const buf = await file.arrayBuffer();
      signal.throwIfAborted();
      const json = await backend.uploadReplay(file.name, buf, signal);
      signal.throwIfAborted();
      applyReplaySummary(json.summary, true);
      status(`已載入 ${json.summary.format === 'flashback' ? 'Flashback' : 'ReplayMod'} 錄影：${file.name}`);
    } catch (err) {
      status(`解析錄影失敗：${err.message}`);
    } finally {
      done();
    }
  };

  const openReplayPath = () => {
    if (!view.replayData.backendOnline) {
      status('請先執行 cargo run --bin mc-replay-editor 啟動本地解析後端');
      return;
    }
    view.pathDialogOpen = true;
  };

  const closePathDialog = () => {
    view.pathDialogOpen = false;
  };

  const submitPathForm = async event => {
    event.preventDefault();
    const path = view.localPath.trim();
    if (!path) return;
    view.pathDialogOpen = false;
    const done = view.beginOperation(`正在開啟 ${path}…`);
    try {
      const json = await backend.openReplay(path, signal);
      signal.throwIfAborted();
      applyReplaySummary(json.summary, true);
      status(`已開啟錄影：${json.summary.file_name}`);
    } catch (err) {
      status(`開啟失敗：${err.message}`);
    } finally {
      done();
    }
  };

  const openTrack = () => view.refs.trackFile?.click();

  const handleTrackFile = async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      signal.throwIfAborted();
      if (view.replayData.backendOnline) {
        const json = await backend.importTrack(text, signal);
        signal.throwIfAborted();
        if (json.bundle.markers?.length) {
          view.replayData.setMarkers(json.bundle.markers);
        }
        setTrack(json.bundle.track, `${file.name} · ${json.bundle.source_format}`);
      } else {
        const imported = importAnyTrackJsonLocal(JSON.parse(text));
        if (imported.markers?.length) {
          view.replayData.setMarkers(imported.markers);
        }
        setTrack(imported.track, file.name);
      }
    } catch (err) {
      status(`匯入失敗：${err.message}`);
    }
  };

  const loadDemo = async () => {
    try {
      const demo = backend.demoTrack ? await backend.demoTrack(signal) : defaultDemoTrack();
      signal.throwIfAborted();
      setTrack(demo, 'demo');
    } catch (err) {
      status(`載入示範失敗：${err.message}`);
    }
  };

  const downloads = new Map();
  function downloadBlob(bytesOrText, fileName, mime = 'application/json') {
    const url = URL.createObjectURL(new Blob([bytesOrText], { type: mime }));
    const link = view.refs.downloadLink;
    if (!link) return;
    link.href = url;
    link.download = fileName;
    link.click();
    downloads.set(url, setTimeout(() => {
      URL.revokeObjectURL(url);
      downloads.delete(url);
    }, 1200));
  }

  const saveTrack = async () => {
    const backendOnline = view.replayData.backendOnline;
    const track = view.cameraDocument.track;
    const markers = view.replayData.markers;
    const fmt = view.exportFormat;
    const savedState = view.cameraDocument.stateId;
    try {
      const clean = cleanTrackForExport(track);
      if (backendOnline) {
        const json = await backend.exportTrack(fmt, clean, markers, signal);
        signal.throwIfAborted();
        downloadBlob(json.content + '\n', json.file_name);
        view.cameraDocument.markSaved(savedState);
        status(`已匯出 ${json.file_name}`);
        return;
      }
      if (fmt === 'free_camera') {
        downloadBlob(JSON.stringify(clean, null, 2) + '\n', 'replay-camera-track.json');
      } else if (fmt === 'replaymod_timelines') {
        downloadBlob(JSON.stringify(exportReplayModTimelinesLocal(clean), null, 2) + '\n', 'timelines.json');
      } else if (fmt === 'replaymod_markers') {
        const list = markers.length ? markers : trackToMarkersLocal(clean);
        const rmMarkers = list.map(m => ({
          realTimestamp: m.time_ms,
          value: { name: m.name, position: { x: m.position?.[0] ?? 0, y: m.position?.[1] ?? 80, z: m.position?.[2] ?? 0, yaw: m.yaw ?? 0, pitch: m.pitch ?? 0, roll: m.roll ?? 0 } },
        }));
        downloadBlob(JSON.stringify(rmMarkers, null, 2) + '\n', 'markers.json');
      } else {
        throw Error('此格式需連線本地 Rust 後端匯出');
      }
      view.cameraDocument.markSaved(savedState);
      status('已下載匯出檔案');
    } catch (err) {
      status(`無法匯出：${err.message}`);
    }
  };

  const openArchiveDialog = () => {
    if (!view.replayData.backendOnline || !view.replayData.summary) return;
    view.archiveDialogOpen = true;
  };

  const closeArchiveDialog = () => {
    view.archiveDialogOpen = false;
  };

  function buildArchiveEditsPayload() {
    const track = view.cameraDocument.track;
    const markers = view.replayData.markers;
    const edits = {};
    if (view.archive.writeTrack) edits.camera_track = cleanTrackForExport(track);
    if (view.archive.writeMarkers) edits.markers = markers;
    if (view.archive.writeMask) edits.mask = view.maskDocument.schedule;
    if (view.archive.trim) {
      const s = Math.max(0, Math.round(Number(view.archive.trimStart) * 1000));
      const e = Math.max(0, Math.round(Number(view.archive.trimEnd) * 1000));
      if (!Number.isFinite(s) || !Number.isFinite(e) || e > view.replayDuration) throw Error('裁切時間必須位於錄影長度範圍內');
      if (e <= s) throw Error('裁切終點時間必須大於起點時間');
      edits.trim_range_ms = [s, e];
    }
    const rename = view.archive.rename.trim();
    if (rename) edits.rename = rename;
    return edits;
  }

  const submitArchiveForm = async event => {
    event.preventDefault();
    let done = null;
    try {
      const edits = buildArchiveEditsPayload();
      const outputPath = view.archive.outputPath.trim() || null;
      const savedState = edits.camera_track ? view.cameraDocument.stateId : null;
      const savedMaskState = edits.mask ? view.maskDocument.stateId : null;
      view.archiveDialogOpen = false;
      done = view.beginOperation('正在寫入錄影檔…');
      const json = await backend.saveReplay(outputPath, edits, signal);
      signal.throwIfAborted();
      if (savedState !== null) view.cameraDocument.markSaved(savedState);
      if (savedMaskState !== null) view.maskDocument.markSaved(savedMaskState);
      applyReplaySummary(json.summary, false);
      status(json.flashback_editor_state
        ? `已寫入 Flashback 攝影機路徑：${json.flashback_editor_state}（Flashback 若正開著這個錄影，請先關閉錄影再重新開啟）`
        : `已成功寫入：${json.saved_path}`);
    } catch (err) {
      status(`寫回失敗：${err.message}`);
    } finally {
      done?.();
    }
  };

  const downloadArchive = async () => {
    let done = null;
    try {
      const edits = buildArchiveEditsPayload();
      const savedState = edits.camera_track ? view.cameraDocument.stateId : null;
      const savedMaskState = edits.mask ? view.maskDocument.stateId : null;
      view.archiveDialogOpen = false;
      done = view.beginOperation('正在打包錄影壓縮檔…');
      const res = await backend.downloadReplay(edits, signal);
      const disp = res.headers.get('Content-Disposition') || '';
      const match = disp.match(/filename="([^"]+)"/);
      const fileName = match ? match[1] : (view.replayData.summary?.format === 'flashback' ? 'edited.zip' : 'edited.mcpr');
      const blob = await res.blob();
      signal.throwIfAborted();
      downloadBlob(blob, fileName, 'application/octet-stream');
      if (savedState !== null) view.cameraDocument.markSaved(savedState);
      if (savedMaskState !== null) view.maskDocument.markSaved(savedMaskState);
      status(`已下載修改後的錄影檔：${fileName}`);
    } catch (err) {
      status(`下載錄影檔失敗：${err.message}`);
    } finally {
      done?.();
    }
  };

  function dispose() {
    for (const [url, timer] of downloads) {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
    }
    downloads.clear();
  }

  return {
    openReplay,
    handleReplayFile,
    openReplayPath,
    closePathDialog,
    submitPathForm,
    openTrack,
    handleTrackFile,
    loadDemo,
    saveTrack,
    openArchiveDialog,
    closeArchiveDialog,
    submitArchiveForm,
    downloadArchive,
    dispose,
  };
}
