import { describe, expect, it, vi } from 'vitest';
import { CameraDocument } from '../src/lib/state/camera-document.svelte.js';
import type { CameraTrack } from '../src/lib/types.js';

function track(...times: number[]): CameraTrack {
  return {
    keyframes: times.map(output_ms => ({
      output_ms,
      replay_ms: output_ms,
      pose: { position: [0, 80, 0], rotation: [0, 0, 0, 1], fov_deg: 70 },
    })),
  };
}

describe('CameraDocument', () => {
  it('normalizes the active key and drops out-of-range multi-selection indices', () => {
    const doc = new CameraDocument();
    doc.setTrack(track(0, 2000, 4000));
    doc.selected = 10;
    doc.selectedSet = new Set([1, -1, 3]);
    doc.normalizeSelection();
    expect(doc.selected).toBe(2);
    expect([...doc.selectedSet]).toEqual([1, 2]);
  });

  it('keeps the same track object through a live edit and records only the finished gesture', () => {
    const notify = vi.fn();
    const doc = new CameraDocument(notify);
    doc.setTrack(track(0, 2000));
    notify.mockClear();

    const working = doc.track;
    const before = structuredClone(working);
    expect(doc.duration).toBe(2000);
    working.keyframes[1].output_ms = 3000;
    doc.markTrackMutated();
    expect(doc.track).toBe(working);
    expect(doc.revision).toBe(1);
    expect(doc.duration).toBe(3000);
    working.keyframes[1].output_ms = 4000;
    doc.markTrackMutated();
    expect(doc.canUndo).toBe(false);
    expect(notify).not.toHaveBeenCalled();

    expect(doc.commit(before)).toBe(true);
    expect(doc.canUndo).toBe(true);
    expect(notify).toHaveBeenCalledExactlyOnceWith(working);
    expect(doc.undo()).toBe(true);
    expect(doc.duration).toBe(2000);
    expect(doc.canUndo).toBe(false);
    expect(doc.canRedo).toBe(true);
    expect(notify).toHaveBeenNthCalledWith(2, doc.track);
    expect(doc.undo()).toBe(false);
    expect(doc.redo()).toBe(true);
    expect(doc.duration).toBe(4000);
    expect(doc.canRedo).toBe(false);
    expect(notify).toHaveBeenNthCalledWith(3, doc.track);
    expect(doc.redo()).toBe(false);
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it('deduplicates commits and preserves redo until the next changed commit', () => {
    const notify = vi.fn();
    const doc = new CameraDocument(notify);
    doc.setTrack(track(0, 1000));
    const before = structuredClone(doc.track);
    doc.track.keyframes[1].output_ms = 2000;
    expect(doc.commit(before)).toBe(true);
    doc.undo();
    notify.mockClear();

    expect(doc.commit(structuredClone(doc.track))).toBe(false);
    expect(doc.commit(null)).toBe(false);
    expect(doc.canUndo).toBe(false);
    expect(doc.canRedo).toBe(true);
    expect(notify).not.toHaveBeenCalled();

    const branch = structuredClone(doc.track);
    doc.track.keyframes[1].output_ms = 3000;
    expect(doc.commit(branch)).toBe(true);
    expect(doc.canRedo).toBe(false);
  });

  it('resets selection and history when loading a valid track and notifies with the new copy', () => {
    const notify = vi.fn();
    const doc = new CameraDocument(notify);
    doc.setTrack(track(0, 1000));
    for (const output of [2000, 3000]) {
      const before = structuredClone(doc.track);
      doc.track.keyframes[1].output_ms = output;
      doc.commit(before);
    }
    doc.undo();
    expect(doc.canUndo && doc.canRedo).toBe(true);
    doc.selectKey(1, true);
    notify.mockClear();

    expect(() => doc.setTrack(track())).toThrow();
    expect(doc.canUndo && doc.canRedo).toBe(true);
    expect(notify).not.toHaveBeenCalled();

    const next = track(500);
    doc.setTrack(next);
    expect(doc.track).toEqual(next);
    expect(doc.track).not.toBe(next);
    expect(doc.selected).toBe(0);
    expect([...doc.selectedSet]).toEqual([0]);
    expect(doc.duration).toBe(1000);
    expect(doc.canUndo).toBe(false);
    expect(doc.canRedo).toBe(false);
    expect(notify).toHaveBeenCalledExactlyOnceWith(doc.track);
  });

  it('retains the latest 100 undo entries', () => {
    const doc = new CameraDocument();
    doc.setTrack(track(0, 1000));
    for (let step = 1; step <= 101; step++) {
      const before = structuredClone(doc.track);
      doc.track.keyframes[1].output_ms = 1000 + step;
      doc.commit(before);
    }
    for (let step = 0; step < 100; step++) expect(doc.undo()).toBe(true);
    expect(doc.undo()).toBe(false);
    expect(doc.duration).toBe(1001);
  });

  it('supports insert, duplicate, multi-delete, and field edit with single-step undo', () => {
    const doc = new CameraDocument();
    doc.setTrack(track(0, 2000, 4000));

    expect(doc.insertAt(1000)).toBe(true);
    expect(doc.track.keyframes.map(k => k.output_ms)).toEqual([0, 1000, 2000, 4000]);
    expect(doc.selected).toBe(1);

    expect(doc.duplicateSelected(500)).toBe(true);
    expect(doc.track.keyframes).toHaveLength(5);

    doc.selectKey(1, false);
    doc.selectKey(2, true);
    expect(doc.deleteSelected()).toBe(true);
    expect(doc.track.keyframes).toHaveLength(3);

    expect(doc.editField('x', 15.5)).toBe(true);
    expect(doc.track.keyframes[doc.selected].pose.position[0]).toBe(15.5);
    expect(doc.undo()).toBe(true);
    expect(doc.track.keyframes[doc.selected].pose.position[0]).toBe(0);
  });

  it('delivers isolated deep-cloned snapshots to onTrackChange', () => {
    const snapshots: CameraTrack[] = [];
    const doc = new CameraDocument(snapshot => snapshots.push(snapshot));
    doc.setTrack(track(0, 2000));

    const first = snapshots[0];
    expect(first).not.toBe(doc.track);
    expect(first.keyframes[0].pose.position).not.toBe(doc.track.keyframes[0].pose.position);

    // Host mutating delivered snapshot must not pollute internal document state
    first.keyframes[0].pose.position[0] = 999;
    first.keyframes.push({
      output_ms: 9000,
      replay_ms: 9000,
      pose: { position: [9, 9, 9], rotation: [0, 0, 0, 1], fov_deg: 90 },
    });
    expect(doc.track.keyframes).toHaveLength(2);
    expect(doc.track.keyframes[0].pose.position[0]).toBe(0);

    // Subsequent live in-place drag & commit must not mutate previously delivered snapshots
    const before = structuredClone(doc.track);
    doc.track.keyframes[0].pose.position[0] = 42;
    doc.markTrackMutated();
    expect(doc.commit(before)).toBe(true);
    const second = snapshots[1];
    expect(second).not.toBe(doc.track);
    expect(second.keyframes[0].pose.position[0]).toBe(42);

    // Mutate internally again after second snapshot was delivered
    doc.track.keyframes[0].pose.position[0] = -12;
    doc.markTrackMutated();
    expect(second.keyframes[0].pose.position[0]).toBe(42);
  });

  it('tracks dirty revision across commit, undo, redo, markSaved, and setTrack', () => {
    const dirtyEvents: boolean[] = [];
    const doc = new CameraDocument(undefined, dirty => dirtyEvents.push(dirty));
    expect(doc.dirty).toBe(false);

    doc.setTrack(track(0, 1000));
    expect(doc.dirty).toBe(false);
    expect(dirtyEvents).toEqual([]);

    // Commit #1 marks dirty -> true
    expect(doc.insertAt(500)).toBe(true);
    expect(doc.dirty).toBe(true);
    expect(dirtyEvents).toEqual([true]);

    // Undo back to initial clean revision -> false
    expect(doc.undo()).toBe(true);
    expect(doc.dirty).toBe(false);
    expect(dirtyEvents).toEqual([true, false]);

    // Redo -> true again
    expect(doc.redo()).toBe(true);
    expect(doc.dirty).toBe(true);
    expect(dirtyEvents).toEqual([true, false, true]);

    // Mark saved at current revision -> false
    doc.markSaved();
    expect(doc.dirty).toBe(false);
    expect(dirtyEvents).toEqual([true, false, true, false]);

    // Undo away from saved revision -> true; redo back to saved revision -> false
    expect(doc.undo()).toBe(true);
    expect(doc.dirty).toBe(true);
    expect(doc.redo()).toBe(true);
    expect(doc.dirty).toBe(false);

    // Diverging branch after undoing from saved point stays dirty
    expect(doc.undo()).toBe(true);
    expect(doc.dirty).toBe(true);
    expect(doc.insertAt(750)).toBe(true);
    expect(doc.dirty).toBe(true);

    // Loading a new track resets dirty to false
    doc.setTrack(track(0, 2000));
    expect(doc.dirty).toBe(false);
    expect(dirtyEvents.at(-1)).toBe(false);
  });

  it('markSaved(stateId) keeps edits made while a save was in flight dirty', () => {
    const doc = new CameraDocument();
    doc.setTrack(track(0, 1000));
    expect(doc.insertAt(250)).toBe(true);
    const inFlight = doc.stateId;
    expect(doc.insertAt(500)).toBe(true);
    doc.markSaved(inFlight);
    expect(doc.dirty).toBe(true);
    expect(doc.undo()).toBe(true);
    expect(doc.dirty).toBe(false);
  });
});
