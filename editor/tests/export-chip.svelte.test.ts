import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorBackend } from '../src/lib/backend.js';
import { CHIP_EXPIRY_MS, ExportState } from '../src/lib/state/export-state.svelte.js';
import type { CameraTrack } from '../src/lib/types.js';

afterEach(() => {
  vi.useRealTimers();
});

const track: CameraTrack = {
  keyframes: [0, 8000].map((t, i) => ({
    output_ms: t,
    replay_ms: i * 8000,
    pose: { position: [0, 64, 0], rotation: [0, 0, 0, 1], fov_deg: 70 },
  })),
};

async function runExport(finalState: 'done' | 'failed', onStatus = vi.fn()) {
  const exp = new ExportState();
  exp.outputPath = 'C:\\out\\x.mp4';
  const backend = {
    saveReplay: vi.fn().mockResolvedValue({ ok: true, bridge_reopened: true }),
    reopenPreview: vi.fn(),
    setMask: vi.fn().mockResolvedValue({ ok: true }),
    startExport: vi.fn().mockResolvedValue({ ok: true }),
    exportStatus: vi.fn().mockResolvedValue({
      state: finalState, frame: 10, frames: 10, output: 'C:\\out\\x.mp4', error: finalState === 'failed' ? 'boom' : null, elapsed_ms: 5,
    }),
  } as unknown as EditorBackend;
  await exp.start({
    backend,
    signal: new AbortController().signal,
    track,
    markers: [],
    maskSchedule: { mode: 'off', boxes: [] },
    trackDurationMs: 8000,
    trimStartSec: '0',
    trimEndSec: '10',
    onStatus,
  });
  await vi.advanceTimersByTimeAsync(300);
  return { exp, onStatus };
}

describe('export status chip', () => {
  it('hides the done chip after ~10 s and does not emit per-step progress messages', async () => {
    vi.useFakeTimers();
    const { exp, onStatus } = await runExport('done');
    expect(exp.job.state).toBe('done');
    expect(exp.showStatusChip).toBe(true);
    await vi.advanceTimersByTimeAsync(CHIP_EXPIRY_MS - 400);
    expect(exp.showStatusChip).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(exp.showStatusChip).toBe(false);
    expect(onStatus.mock.calls.map(c => c[0])).toEqual(['影片輸出完成：C:\\out\\x.mp4']);
    exp.dispose();
  });

  it('keeps the failed chip until it is clicked away', async () => {
    vi.useFakeTimers();
    const { exp } = await runExport('failed');
    await vi.advanceTimersByTimeAsync(CHIP_EXPIRY_MS * 3);
    expect(exp.job.state).toBe('failed');
    expect(exp.showStatusChip).toBe(true);
    exp.dispose();
  });
});
