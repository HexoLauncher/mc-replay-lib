import type { EditorBackend } from '../backend.js';
import { clamp, clone } from '../core/model.js';
import type {
  ReplayEntity,
  ReplayEvent,
  ReplayMarker,
  ReplaySummary,
  ReplayTrajectory,
} from '../types.js';

export interface FollowTargetOption {
  key: string;
  name: string;
  trajectories: ReplayTrajectory[];
}

export interface InterpolatedEntity {
  id: number;
  uuid: string;
  name?: string;
  is_player: boolean;
  position: [number, number, number];
  yaw: number;
  pitch: number;
  dimension?: string;
}

export class ReplayData {
  backendOnline = $state(false);
  #backendStatusKnown = $state(false);
  summary = $state.raw<ReplaySummary | null>(null);
  markers = $state.raw<ReplayMarker[]>([]);
  liveEntities = $state.raw<ReplayEntity[]>([]);
  blockCatalog = $state.raw<string[]>([]);
  blockCatalogProtocol = $state<number | null>(null);

  #entityFetchTimer: ReturnType<typeof setTimeout> | null = null;
  #entityAbort: AbortController | null = null;
  #inflightReplayMs: number | null = null;
  #pendingReplayMs: number | null = null;
  #lastFetchedReplayMs = -1;
  #blockCatalogKey = '';
  #work = new AbortController();

