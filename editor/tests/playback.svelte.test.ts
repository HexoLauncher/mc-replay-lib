import { afterEach, describe, expect, it, vi } from 'vitest';
import { Playback } from '../src/lib/state/playback.svelte.js';

function fakeAnimationFrames() {
  let nextId = 0;
  const pending = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, 'now').mockReturnValue(100);
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => {
    const id = ++nextId;
    pending.set(id, frame);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => pending.delete(id));
  return {
    pending,
    advance(now: number) {
      for (const [id, frame] of [...pending]) {
        pending.delete(id);
        frame(now);
      }
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Playback', () => {
  it('clamps seek, advances from the current playhead, and stops at the end', () => {
    const clock = fakeAnimationFrames();
    const playback = new Playback(() => 1000);
    const onFrame = vi.fn();
    const onStop = vi.fn();
    playback.seek(-50);
    expect(playback.playhead).toBe(0);
    playback.seek(1200);
    expect(playback.playhead).toBe(1000);
    playback.seek(200);
    playback.toggle(onFrame, onStop);
    expect(playback.playing).toBe(true);

    clock.advance(500);
    expect(playback.playhead).toBe(600);
    expect(onFrame).toHaveBeenCalledTimes(1);
    clock.advance(1000);
    expect(playback.playhead).toBe(1000);
    expect(onFrame).toHaveBeenCalledTimes(2);
    expect(playback.playing).toBe(false);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(clock.pending.size).toBe(0);
  });

  it('restarts from the beginning at the end and cancels its own frames', () => {
    const clock = fakeAnimationFrames();
    const playback = new Playback(() => 1000);
    const other = new Playback(() => 1000);
    const onFrame = vi.fn();
    const onStop = vi.fn();
    playback.autoKey = true;
    expect(other.autoKey).toBe(false);

    playback.seek(1000);
    playback.toggle(onFrame, onStop);
    expect(playback.playhead).toBe(0);
    other.toggle(onFrame, onStop);
    expect(clock.pending.size).toBe(2);
    playback.toggle(onFrame, onStop);
    expect(playback.playing).toBe(false);
    expect(other.playing).toBe(true);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(clock.pending.size).toBe(1);
    other.stop();
    expect(clock.pending.size).toBe(0);
    expect(onFrame).not.toHaveBeenCalled();
  });
});
