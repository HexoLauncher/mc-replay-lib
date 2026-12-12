import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReplayData } from '../src/lib/state/replay-data.svelte.js';
import type { ReplaySummary } from '../src/lib/types.js';

function makeSummary(overrides: Partial<ReplaySummary> = {}): ReplaySummary {
  return {
    format: 'flashback',
    path: 'C:/replays/sample.zip',
    file_name: 'sample.zip',
    is_uploaded_temp: false,
    duration_ms: 6000,
    mc_version: '1.21.4',
    protocol: 769,
    world_name: 'world',
    server_name: null,
    singleplayer: true,
    segments: [],
    markers: [{ time_ms: 1500, name: 'Start' }],
    players: [{ uuid: 'u-b', name: 'Bob', entity_ids: [2] }, { uuid: 'u-a', name: 'Alex', entity_ids: [1, 3] }],
    dimensions: ['minecraft:overworld'],
    events: Array.from({ length: 205 }, (_, i) => ({
      type: 'chat' as const,
      time_ms: i * 10,
      message: `msg ${i}`,
      system: false,
    })),
    trajectories: [
      { entity_id: 2, uuid: 'u-b', name: 'Bob', is_player: true, type_id: 1, samples: [[0, 0, 64, 0, 170, 0], [1000, 10, 64, 0, -170, 10]] },
      { entity_id: 1, uuid: 'u-a', name: 'Alex', is_player: true, type_id: 1, samples: [[0, 1, 64, 1, 0, 0]] },
      { entity_id: 3, uuid: 'u-a', name: 'Alex', is_player: true, type_id: 1, samples: [[1000, 2, 64, 2, 0, 0]] },
      { entity_id: 9, uuid: 'u-mob', name: 'Cow', is_player: false, type_id: 9, samples: [[0, 5, 64, 5, 0, 0]] },
    ],
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ReplayData', () => {
  it('tracks backend badge transitions and derives events, markers, and playerTargets', () => {
    const data = new ReplayData();
    expect(data.backendBadge).toEqual({ online: false, text: '' });
    expect(data.backendOffline).toBe(false);

    data.setBackendOnline(true);
    expect(data.backendBadge).toEqual({ online: true, text: '' });
    expect(data.backendOffline).toBe(false);
    data.setBackendOnline(false);
    expect(data.backendBadge).toEqual({ online: false, text: '本機服務未連線' });
    expect(data.backendOffline).toBe(true);

    const summary = makeSummary();
    data.applySummary(summary);
    expect(data.initialMarkerCount).toBe(1);
    expect(data.events).toHaveLength(200);
    expect(data.contextCount).toBe(206);
    expect(data.playerTargets.map(t => ({ key: t.key, name: t.name, count: t.trajectories.length }))).toEqual([
      { key: 'u-a', name: 'Alex', count: 2 },
      { key: 'u-b', name: 'Bob', count: 1 },
    ]);

    data.addMarker({ time_ms: 500, name: 'Early' });
    expect(data.markers.map(m => m.name)).toEqual(['Early', 'Start']);
    expect(data.contextCount).toBe(207);
    expect(data.initialMarkerCount).toBe(1);

    expect(data.removeMarker(0)).toBe(true);
    expect(data.markers.map(m => m.name)).toEqual(['Start']);
    expect(data.removeMarker(99)).toBe(false);
  });

  it('interpolates entity trajectories with shortest-angle yaw and throttles/aborts entity fetches', async () => {
    vi.useFakeTimers();
    const data = new ReplayData();
    data.setBackendOnline(true);
    data.applySummary(makeSummary());

    const interpolated = data.interpolateEntitiesAt(500);
    const bob = interpolated.find(e => e.id === 2);
    expect(bob?.position).toEqual([5, 64, 0]);
    expect(bob?.yaw).toBeCloseTo(180, 5);
    expect(bob?.pitch).toBeCloseTo(5, 5);

    const onEntities = vi.fn();
    const entities = vi.fn().mockResolvedValue({
      ok: true as const,
      time_ms: 500,
      entities: [{ id: 2, uuid: 'u-b', name: 'Bob', is_player: true, type_id: 1, position: [99, 70, 0] as [number, number, number], yaw: 0, pitch: 0, head_yaw: 0 }],
    });
    const lifecycle = new AbortController();

    data.scheduleEntityFetch({ entities }, 500, 6000, false, lifecycle.signal, onEntities);
    // Dedup while timer pending
    data.scheduleEntityFetch({ entities }, 520, 6000, false, lifecycle.signal, onEntities);
    await vi.advanceTimersByTimeAsync(45);

    expect(entities).toHaveBeenCalledTimes(1);
    expect(onEntities).toHaveBeenCalledTimes(1);
    expect(data.interpolateEntitiesAt(500).find(e => e.id === 2)?.position).toEqual([99, 70, 0]);

    // Dedup within 25ms of lastFetchedReplayMs
    data.scheduleEntityFetch({ entities }, 510, 6000, false, lifecycle.signal, onEntities);
    await vi.advanceTimersByTimeAsync(50);
    expect(entities).toHaveBeenCalledTimes(1);

    // Switching summary aborts previous work signal and clears liveEntities
    const oldSignal = data.workSignal;
    data.applySummary(makeSummary({ file_name: 'second.zip', trajectories: [] }));
    expect(oldSignal.aborted).toBe(true);
    expect(data.liveEntities).toEqual([]);

    data.dispose();
    expect(data.workSignal.aborted).toBe(true);
  });

  it('coalesces rapid scrubs to the newest time and aborts superseded in-flight entity fetches', async () => {
    vi.useFakeTimers();
    const data = new ReplayData();
    data.setBackendOnline(true);
    data.applySummary(makeSummary());

    const requests: Array<{
      timeMs: number;
      signal: AbortSignal | undefined;
      resolve: (value: { ok: true; time_ms: number; entities: [] }) => void;
    }> = [];
    const entities = vi.fn((timeMs: number, signal?: AbortSignal) => new Promise<{ ok: true; time_ms: number; entities: [] }>((resolve, reject) => {
      const onAbort = () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      requests.push({ timeMs, signal, resolve });
    }));
    const lifecycle = new AbortController();
    const onEntities = vi.fn();

    // Rapid drag moves coalesce onto the newest time (3000ms), not the first (1000ms)
    data.scheduleEntityFetch({ entities }, 1000, 6000, false, lifecycle.signal, onEntities);
    await vi.advanceTimersByTimeAsync(20);
    data.scheduleEntityFetch({ entities }, 2000, 6000, false, lifecycle.signal, onEntities);
    await vi.advanceTimersByTimeAsync(20);
    data.scheduleEntityFetch({ entities }, 3000, 6000, false, lifecycle.signal, onEntities);
    expect(entities).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(45);
    expect(entities).toHaveBeenCalledTimes(1);
    expect(requests[0].timeMs).toBe(3000);
    expect(requests[0].signal?.aborted).toBe(false);

    // Scrubbing to 4500ms while 3000ms is in flight aborts 3000ms and fetches 4500ms
    data.scheduleEntityFetch({ entities }, 4500, 6000, false, lifecycle.signal, onEntities);
    expect(requests[0].signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(45);
    expect(entities).toHaveBeenCalledTimes(2);
    expect(requests[1].timeMs).toBe(4500);

    requests[1].resolve({ ok: true, time_ms: 4500, entities: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(onEntities).toHaveBeenCalledTimes(1);

    data.dispose();
  });
});