  /** Red chip only when the local service is known to be unreachable; nothing while online or unknown. */
  readonly backendOffline = $derived(this.#backendStatusKnown && !this.backendOnline);
  /** 'unknown' until the first status probe settles; used as a machine-readable readiness hook. */
  readonly backendState = $derived(
    !this.#backendStatusKnown ? 'unknown' : this.backendOnline ? 'online' : 'offline',
  );
  readonly backendBadge = $derived({
    online: this.backendOnline,
    text: this.backendOffline ? '本機服務未連線' : '',
  });

  readonly initialMarkerCount = $derived(this.summary?.markers?.length ?? 0);
  readonly events = $derived<ReplayEvent[]>(this.summary?.events?.slice(0, 200) ?? []);
  readonly contextCount = $derived(this.markers.length + (this.summary?.events?.length ?? 0));

  readonly playerTargets = $derived.by<FollowTargetOption[]>(() => {
    const byKey = new Map<string, FollowTargetOption>();
    for (const traj of this.summary?.trajectories ?? []) {
      if (!traj.is_player) continue;
      const id = traj.uuid || `#${traj.entity_id}`;
      const entry = byKey.get(id) ?? { key: id, name: traj.name || `玩家 #${traj.entity_id}`, trajectories: [] };
      entry.trajectories.push(traj);
      byKey.set(id, entry);
    }
    return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  });

  get workSignal() {
    return this.#work.signal;
  }

  setBackendOnline(online: boolean) {
    this.backendOnline = online;
    this.#backendStatusKnown = true;
  }

  applySummary(summary: ReplaySummary) {
    this.#work.abort();
    this.#work = new AbortController();
    this.clearEntityFetchTimer();
    const prevKey = this.#blockCatalogKey;
    const nextKey = `${summary.path}|${summary.protocol ?? ''}`;
    if (prevKey && prevKey !== nextKey) {
      this.blockCatalog = [];
      this.blockCatalogProtocol = null;
      this.#blockCatalogKey = '';
    }
    this.summary = summary;
    this.markers = clone(summary.markers ?? []);
    this.liveEntities = [];
    this.#lastFetchedReplayMs = -1;
  }

  async loadBlockCatalog(
    backend: Pick<EditorBackend, 'getBlocks'>,
    lifecycleSignal: AbortSignal,
  ) {
    if (!backend.getBlocks || !this.summary || lifecycleSignal.aborted) return;
    const requestedSummary = this.summary;
    const key = `${requestedSummary.path}|${requestedSummary.protocol ?? ''}`;
    if (this.#blockCatalogKey === key && this.blockCatalog.length > 0) return;
    const combinedSignal = AbortSignal.any([this.#work.signal, lifecycleSignal]);
    try {
      const res = await backend.getBlocks(combinedSignal);
      if (combinedSignal.aborted || requestedSummary !== this.summary) return;
      const list = Array.isArray(res?.blocks)
        ? res.blocks.filter((b): b is string => typeof b === 'string')
        : [];
      this.blockCatalog = list;
      this.blockCatalogProtocol = typeof res?.protocol === 'number' ? res.protocol : null;
      this.#blockCatalogKey = key;
    } catch {
      // On failure, free-text entry still works.
    }
  }

  setMarkers(next: ReplayMarker[]) {
    this.markers = clone(next);
  }

  addMarker(marker: ReplayMarker) {
    const next = [...this.markers, marker].sort((a, b) => a.time_ms - b.time_ms);
    this.markers = next;
  }

  removeMarker(index: number) {
    if (index < 0 || index >= this.markers.length) return false;
    const next = [...this.markers];
    next.splice(index, 1);
    this.markers = next;
    return true;
  }

  durationMs(keyframes: readonly { replay_ms?: number }[]) {
    if (this.summary && this.summary.duration_ms > 0) return this.summary.duration_ms;
    return Math.max(
      1000,
      ...keyframes.map(k => k.replay_ms || 0),
      ...this.markers.map(m => m.time_ms || 0),
    );
  }

  interpolateEntitiesAt(replayMs: number): InterpolatedEntity[] {
    const result = new Map<number, InterpolatedEntity>();
    if (this.summary?.trajectories?.length) {
      for (const traj of this.summary.trajectories) {
        const pts = traj.samples;
        if (!pts?.length) continue;
        const lastPt = pts[pts.length - 1];
        if (replayMs < pts[0][0] - 250 || replayMs > lastPt[0] + 1000) continue;
        let pos: [number, number, number] = [pts[0][1], pts[0][2], pts[0][3]];
        let yaw = pts[0][4];
        let pitch = pts[0][5];
        if (replayMs >= lastPt[0]) {
          pos = [lastPt[1], lastPt[2], lastPt[3]];
          yaw = lastPt[4];
          pitch = lastPt[5];
        } else {
          for (let i = 1; i < pts.length; i++) {
            if (replayMs <= pts[i][0]) {
              const a = pts[i - 1], b = pts[i];
              const t = (replayMs - a[0]) / Math.max(1, b[0] - a[0]);
              pos = [a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t];
              const dy = ((b[4] - a[4] + 180) % 360 + 360) % 360 - 180;
              yaw = a[4] + dy * t;
              pitch = a[5] + (b[5] - a[5]) * t;
              break;
            }
          }
        }
        result.set(traj.entity_id, {
          id: traj.entity_id,
          uuid: traj.uuid,
          name: traj.name,
          is_player: traj.is_player,
          position: pos,
          yaw,
          pitch,
          dimension: traj.dimension,
        });
      }
    }
    for (const ent of this.liveEntities) {
      if (Math.abs(this.#lastFetchedReplayMs - replayMs) <= 150) {
        result.set(ent.id, ent);
      }
    }
    return [...result.values()];
  }

  scheduleEntityFetch(
    backend: Pick<EditorBackend, 'entities'>,
    sampleReplayMs: number,
    maxReplayMs: number,
    playing: boolean,
    lifecycleSignal: AbortSignal,
    onEntities?: () => void,
  ) {
    if (!this.backendOnline || !this.summary || lifecycleSignal.aborted) return;
    const replayMs = Math.round(clamp(sampleReplayMs, 0, maxReplayMs));
    if (
      this.#entityFetchTimer === null
      && this.#inflightReplayMs === null
      && Math.abs(replayMs - this.#lastFetchedReplayMs) < 25
    ) {
      return;
    }
    if (
      this.#inflightReplayMs !== null
      && this.#entityFetchTimer === null
      && Math.abs(replayMs - this.#inflightReplayMs) < 25
    ) {
      return;
    }
    if (this.#inflightReplayMs !== null && Math.abs(replayMs - this.#inflightReplayMs) >= 25) {
      this.#entityAbort?.abort();
      this.#entityAbort = null;
      this.#inflightReplayMs = null;
    }
    if (Math.abs(replayMs - this.#lastFetchedReplayMs) < 25) {
      this.clearEntityFetchTimer();
      return;
    }

    this.#pendingReplayMs = replayMs;
    if (playing && this.#entityFetchTimer !== null) {
      return;
    }
    if (this.#entityFetchTimer !== null) {
      clearTimeout(this.#entityFetchTimer);
      this.#entityFetchTimer = null;
    }

    const requestedSummary = this.summary;
    const requestSignal = this.#work.signal;
    this.#entityFetchTimer = setTimeout(async () => {
      const targetMs = this.#pendingReplayMs;
      this.#entityFetchTimer = null;
      this.#pendingReplayMs = null;
      if (targetMs === null || Math.abs(targetMs - this.#lastFetchedReplayMs) < 25) return;
      if (requestSignal.aborted || lifecycleSignal.aborted || requestedSummary !== this.summary) return;
      this.#entityAbort?.abort();
      const controller = new AbortController();
      this.#entityAbort = controller;
      this.#inflightReplayMs = targetMs;
      const combinedSignal = AbortSignal.any([requestSignal, lifecycleSignal, controller.signal]);
      try {
        const json = await backend.entities(targetMs, combinedSignal);
        if (
          json.ok
          && !combinedSignal.aborted
          && requestedSummary === this.summary
          && this.#entityAbort === controller
        ) {
          this.liveEntities = json.entities ?? [];
          this.#lastFetchedReplayMs = targetMs;
          onEntities?.();
        }
      } catch {
        // Ignore transient or aborted entity fetches.
      } finally {
        if (this.#entityAbort === controller) {
          this.#entityAbort = null;
          this.#inflightReplayMs = null;
        }
      }
    }, playing ? 160 : 40);
  }

  clearEntityFetchTimer() {
    if (this.#entityFetchTimer !== null) clearTimeout(this.#entityFetchTimer);
    this.#entityFetchTimer = null;
    this.#pendingReplayMs = null;
    this.#entityAbort?.abort();
    this.#entityAbort = null;
    this.#inflightReplayMs = null;
  }

  dispose() {
    this.#work.abort();
    this.clearEntityFetchTimer();
  }
}
