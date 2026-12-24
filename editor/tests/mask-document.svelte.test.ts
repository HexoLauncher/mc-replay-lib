import { describe, expect, it, vi } from 'vitest';
import type { EditorBackend, HttpApiError } from '../src/lib/backend.js';
import { EditorView } from '../src/lib/state/editor-view.svelte.js';
import {
  buildDefaultOutputPath,
  ExportState,
  isQuickIndexingError,
  trackReplayRangeMs,
} from '../src/lib/state/export-state.svelte.js';
import { MaskDocument } from '../src/lib/state/mask-document.svelte.js';
import { PreviewState } from '../src/lib/state/preview-state.svelte.js';
import type { CameraTrack } from '../src/lib/types.js';

function makeTrack(points: [outputMs: number, replayMs: number][]): CameraTrack {
  return {
    keyframes: points.map(([output_ms, replay_ms]) => ({
      output_ms,
      replay_ms,
      pose: { position: [0, 64, 0], rotation: [0, 0, 0, 1], fov_deg: 70 },
    })),
  };
}

describe('MaskDocument & EditorView interleaved undo/redo', () => {
  it('supports CRUD, undo/redo, and dirty tracking back to saved state', () => {
    const dirtyEvents: boolean[] = [];
    const doc = new MaskDocument(dirty => dirtyEvents.push(dirty));
    expect(doc.dirty).toBe(false);

    const added = doc.addBox({ min: [0, 64, 0], max: [5, 70, 5], name: 'House' });
    expect(doc.schedule.mode).toBe('blacklist');
    expect(doc.schedule.boxes).toHaveLength(1);
    expect(doc.selectedId).toBe(added.id);
    expect(doc.dirty).toBe(true);
    expect(dirtyEvents).toEqual([true]);

    doc.setBoxRange(added.id, 1000, 4000);
    expect(doc.selectedBox?.from_ms).toBe(1000);
    expect(doc.selectedBox?.to_ms).toBe(4000);

    const savedId = doc.stateId;
    doc.markSaved(savedId);
    expect(doc.dirty).toBe(false);
    expect(dirtyEvents).toEqual([true, false]);

    doc.renameBox(added.id, 'Renamed');
    expect(doc.dirty).toBe(true);
    expect(doc.undo()).toBe(true);
    expect(doc.selectedBox?.name).toBe('House');
    expect(doc.dirty).toBe(false);

    expect(doc.redo()).toBe(true);
    expect(doc.selectedBox?.name).toBe('Renamed');
    expect(doc.dirty).toBe(true);
  });

  it('tracks block_mode and blocks across edits, auto-enables blacklist on first pick, and supports undo/redo', () => {
    const doc = new MaskDocument();
    expect(doc.schedule.block_mode).toBe('off');
    expect(doc.schedule.blocks).toEqual([]);
    expect(doc.isActive).toBe(false);

    // Picking first block while off switches to blacklist
    expect(doc.addBlock('Stone')).toBe(true);
    expect(doc.schedule.block_mode).toBe('blacklist');
    expect(doc.schedule.blocks).toEqual(['minecraft:stone']);
    expect(doc.isActive).toBe(true);
    expect(doc.dirty).toBe(true);

    // Adding duplicate is a no-op
    expect(doc.addBlock('minecraft:stone')).toBe(false);

    // Adding a second block and switching mode
    expect(doc.addBlock('create:brass_casing')).toBe(true);
    expect(doc.setBlockMode('whitelist')).toBe(true);
    expect(doc.schedule.blocks).toEqual(['minecraft:stone', 'create:brass_casing']);
    expect(doc.schedule.block_mode).toBe('whitelist');

    // Adding a box preserves block_mode and blocks
    doc.addBox({ min: [0, 64, 0], max: [4, 68, 4] });
    expect(doc.schedule.block_mode).toBe('whitelist');
    expect(doc.schedule.blocks).toEqual(['minecraft:stone', 'create:brass_casing']);

    // Remove and clear + undo
    expect(doc.removeBlock('minecraft:stone')).toBe(true);
    expect(doc.schedule.blocks).toEqual(['create:brass_casing']);
    expect(doc.undo()).toBe(true);
    expect(doc.schedule.blocks).toEqual(['minecraft:stone', 'create:brass_casing']);

    expect(doc.clearBlocks()).toBe(true);
    expect(doc.schedule.blocks).toEqual([]);
    expect(doc.isActive).toBe(false);
    expect(doc.undo()).toBe(true);
    expect(doc.schedule.blocks).toEqual(['minecraft:stone', 'create:brass_casing']);
  });

  it('interleaves camera track and mask undo/redo in EditorView and aggregates dirty state', () => {
    const onDirty = vi.fn();
    const view = new EditorView('test', undefined, onDirty);
    expect(view.dirty).toBe(false);

    // 1. Track edit
    view.playback.playhead = 5000;
    view.insertKeyAtPlayhead();
    expect(view.cameraDocument.track.keyframes).toHaveLength(3);
    expect(view.dirty).toBe(true);
    expect(onDirty).toHaveBeenCalledTimes(1);
    expect(onDirty).toHaveBeenLastCalledWith(true);

    // 2. Mask edit
    const box = view.maskDocument.addBox({ min: [2, 64, 2], max: [6, 70, 6] });
    expect(view.maskDocument.schedule.boxes).toHaveLength(1);
    expect(onDirty).toHaveBeenCalledTimes(1); // still dirty, no duplicate event

    // 3. Another track edit
    view.editField('fov', 55);
    expect(view.cameraDocument.track.keyframes[view.cameraDocument.selected].pose.fov_deg).toBe(55);

    // Undo in reverse order: fov -> mask -> insertKey
    view.undo();
    expect(view.cameraDocument.track.keyframes[view.cameraDocument.selected].pose.fov_deg).toBe(70);
    expect(view.maskDocument.schedule.boxes).toHaveLength(1);

    view.undo();
    expect(view.maskDocument.schedule.boxes).toHaveLength(0);
    expect(view.cameraDocument.track.keyframes).toHaveLength(3);
    expect(view.dirty).toBe(true);

    view.undo();
    expect(view.cameraDocument.track.keyframes).toHaveLength(2);
    expect(view.dirty).toBe(false);
    expect(onDirty).toHaveBeenLastCalledWith(false);

    // Redo restores in order: insertKey -> mask -> fov
    view.redo();
    expect(view.cameraDocument.track.keyframes).toHaveLength(3);
    view.redo();
    expect(view.maskDocument.schedule.boxes).toHaveLength(1);
    expect(view.maskDocument.schedule.boxes[0].id).toBe(box.id);
    view.redo();
    expect(view.cameraDocument.track.keyframes[view.cameraDocument.selected].pose.fov_deg).toBe(55);
  });

  it('builds default output path next to recording and resolves export ranges', () => {
    const fixedDate = new Date(2026, 11, 12, 10, 20, 30);
    expect(buildDefaultOutputPath('C:\\replays\\castle.mcpr', fixedDate))
      .toBe('C:\\replays\\castle-20261212-102030.mp4');
    expect(buildDefaultOutputPath('/tmp/fb/clip.zip', fixedDate))
      .toBe('/tmp/fb/clip-20261212-102030.mp4');

    const exp = new ExportState();
    exp.applyResolutionPreset('1440p');
    expect(exp.width).toBe(2560);
    expect(exp.height).toBe(1440);
    exp.setCustomDimension('width', 1600);
    expect(exp.resolutionPreset).toBe('custom');

    const replayModTrack = makeTrack([[0, 5000], [8000, 13000]]);
    const flashbackTrack = makeTrack([[0, 1000], [6000, 7000]]);
    const nonMonotonicTrack = makeTrack([[0, 10000], [4000, 4000], [8000, 7000]]);

    expect(trackReplayRangeMs(replayModTrack, 8000)).toEqual([5000, 13000]);
    expect(trackReplayRangeMs(flashbackTrack, 6000)).toEqual([1000, 7000]);
    expect(trackReplayRangeMs(nonMonotonicTrack, 8000)).toEqual([4000, 10000]);

    exp.openDialog('C:\\replays\\castle.mcpr', replayModTrack, 8000, '1.5', '8.5');
    expect(exp.customStartSec).toBe('5.00');
    expect(exp.customEndSec).toBe('13.00');

    expect(exp.resolveRangeMs(replayModTrack, 8000, '1.5', '8.5')).toEqual([5000, 13000]);
    expect(exp.resolveRangeMs(flashbackTrack, 6000, '1.5', '8.5')).toEqual([1000, 7000]);
    exp.rangeMode = 'trim';
    expect(exp.resolveRangeMs(replayModTrack, 8000, '1.5', '8.5')).toEqual([1500, 8500]);
    exp.rangeMode = 'custom';
    exp.customStartSec = '2';
    exp.customEndSec = '6.5';
    expect(exp.resolveRangeMs(replayModTrack, 8000, '1.5', '8.5')).toEqual([2000, 6500]);
  });

  it('skips duplicate reopen when saveReplay reports bridge_reopened and sends replay-time range', async () => {
    const exp = new ExportState();
    const track = makeTrack([[0, 5000], [8000, 13000]]);
    exp.outputPath = 'C:\\out\\test.mp4';
    exp.rangeMode = 'track';

    const saveReplay = vi.fn().mockResolvedValue({
      ok: true,
      saved_path: 'C:\\replays\\rm.mcpr',
      flashback_editor_state: null,
      bridge_reopened: true,
      summary: {} as never,
    });
    const reopenPreview = vi.fn().mockResolvedValue({ ok: true });
    const setMask = vi.fn().mockResolvedValue({ ok: true, mode: 'off', boxes: [] });
    const startExport = vi.fn().mockResolvedValue({ ok: true, state: 'preparing' });
    const exportStatus = vi.fn().mockResolvedValue({
      state: 'done',
      frame: 10,
      frames: 10,
      output: 'C:\\out\\test.mp4',
      error: null,
      elapsed_ms: 500,
    });
    const backend = {
      saveReplay,
      reopenPreview,
      setMask,
      startExport,
      exportStatus,
    } as unknown as EditorBackend;

    const ac = new AbortController();
    await exp.start({
      backend,
      signal: ac.signal,
      track,
      markers: [],
      maskSchedule: { mode: 'off', boxes: [] },
      trackDurationMs: 8000,
      trimStartSec: '0',
      trimEndSec: '10',
      previewQuickModePending: true,
    });
    expect(exp.quickIndexing).toBe(false);
    expect(exp.phase).toBe('polling');
    exp.dispose();

    expect(saveReplay).toHaveBeenCalledTimes(1);
    expect(reopenPreview).not.toHaveBeenCalled();
    expect(startExport).toHaveBeenCalledWith(
      expect.objectContaining({
        output: 'C:\\out\\test.mp4',
        start_ms: 5000,
        end_ms: 13000,
      }),
      ac.signal,
    );
  });

  it('detects Replay Mod quick-indexing refusal and tracks quickModePending in PreviewState', async () => {
    expect(isQuickIndexingError(new Error('Replay Mod 正在建立快速跳轉索引（已 38 秒），完成後即可預覽'))).toBe(true);
    expect(isQuickIndexingError(new Error('Replay Mod quick mode indexing in progress'))).toBe(true);
    const busyErr = new Error('bridge busy') as HttpApiError;
    busyErr.status = 503;
    expect(isQuickIndexingError(busyErr, true)).toBe(true);
    expect(isQuickIndexingError(new Error('the active Flashback scene has no camera path'), false)).toBe(false);

    const preview = new PreviewState();
    const callbacks = { onShaderStatus: vi.fn(), onInvalidate: vi.fn() };
    preview.applyPollResult({
      ok: true,
      online: true,
      client: { minecraft: '1.20.1', backend: 'replaymod', ready: true, replay_open: true, quick_mode_pending: true },
    }, callbacks);
    expect(preview.quickModePending).toBe(true);
    preview.applyPollResult({
      ok: true,
      online: true,
      client: { minecraft: '1.20.1', backend: 'replaymod', ready: true, replay_open: true, quick_mode: true, quick_mode_pending: false },
    }, callbacks);
    expect(preview.quickModePending).toBe(false);

    const exp = new ExportState();
    exp.outputPath = 'C:\\out\\rm.mp4';
    const onQuickIndexing = vi.fn();
    const backend = {
      saveReplay: vi.fn().mockResolvedValue({ ok: true, saved_path: 'a.mcpr', flashback_editor_state: null, bridge_reopened: true, summary: {} }),
      reopenPreview: vi.fn().mockResolvedValue({ ok: true }),
      setMask: vi.fn().mockResolvedValue({ ok: true, mode: 'off', boxes: [] }),
      startExport: vi.fn().mockRejectedValue(new Error('Replay Mod 正在建立快速跳轉索引（已 12 秒），完成後即可預覽')),
      exportStatus: vi.fn(),
    } as unknown as EditorBackend;

    const ac = new AbortController();
    await exp.start({
      backend,
      signal: ac.signal,
      track: makeTrack([[0, 5000], [8000, 13000]]),
      markers: [],
      maskSchedule: { mode: 'off', boxes: [] },
      trackDurationMs: 8000,
      trimStartSec: '0',
      trimEndSec: '10',
      previewQuickModePending: true,
      onQuickIndexing,
    });
    exp.dispose();

    expect(exp.quickIndexing).toBe(true);
    expect(exp.job.state).toBe('idle');
    expect(exp.localError).toBeNull();
    expect(onQuickIndexing).toHaveBeenCalledTimes(1);
  });
});
