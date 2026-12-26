import bundledDemoTrack from './assets/camera_free_12s.json' with { type: 'json' };
import type {
  ArchiveEdits, BlocksCatalogResponse, BridgeMaskRequest, BridgeMaskStatus, CameraTrack, EntitySample,
  ExportRequest, ExportStateName, ExportStatus, FrameRequest, ImportedTrack,
  OccupancyBox, PreviewStatus, ReplayEntity, ReplayMarker, ReplaySummary,
  TerrainMeshRequest, TrackExportFormat,
} from './types.js';

export function defaultDemoTrack(): CameraTrack {
  return structuredClone(bundledDemoTrack as CameraTrack);
}

type Ok<T> = { ok: true } & T;

export interface EditorBackend {
  status(signal?: AbortSignal): Promise<Ok<{ has_replay: boolean; summary: ReplaySummary | null }>>;
  previewStatus(signal?: AbortSignal): Promise<PreviewStatus>;
  openReplay(path: string, signal?: AbortSignal): Promise<Ok<{ summary: ReplaySummary }>>;
  uploadReplay(name: string, data: Blob | ArrayBuffer, signal?: AbortSignal): Promise<Ok<{ summary: ReplaySummary }>>;
  entities(timeMs: number, signal?: AbortSignal): Promise<Ok<{ time_ms: number; entities: ReplayEntity[] }>>;
  entityPath(id: number, startMs: number, endMs: number, signal?: AbortSignal): Promise<Ok<{ id: number; samples: EntitySample[] }>>;
  occupancy(box: OccupancyBox, signal?: AbortSignal): Promise<ArrayBuffer>;
  terrainMesh(request: TerrainMeshRequest, signal?: AbortSignal): Promise<Response>;
  frame(request: FrameRequest, signal?: AbortSignal): Promise<Response>;
  importTrack(text: string, signal?: AbortSignal): Promise<Ok<{ bundle: ImportedTrack }>>;
  exportTrack(format: TrackExportFormat, track: CameraTrack, markers: ReplayMarker[], signal?: AbortSignal): Promise<Ok<{ file_name: string; content: string }>>;
  saveReplay(outputPath: string | null, edits: ArchiveEdits, signal?: AbortSignal): Promise<Ok<{
    summary: ReplaySummary;
    saved_path: string;
    flashback_editor_state: string | null;
    bridge_reopened?: boolean;
  }>>;
  downloadReplay(edits: ArchiveEdits, signal?: AbortSignal): Promise<Response>;
  getMask?(signal?: AbortSignal): Promise<BridgeMaskStatus>;
  setMask?(payload: BridgeMaskRequest, signal?: AbortSignal): Promise<BridgeMaskStatus>;
  getBlocks?(signal?: AbortSignal): Promise<BlocksCatalogResponse>;
  blockIconUrl?(id: string, version?: string | null): string;
  reopenPreview?(signal?: AbortSignal): Promise<Ok<Record<string, unknown>>>;
  startExport?(request: ExportRequest, signal?: AbortSignal): Promise<Ok<{ state?: ExportStateName }>>;
  exportStatus?(signal?: AbortSignal): Promise<ExportStatus>;
  cancelExport?(signal?: AbortSignal): Promise<Ok<{ state?: ExportStateName }>>;
  /** Optional host-provided native save file picker (e.g. Tauri dialog). */
  pickSavePath?(suggestedPath: string): Promise<string | null>;
  /** Optional host-provided native directory picker (e.g. Tauri dialog). */
  pickDirectory?(suggested: string): Promise<string | null>;
  /** Reveal an existing file or folder in the OS file manager. */
  revealPath?(path: string): Promise<void>;
  /** Optional host hook: install Iris shader support into the active recording's preview client and restart it. */
  installShaderSupport?(): Promise<void>;
  /** Optional host hook: import shader packs into the active recording's preview client and return imported names (or a count). */
  importShaderPacks?(): Promise<string[] | number>;
  demoTrack?(signal?: AbortSignal): Promise<CameraTrack>;
}

