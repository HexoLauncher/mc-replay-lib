import { describe, expect, it, vi } from 'vitest';
import { CameraDocument } from '../src/lib/state/camera-document.svelte.js';
import { FollowSettings } from '../src/lib/state/follow-settings.svelte.js';
import { ReplayData } from '../src/lib/state/replay-data.svelte.js';
import type { ReplaySummary } from '../src/lib/types.js';

function summaryWithPlayer(): ReplaySummary {
  const samples = Array.from({ length: 41 }, (_, i) => [
    i * 100,
    i * 0.4,
    64,
    0,
    -90,
    0,
  ] as [number, number, number, number, number, number]);
  return {
    format: 'flashback',
    path: 'C:/replays/walk.zip',
    file_name: 'walk.zip',
    is_uploaded_temp: false,
    duration_ms: 4000,
    mc_version: '1.21.4',
    protocol: 769,
    world_name: 'world',
    server_name: null,
    singleplayer: true,
    segments: [],
    markers: [],
    players: [{ uuid: 'p1', name: 'Steve', entity_ids: [7] }],
    dimensions: ['minecraft:overworld'],
    events: [],
    trajectories: [{ entity_id: 7, uuid: 'p1', name: 'Steve', is_player: true, type_id: 1, samples }],
  };
}

describe('FollowSettings', () => {
  it('manages manual shots, plan mode, side, target sync, and rangeLabel', () => {
    const doc = new CameraDocument();
    doc.setTrack({
      keyframes: [
        { output_ms: 0, replay_ms: 0, pose: { position: [0, 70, 0], rotation: [0, 0, 0, 1], fov_deg: 70 } },
        { output_ms: 4000, replay_ms: 4000, pose: { position: [10, 70, 0], rotation: [0, 0, 0, 1], fov_deg: 70 } },
      ],
    });
    const replay = new ReplayData();
    const follow = new FollowSettings(doc, replay);

    expect(follow.rangeLabel).toBe('範圍：影格 #1 → #2（輸出 00:00.000 – 00:04.000）');
    expect(follow.target).toBe('');

    replay.applySummary(summaryWithPlayer());
    follow.syncTarget();
    expect(follow.target).toBe('p1');

    follow.setPlanMode('manual');
    follow.setSide('left');
    follow.addShot();
    expect(follow.shots).toEqual([{ at: 0, shot: 'chase' }, { at: 4, shot: 'side' }]);

    follow.updateShot(1, 'at', '1.5');
    follow.updateShot(1, 'shot', 'orbit');
    expect(follow.shots).toEqual([{ at: 0, shot: 'chase' }, { at: 1.5, shot: 'orbit' }]);

    follow.removeShot(0);
    expect(follow.shots).toEqual([{ at: 0, shot: 'orbit' }]);
    // Cannot remove the last remaining shot
    follow.removeShot(0);
    expect(follow.shots).toHaveLength(1);
    expect(follow.options().plan).toEqual([{ at: 0, shot: 'orbit' }]);
    expect(follow.options().side).toBe('left');
  });

  it('bakes follow keyframes in one commit and restores cleanly on error', async () => {
    const doc = new CameraDocument();
    doc.setTrack({
      keyframes: [
        { output_ms: 0, replay_ms: 0, pose: { position: [0, 70, 0], rotation: [0, 0, 0, 1], fov_deg: 70 } },
        { output_ms: 4000, replay_ms: 4000, pose: { position: [10, 70, 0], rotation: [0, 0, 0, 1], fov_deg: 70 } },
      ],
    });
    const replay = new ReplayData();
    replay.applySummary(summaryWithPlayer());
    const follow = new FollowSettings(doc, replay);
    follow.syncTarget();
    follow.avoid = false;

    const stopPlayback = vi.fn();
    const onStatus = vi.fn();
    const onRollback = vi.fn();
    const committed: string[] = [];
    const lifecycle = new AbortController();
    const backend = {
      entityPath: vi.fn(),
      occupancy: vi.fn(),
    };

    await follow.bake(backend, lifecycle.signal, {
      stopPlayback,
      onStatus,
      onCommit(before, label) {
        doc.commit(before);
        committed.push(label);
      },
      onRollback,
    });

    expect(stopPlayback).toHaveBeenCalledTimes(1);
    expect(committed).toHaveLength(1);
    expect(committed[0]).toContain('已烘焙跟隨 Steve');
    expect(doc.track.keyframes.length).toBeGreaterThan(2);
    expect(doc.canUndo).toBe(true);
    expect(onRollback).not.toHaveBeenCalled();

    // Error branch rolls back track
    replay.setBackendOnline(true);
    backend.entityPath.mockRejectedValueOnce(new Error('network down'));
    const beforeFailure = structuredClone(doc.track);
    await follow.bake(backend, lifecycle.signal, {
      stopPlayback,
      onStatus,
      onCommit: vi.fn(),
      onRollback,
    });
    expect(onRollback).toHaveBeenCalledTimes(1);
    expect(doc.track).toEqual(beforeFailure);
    expect(onStatus).toHaveBeenLastCalledWith('跟隨失敗：network down');
  });
});
