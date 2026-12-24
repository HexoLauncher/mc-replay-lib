import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorBackend } from '../src/lib/backend.js';
import type { BridgeMaskRequest, CameraTrack, ExportRequest, ExportStatus, MaskSchedule } from '../src/lib/types.js';
import {
  buildDefaultOutputParts,
  ExportState,
  joinOutputPath,
  splitOutputPath,
  withOutputSuffix,
} from '../src/lib/state/export-state.svelte.js';

const sampleTrack: CameraTrack = {
  keyframes: [
    { output_ms: 0, replay_ms: 1000, pose: { position: [0, 64, 0], rotation: [0, 0, 0, 1], fov_deg: 70 } },
    { output_ms: 4000, replay_ms: 5000, pose: { position: [10, 64, 0], rotation: [0, 0, 0, 1], fov_deg: 70 } },
  ],
};

const sampleMask: MaskSchedule = {
  mode: 'blacklist',
  boxes: [
    { id: 'b1', name: 'Box 1', enabled: true, min: [0, 64, 0], max: [5, 70, 5], from_ms: 1500, to_ms: 3500 },
  ],
};

const emptyMask: MaskSchedule = { mode: 'off', boxes: [] };

function makeMockBackend(options?: {
  onStart?: (req: ExportRequest, callIndex: number) => void;
  startErrorAtCall?: number;
  pollSequence?: ExportStatus[];
  pickDirectoryResult?: string | null;
  pickSavePathResult?: string | null;
  legacyBridge?: boolean;
}) {
  const maskCalls: BridgeMaskRequest[] = [];
  const startCalls: ExportRequest[] = [];
  const saveCalls: unknown[] = [];
  let reopenCalls = 0;
  let cancelCalls = 0;
  let pollIndex = 0;

  let currentJob: ExportStatus = { state: 'idle', frame: 0, frames: 0, output: null, error: null, elapsed_ms: 0 };

  const backend = {
    async saveReplay(_out: string | null, edits: unknown) {
      saveCalls.push(edits);
      return {
        ok: true as const,
        summary: { path: 'C:\\Replays\\demo.zip', file_name: 'demo.zip', format: 'flashback', duration_ms: 10000, keyframe_count: 2 },
        saved_path: 'C:\\Replays\\demo.zip',
        flashback_editor_state: null,
      };
    },
    async reopenPreview() {
      reopenCalls += 1;
      return { ok: true as const };
    },
    async setMask(payload: BridgeMaskRequest) {
      maskCalls.push(structuredClone(payload));
      return {
        ok: true as const,
        mode: payload.mode,
        boxes: payload.boxes,
        ...(options?.legacyBridge ? {} : {
          blocks: {
            mode: payload.blocks?.mode ?? 'off',
            ids: payload.blocks?.ids.length ?? 0,
            unknown: [],
          },
        }),
        active: [],
        hidden: 0,
        available: true,
      };
    },
    async startExport(req: ExportRequest) {
      const idx = startCalls.length;
      startCalls.push(structuredClone(req));
      if (options?.startErrorAtCall === idx) {
        throw new Error('模擬輸出啟動失敗');
      }
      currentJob = { state: 'rendering', frame: 10, frames: 60, output: req.output, error: null, elapsed_ms: 100 };
      options?.onStart?.(req, idx);
      return { ok: true as const, state: 'preparing' as const };
    },
    async exportStatus() {
      if (options?.pollSequence && pollIndex < options.pollSequence.length) {
        const next = options.pollSequence[pollIndex++];
        currentJob = next;
        return structuredClone(next);
      }
      return structuredClone(currentJob);
    },
    async cancelExport() {
      cancelCalls += 1;
      currentJob = { ...currentJob, state: 'cancelled' };
      return { ok: true as const, state: 'cancelled' as const };
    },
    pickDirectory: options?.pickDirectoryResult !== undefined
      ? vi.fn(async () => options.pickDirectoryResult ?? null)
      : undefined,
    pickSavePath: options?.pickSavePathResult !== undefined
      ? vi.fn(async () => options.pickSavePathResult ?? null)
      : undefined,
  } as unknown as EditorBackend;

  return {
    backend,
    maskCalls,
    startCalls,
    saveCalls,
    get reopenCalls() { return reopenCalls; },
    get cancelCalls() { return cancelCalls; },
    setCurrentJob(job: ExportStatus) { currentJob = job; },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('output path helpers (Windows & POSIX)', () => {
  it('splits and joins Windows and POSIX paths cleanly', () => {
    expect(splitOutputPath('C:\\Videos\\clip.mp4')).toEqual({ dir: 'C:\\Videos', fileName: 'clip.mp4' });
    expect(splitOutputPath('C:\\clip.mp4')).toEqual({ dir: 'C:\\', fileName: 'clip.mp4' });
    expect(splitOutputPath('\\\\server\\share\\out\\clip.mp4')).toEqual({ dir: '\\\\server\\share\\out', fileName: 'clip.mp4' });
    expect(splitOutputPath('/home/user/videos/clip.mp4')).toEqual({ dir: '/home/user/videos', fileName: 'clip.mp4' });
    expect(splitOutputPath('/clip.mp4')).toEqual({ dir: '/', fileName: 'clip.mp4' });
    expect(splitOutputPath('clip.mp4')).toEqual({ dir: '', fileName: 'clip.mp4' });

    expect(joinOutputPath('C:\\Videos', 'clip')).toBe('C:\\Videos\\clip.mp4');
    expect(joinOutputPath('C:\\Videos\\', 'clip.mp4')).toBe('C:\\Videos\\clip.mp4');
    expect(joinOutputPath('C:\\', 'clip.mp4')).toBe('C:\\clip.mp4');
    expect(joinOutputPath('/home/user/videos', 'clip')).toBe('/home/user/videos/clip.mp4');
    expect(joinOutputPath('/home/user/videos/', 'clip.mp4')).toBe('/home/user/videos/clip.mp4');
    expect(joinOutputPath('/', 'clip.mp4')).toBe('/clip.mp4');
    expect(joinOutputPath('', 'clip')).toBe('clip.mp4');
  });

  it('inserts _mask / _full suffixes before .mp4 while preserving directory', () => {
    expect(withOutputSuffix('C:\\Videos\\scene.mp4', '_mask')).toBe('C:\\Videos\\scene_mask.mp4');
    expect(withOutputSuffix('C:\\Videos\\scene.mp4', '_full')).toBe('C:\\Videos\\scene_full.mp4');
    expect(withOutputSuffix('/tmp/my.scene.mp4', '_mask')).toBe('/tmp/my.scene_mask.mp4');
    expect(withOutputSuffix('C:\\Videos\\scene', '_full')).toBe('C:\\Videos\\scene_full.mp4');
  });

  it('prefers remembered directory when building default output parts', () => {
    const fixed = new Date(2026, 11, 12, 15, 4, 5);
    expect(buildDefaultOutputParts('C:\\Replays\\match.mcpr', 'D:\\Exports', fixed)).toEqual({
      dir: 'D:\\Exports',
      fileName: 'match-20261212-150405.mp4',
    });
    expect(buildDefaultOutputParts('/replays/match.zip', null, fixed)).toEqual({
      dir: '/replays',
      fileName: 'match-20261212-150405.mp4',
    });
  });
});

describe('ExportState folder storage & dual-pass mask export', () => {
  it('remembers last chosen directory via storage and pickDirectory/pickPath', async () => {
    let stored: Record<string, unknown> = { lastDir: 'D:\\SavedExports' };
    const write = vi.fn((val: { lastDir: string }) => { stored = val; });

    const exp = new ExportState();
    exp.attachStorage({ read: () => stored, write });
    exp.openDialog('C:\\Replays\\bossfight.zip', sampleTrack, 4000, '0', '4');

    expect(exp.outputDir).toBe('D:\\SavedExports');
    expect(exp.outputName).toMatch(/^bossfight-\d{8}-\d{6}\.mp4$/);

    const { backend } = makeMockBackend({
      pickDirectoryResult: 'E:\\RenderOut',
      pickSavePathResult: 'F:\\Custom\\final_cut.mp4',
    });

    await exp.pickDirectory(backend);
    expect(exp.outputDir).toBe('E:\\RenderOut');
    expect(write).toHaveBeenLastCalledWith({ lastDir: 'E:\\RenderOut' });

    await exp.pickPath(backend);
    expect(exp.outputDir).toBe('F:\\Custom');
    expect(exp.outputName).toBe('final_cut.mp4');
    expect(write).toHaveBeenLastCalledWith({ lastDir: 'F:\\Custom' });
  });

  it('runs sequential masked + unmasked passes with identical settings and restores mask', async () => {
    vi.useFakeTimers();
    const exp = new ExportState();
    exp.outputDir = 'C:\\Out';
    exp.outputName = 'clip.mp4';
    exp.width = 1280;
    exp.height = 720;
    exp.fps = 30;
    exp.maskMode = 'both';

    const mock = makeMockBackend({
      pollSequence: [
        { state: 'rendering', frame: 30, frames: 120, output: 'C:\\Out\\clip_mask.mp4', error: null, elapsed_ms: 500 },
        { state: 'done', frame: 120, frames: 120, output: 'C:\\Out\\clip_mask.mp4', error: null, elapsed_ms: 1000 },
        { state: 'rendering', frame: 60, frames: 120, output: 'C:\\Out\\clip_full.mp4', error: null, elapsed_ms: 500 },
        { state: 'done', frame: 120, frames: 120, output: 'C:\\Out\\clip_full.mp4', error: null, elapsed_ms: 1100 },
      ],
    });
    const controller = new AbortController();
    const onFinished = vi.fn();

    await exp.start({
      backend: mock.backend,
      signal: controller.signal,
      track: sampleTrack,
      markers: [],
      maskSchedule: sampleMask,
      trackDurationMs: 4000,
      trimStartSec: '0',
      trimEndSec: '4',
      pollIntervalMs: 50,
      onFinished,
    });

    // Pass 1 is running
    expect(exp.stepTotal).toBe(2);
    expect(exp.stepIndex).toBe(1);
    expect(mock.saveCalls.length).toBe(1);
    expect(mock.reopenCalls).toBe(1);
    expect(mock.startCalls).toHaveLength(1);
    expect(mock.startCalls[0].output).toBe('C:\\Out\\clip_mask.mp4');
    expect(mock.maskCalls[0].mode).toBe('blacklist');
    expect(mock.maskCalls[0].boxes).toHaveLength(1);

    // First poll -> still rendering pass 1
    await vi.advanceTimersByTimeAsync(50);
    expect(exp.stepIndex).toBe(1);
    expect(exp.isRunning).toBe(true);

    // Second poll -> pass 1 done, pass 2 starts with cleared mask
    await vi.advanceTimersByTimeAsync(50);
    expect(exp.stepIndex).toBe(2);
    expect(mock.startCalls).toHaveLength(2);
    expect(mock.startCalls[1]).toEqual({
      ...mock.startCalls[0],
      output: 'C:\\Out\\clip_full.mp4',
    });
    expect(mock.maskCalls[1]).toEqual({ mode: 'off', boxes: [] });

    // Third poll -> pass 2 rendering; fourth poll -> pass 2 done & original mask restored
    await vi.advanceTimersByTimeAsync(50);
    expect(exp.isRunning).toBe(true);
    await vi.advanceTimersByTimeAsync(50);

    expect(exp.isRunning).toBe(false);
    expect(exp.job.state).toBe('done');
    expect(exp.completedOutputs).toEqual([
      { label: '套用遮罩', path: 'C:\\Out\\clip_mask.mp4' },
      { label: '無遮罩', path: 'C:\\Out\\clip_full.mp4' },
    ]);
    expect(exp.primaryOutput).toBe('C:\\Out\\clip_mask.mp4');
    // Final setMask call restores the original blacklist mask
    expect(mock.maskCalls.at(-1)?.mode).toBe('blacklist');
    expect(mock.maskCalls.at(-1)?.boxes).toHaveLength(1);
    expect(onFinished).toHaveBeenCalledTimes(1);
    exp.dispose();
  });

  it('restores original mask if cancelled during pass 2', async () => {
    vi.useFakeTimers();
    const exp = new ExportState();
    exp.outputDir = 'C:\\Out';
    exp.outputName = 'cancel_test.mp4';
    exp.maskMode = 'both';

    const mock = makeMockBackend({
      pollSequence: [
        { state: 'done', frame: 60, frames: 60, output: 'C:\\Out\\cancel_test_mask.mp4', error: null, elapsed_ms: 800 },
      ],
    });
    const controller = new AbortController();

    await exp.start({
      backend: mock.backend,
      signal: controller.signal,
      track: sampleTrack,
      markers: [],
      maskSchedule: sampleMask,
      trackDurationMs: 4000,
      trimStartSec: '0',
      trimEndSec: '4',
      pollIntervalMs: 50,
    });

    // Finish pass 1 -> pass 2 starts (mask cleared)
    await vi.advanceTimersByTimeAsync(50);
    expect(exp.stepIndex).toBe(2);
    expect(mock.maskCalls.at(-1)).toEqual({ mode: 'off', boxes: [] });

    // Cancel during pass 2
    await exp.cancel(mock.backend, controller.signal);
    expect(mock.cancelCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(exp.job.state).toBe('cancelled');
    expect(mock.maskCalls.at(-1)?.mode).toBe('blacklist');
    expect(mock.maskCalls.at(-1)?.boxes).toHaveLength(1);
    exp.dispose();
  });

  it('restores original mask if pass 2 fails on startExport or poll', async () => {
    vi.useFakeTimers();
    const exp = new ExportState();
    exp.outputDir = 'C:\\Out';
    exp.outputName = 'fail_test.mp4';
    exp.maskMode = 'both';

    const mock = makeMockBackend({
      startErrorAtCall: 1,
      pollSequence: [
        { state: 'done', frame: 60, frames: 60, output: 'C:\\Out\\fail_test_mask.mp4', error: null, elapsed_ms: 800 },
      ],
    });
    const controller = new AbortController();

    await exp.start({
      backend: mock.backend,
      signal: controller.signal,
      track: sampleTrack,
      markers: [],
      maskSchedule: sampleMask,
      trackDurationMs: 4000,
      trimStartSec: '0',
      trimEndSec: '4',
      pollIntervalMs: 50,
    });

    await vi.advanceTimersByTimeAsync(50);
    expect(exp.job.state).toBe('failed');
    expect(exp.localError).toContain('模擬輸出啟動失敗');
    // Mask must have been restored after failure
    expect(mock.maskCalls.at(-1)?.mode).toBe('blacklist');
    expect(mock.maskCalls.at(-1)?.boxes).toHaveLength(1);
    exp.dispose();
  });

  it('runs a single unsuffixed export when there are no mask boxes', async () => {
    vi.useFakeTimers();
    const exp = new ExportState();
    exp.outputDir = 'C:\\Out';
    exp.outputName = 'plain.mp4';
    exp.maskMode = 'both';

    const mock = makeMockBackend({
      pollSequence: [
        { state: 'done', frame: 60, frames: 60, output: 'C:\\Out\\plain.mp4', error: null, elapsed_ms: 500 },
      ],
    });
    const controller = new AbortController();

    await exp.start({
      backend: mock.backend,
      signal: controller.signal,
      track: sampleTrack,
      markers: [],
      maskSchedule: emptyMask,
      trackDurationMs: 4000,
      trimStartSec: '0',
      trimEndSec: '4',
      pollIntervalMs: 50,
    });

    expect(exp.stepTotal).toBe(1);
    expect(mock.startCalls).toHaveLength(1);
    expect(mock.startCalls[0].output).toBe('C:\\Out\\plain.mp4');
    await vi.advanceTimersByTimeAsync(50);
    expect(exp.job.state).toBe('done');
    expect(exp.completedOutputs).toEqual([{ label: null, path: 'C:\\Out\\plain.mp4' }]);
    exp.dispose();
  });

  it('runs dual-pass export for block-list-only mask, clears blocks on pass 2, and restores them', async () => {
    vi.useFakeTimers();
    const exp = new ExportState();
    exp.outputDir = 'C:\\Out';
    exp.outputName = 'blocks_only.mp4';
    exp.maskMode = 'both';

    const filterOnlyMask: MaskSchedule = {
      mode: 'off',
      boxes: [],
      block_mode: 'blacklist',
      blocks: ['minecraft:stone', 'minecraft:dirt'],
    };

    const mock = makeMockBackend({
      pollSequence: [
        { state: 'done', frame: 60, frames: 60, output: 'C:\\Out\\blocks_only_mask.mp4', error: null, elapsed_ms: 400 },
        { state: 'done', frame: 60, frames: 60, output: 'C:\\Out\\blocks_only_full.mp4', error: null, elapsed_ms: 400 },
      ],
    });
    const controller = new AbortController();

    await exp.start({
      backend: mock.backend,
      signal: controller.signal,
      track: sampleTrack,
      markers: [],
      maskSchedule: filterOnlyMask,
      trackDurationMs: 4000,
      trimStartSec: '0',
      trimEndSec: '4',
      pollIntervalMs: 50,
    });

    expect(exp.stepTotal).toBe(2);
    expect(mock.maskCalls[0]).toEqual({
      mode: 'off',
      boxes: [],
      blocks: { mode: 'blacklist', ids: ['minecraft:stone', 'minecraft:dirt'] },
    });

    await vi.advanceTimersByTimeAsync(50);
    expect(mock.maskCalls[1]).toEqual({ mode: 'off', boxes: [] });

    await vi.advanceTimersByTimeAsync(50);
    expect(exp.job.state).toBe('done');
    expect(mock.maskCalls.at(-1)).toEqual({
      mode: 'off',
      boxes: [],
      blocks: { mode: 'blacklist', ids: ['minecraft:stone', 'minecraft:dirt'] },
    });
    exp.dispose();
  });

  it('fails export when setMask payload has blocks and an old bridge omits blocks from the response', async () => {
    const exp = new ExportState();
    exp.outputDir = 'C:\\Out';
    exp.outputName = 'legacy_bridge.mp4';
    exp.maskMode = 'masked';

    const mock = makeMockBackend({ legacyBridge: true });
    const controller = new AbortController();

    await exp.start({
      backend: mock.backend,
      signal: controller.signal,
      track: sampleTrack,
      markers: [],
      maskSchedule: {
        mode: 'blacklist',
        boxes: sampleMask.boxes,
        block_mode: 'blacklist',
        blocks: ['minecraft:stone'],
      },
      trackDurationMs: 4000,
      trimStartSec: '0',
      trimEndSec: '4',
      pollIntervalMs: 50,
    });

    expect(exp.job.state).toBe('failed');
    expect(exp.localError).toBe('此預覽客戶端不支援方塊名單，請更新 mc-replay-bridge');
    expect(mock.startCalls).toHaveLength(0);
    exp.dispose();
  });
});