export interface HttpApiError extends Error {
  status?: number;
  starting?: boolean;
  progress?: string | null;
  offline?: boolean;
  unsupported?: boolean;
  busy?: boolean;
  quick_mode_pending?: boolean;
}

export function createHttpBackend(baseUrl: string): EditorBackend {
  const origin = baseUrl.replace(/\/+$/, '');

  async function request(path: string, init: RequestInit): Promise<Response> {
    const response = await fetch(origin + path, init);
    if (response.ok) return response;
    const error = await response.json().catch(() => null);
    init.signal?.throwIfAborted();
    const err = new Error(error?.error || `HTTP ${response.status}`) as HttpApiError;
    err.status = response.status;
    if (error?.starting) {
      err.starting = true;
      err.progress = error.progress ?? null;
    }
    if (error?.offline) err.offline = true;
    if (error?.unsupported) err.unsupported = true;
    if (error?.busy) err.busy = true;
    if (error?.quick_mode_pending) err.quick_mode_pending = true;
    throw err;
  }

  async function json<T>(path: string, init: RequestInit): Promise<T> {
    const result = await (await request(path, init)).json();
    if (result?.ok === false) throw new Error(result.error || 'Editor API request failed');
    return result;
  }

  function postJson(body: unknown, signal?: AbortSignal): RequestInit {
    return {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    };
  }

  return {
    status: signal => json('/api/status', { signal }),
    previewStatus: signal => json('/api/preview/status', { signal }),
    openReplay: (path, signal) => json('/api/replay/open', postJson({ path, radius: 6 }, signal)),
    uploadReplay: (name, data, signal) => json(`/api/replay/upload?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: data,
      signal,
    }),
    entities: (timeMs, signal) => json(`/api/replay/entities?time_ms=${timeMs}`, { signal }),
    entityPath: (id, startMs, endMs, signal) => json(
      `/api/replay/entity-path?id=${id}&start_ms=${startMs}&end_ms=${endMs}`, { signal },
    ),
    async occupancy({ timeMs, min, max }, signal) {
      const query = `time_ms=${timeMs}&min_x=${min[0]}&min_y=${min[1]}&min_z=${min[2]}`
        + `&max_x=${max[0]}&max_y=${max[1]}&max_z=${max[2]}`;
      const response = await request(`/api/replay/occupancy?${query}`, { signal });
      return response.arrayBuffer();
    },
    terrainMesh: (body, signal) => request('/api/replay/terrain.mesh', postJson(body, signal)),
    frame: (body, signal) => request('/api/replay/frame', postJson(body, signal)),
    importTrack: (text, signal) => json('/api/convert/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: text,
      signal,
    }),
    exportTrack: (format, track, markers, signal) =>
      json('/api/convert/export', postJson({ format, track, markers }, signal)),
    saveReplay: (outputPath, edits, signal) =>
      json('/api/replay/save', postJson({ output_path: outputPath, edits }, signal)),
    downloadReplay: (edits, signal) => request('/api/replay/download', postJson(edits, signal)),
    getMask: signal => json('/api/preview/mask', { signal }),
    setMask: (payload, signal) => json('/api/preview/mask', postJson(payload, signal)),
    getBlocks: signal => json('/api/blocks', { signal }),
    blockIconUrl: (id, version) => {
      const base = `${origin}/api/blocks/icon?id=${encodeURIComponent(id)}`;
      return version ? `${base}&v=${encodeURIComponent(version)}` : base;
    },
    reopenPreview: signal => json('/api/preview/reopen', postJson({}, signal)),
    startExport: (payload, signal) => json('/api/preview/export', postJson(payload, signal)),
    exportStatus: signal => json('/api/preview/export', { signal }),
    cancelExport: signal => json('/api/preview/export/cancel', postJson({}, signal)),
    revealPath: async path => {
      await json('/api/reveal', postJson({ path }));
    },
    async demoTrack(signal) {
      const response = await fetch(origin + '/demo/camera_free_12s.json', { signal });
      if (response.ok) return response.json();
      if (response.status === 404) return defaultDemoTrack();
      const error = await response.json().catch(() => null);
      signal?.throwIfAborted();
      throw new Error(error?.error || `HTTP ${response.status}`);
    },
  };
}
