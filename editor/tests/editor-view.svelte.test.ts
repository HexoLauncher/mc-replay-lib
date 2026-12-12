import { describe, expect, it, vi } from 'vitest';
import { clone, setKeyTangentMode } from '../src/lib/core/model.js';
import { EditorView } from '../src/lib/state/editor-view.svelte.js';
import type { CameraTrack, ReplaySummary } from '../src/lib/types.js';

function makeTrack(): CameraTrack {
  return {
    keyframes: [
      { output_ms: 0, replay_ms: 1000, pose: { position: [1, 80, -2], rotation: [0, 0, 0, 1], fov_deg: 70 } },
      { output_ms: 4000, replay_ms: 5000, pose: { position: [10, 82, -6], rotation: [0, 0, 0, 1], fov_deg: 60 } },
      { output_ms: 8000, replay_ms: 9000, pose: { position: [20, 84, -10], rotation: [0, 0, 0, 1], fov_deg: 55 } },
    ],
  };
}

function makeSummary(): ReplaySummary {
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
      { entity_id: 2, uuid: 'u-b', name: 'Bob', is_player: true, type_id: 1, samples: [[0, 0, 64, 0, 0, 0]] },
      { entity_id: 1, uuid: 'u-a', name: 'Alex', is_player: true, type_id: 1, samples: [[0, 1, 64, 1, 0, 0]] },
      { entity_id: 3, uuid: 'u-a', name: 'Alex', is_player: true, type_id: 1, samples: [[1000, 2, 64, 2, 0, 0]] },
      { entity_id: 9, uuid: 'u-mob', name: 'Cow', is_player: false, type_id: 9, samples: [[0, 5, 64, 5, 0, 0]] },
    ],
  };
}

describe('EditorView derived state', () => {
  it('derives timeline clocks, overrun, summaries, and playback flags', () => {
    const view = new EditorView('ed');
    view.cameraDocument.setTrack(makeTrack());
    view.playback.seek(4000);

    expect(view.timeline.outputClock).toBe('00:04.000');
    expect(view.timeline.replayClock).toBe('00:05.000');
    expect(view.timeline.replayClockSub).toBe('錄影');
    expect(view.timeline.replayClockTip).toBe('此時鏡頭對應的錄影時間（100t）');
    expect(view.timeline.overrun).toBe(false);
    expect(view.timeline.keySummary).toBe('3 個關鍵影格 · 總長 8.0s');
    expect(view.timeline.replaySummary).toBe('來源 9.0s · 標記 0');
    expect(view.timeline.playing).toBe(false);
    expect(view.timeline.autoKey).toBe(false);

    view.toggleAutoKey();
    expect(view.timeline.autoKey).toBe(true);

    view.replayData.applySummary(makeSummary());
    expect(view.timeline.replayClockSub).toBe('錄影');
    expect(view.timeline.replayClockTip).toBe('此時鏡頭對應的錄影時間（100t / 6.0s）');
    expect(view.timeline.overrun).toBe(false);
    expect(view.timeline.replaySummary).toBe('來源 6.0s · 標記 1');

    view.playback.seek(8000);
    expect(view.timeline.replayClock).toBe('00:09.000');
    expect(view.timeline.overrun).toBe(true);
    expect(view.timeline.replayClockTip).toContain('超出錄影長度');
  });

  it('derives availability from document history, keyframe count, backend, replay, and markers', () => {
    const view = new EditorView('ed');
    view.cameraDocument.setTrack({
      keyframes: [{ output_ms: 0, replay_ms: 0, pose: { position: [0, 80, 0], rotation: [0, 0, 0, 1], fov_deg: 70 } }],
    });
    expect(view.availability).toEqual({
      undo: false,
      redo: false,
      deleteKey: false,
      archive: false,
      markersToTrack: false,
    });

    view.duplicateSelectedKey();
    expect(view.availability.undo).toBe(true);
    expect(view.availability.redo).toBe(false);
    expect(view.availability.deleteKey).toBe(true);

    view.undo();
    expect(view.availability.undo).toBe(false);
    expect(view.availability.redo).toBe(true);
    expect(view.availability.deleteKey).toBe(false);

    view.replayData.setBackendOnline(true);
    expect(view.availability.archive).toBe(false);
    view.replayData.applySummary(makeSummary());
    expect(view.availability.archive).toBe(true);
    expect(view.availability.markersToTrack).toBe(true);
  });

  it('derives inspector keyLabel, tangent, fields, and follow range across mutations and selection', () => {
    const view = new EditorView('ed');
    view.cameraDocument.setTrack(makeTrack());
    expect(view.keyLabel).toBe('#1 / 3');
    expect(view.tangent).toBe('linear');
    expect(view.follow.rangeLabel).toBe('範圍：影格 #1 → #2（輸出 00:00.000 – 00:04.000）');
    expect(view.fields[0].detail).toBe('tick 20');
    expect(view.fields[1].fields.map(f => f.value)).toEqual([1, 80, -2]);
    expect(view.fields[3].fields[0].value).toBe(70);

    view.cameraDocument.selectKey(2, true);
    expect(view.keyLabel).toBe('#3 / 3 (已選 2)');
    expect(view.follow.rangeLabel).toBe('範圍：影格 #1 → #3（輸出 00:00.000 – 00:08.000）');
    expect(view.fields[1].fields[0].value).toBe(20);

    view.editField('x', '42.5');
    setKeyTangentMode(view.cameraDocument.track, 2, 'smooth');
    view.cameraDocument.markTrackMutated();
    expect(view.fields[1].fields[0].value).toBe(42.5);
    expect(view.tangent).toBe('smooth');

    view.cameraDocument.setTrack({
      keyframes: [{ output_ms: 0, replay_ms: 0, pose: { position: [0, 64, 0], rotation: [0, 0, 0, 1], fov_deg: 70 } }],
    });
    expect(view.follow.rangeLabel).toBe('至少需要兩個關鍵影格');
  });

  it('derives curve channels, normalizeCurves, context pane summaries, and follow targets per instance', () => {
    const a = new EditorView('a');
    const b = new EditorView('b');

    a.curveView.select('yaw', false);
    expect(a.normalizeCurves).toBe(false);
    expect(a.channels.find(c => c.id === 'yaw')).toMatchObject({ active: true, visible: true });
    expect(a.channels.find(c => c.id === 'x')).toMatchObject({ active: false, visible: false });
    expect(b.normalizeCurves).toBe(true);
    expect(b.channels.find(c => c.id === 'x')).toMatchObject({ active: true, visible: true });

    a.curveView.toggleVisibility('pitch');
    expect(a.channels.find(c => c.id === 'pitch')?.visible).toBe(true);

    a.replayData.applySummary(makeSummary());
    a.replayData.addMarker({ time_ms: 3000, name: 'Added' });
    expect(a.replayData.initialMarkerCount).toBe(1);
    expect(a.replayData.events).toHaveLength(200);
    expect(a.replayData.contextCount).toBe(207);
    expect(a.follow.targets.map(t => ({ key: t.key, name: t.name, count: t.trajectories.length }))).toEqual([
      { key: 'u-a', name: 'Alex', count: 2 },
      { key: 'u-b', name: 'Bob', count: 1 },
    ]);
    expect(b.replayData.contextCount).toBe(0);
    expect(b.follow.targets).toEqual([]);
  });

  it('forwards onTrackChange on setTrack, commit, undo, redo, and release—never during live drag or cancel', () => {
    const onTrackChange = vi.fn();
    const view = new EditorView('ed', onTrackChange);

    // setTrack fires once
    view.cameraDocument.setTrack(makeTrack());
    expect(onTrackChange).toHaveBeenCalledTimes(1);
    onTrackChange.mockClear();

    // Live drag: multiple in-place mutations do NOT trigger onTrackChange
    const beforeDrag = clone(view.cameraDocument.track);
    view.cameraDocument.moveSelected3D([5, 80, -2], [4, 0, 0], 0, false, ms => ms);
    view.cameraDocument.moveSelected3D([8, 81, -2], [3, 1, 0], 0, false, ms => ms);
    expect(view.fields[1].fields[0].value).toBe(8);
    expect(onTrackChange).not.toHaveBeenCalled();

    // Cancelled drag restores track without triggering onTrackChange
    view.cameraDocument.restoreTrack(beforeDrag);
    expect(view.fields[1].fields[0].value).toBe(1);
    expect(onTrackChange).not.toHaveBeenCalled();

    // Completed drag fires once on release (commitTrack) with an isolated snapshot
    const beforeCommit = clone(view.cameraDocument.track);
    view.cameraDocument.moveSelected3D([11, 80, -2], [10, 0, 0], 0, false, ms => ms);
    expect(onTrackChange).not.toHaveBeenCalled();
    expect(view.commitTrack(beforeCommit, '拖曳完成')).toBe(true);
    expect(onTrackChange).toHaveBeenCalledTimes(1);
    const delivered = onTrackChange.mock.calls[0][0] as CameraTrack;
    expect(delivered).toEqual(view.cameraDocument.track);
    expect(delivered).not.toBe(view.cameraDocument.track);
    delivered.keyframes[0].pose.position[0] = -999;
    expect(view.fields[1].fields[0].value).toBe(11);

    // No-op commit does not fire
    expect(view.commitTrack(clone(view.cameraDocument.track))).toBe(false);
    expect(onTrackChange).toHaveBeenCalledTimes(1);

    // Undo and redo each fire once without mutating prior snapshots
    view.undo();
    expect(onTrackChange).toHaveBeenCalledTimes(2);
    expect(view.fields[1].fields[0].value).toBe(1);
    const afterUndoSnapshot = onTrackChange.mock.calls[1][0] as CameraTrack;
    view.redo();
    expect(onTrackChange).toHaveBeenCalledTimes(3);
    expect(view.fields[1].fields[0].value).toBe(11);
    expect(afterUndoSnapshot.keyframes[0].pose.position[0]).toBe(1);
  });
});
