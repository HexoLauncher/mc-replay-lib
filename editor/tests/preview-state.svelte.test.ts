import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreviewState } from '../src/lib/state/preview-state.svelte.js';
import type { PreviewStatus } from '../src/lib/types.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('PreviewState', () => {
  it('updates badge, shader callback, and invalidation on online/indexing transitions', () => {
    const preview = new PreviewState();
    const onShaderStatus = vi.fn();
    const onInvalidate = vi.fn();

    preview.applyPollResult({
      ok: true,
      online: true,
      address: '127.0.0.1:29500',
      client: {
        minecraft: '1.21.4',
        backend: 'replay_mod',
        ready: true,
        replay_open: true,
        quick_mode: false,
        quick_mode_pending: true,
        fps: 60,
        shaders: { available: true, pack: 'BSL.zip', enabled: true, in_use: true },
      },
    }, { onShaderStatus, onInvalidate });

    expect(preview.badge.kind).toBe('online');
    expect(preview.badge.text).toBe('Minecraft 1.21.4 · 建立索引中');
    expect(onShaderStatus).toHaveBeenCalledWith(true, { available: true, pack: 'BSL.zip', enabled: true, in_use: true });
    expect(onInvalidate).toHaveBeenCalledTimes(1);

    // Same online + still indexing -> no extra invalidation
    preview.applyPollResult({
      ok: true,
      online: true,
      address: '127.0.0.1:29500',
      client: { minecraft: '1.21.4', ready: true, replay_open: true, quick_mode_pending: true },
    }, { onShaderStatus, onInvalidate });
    expect(onInvalidate).toHaveBeenCalledTimes(1);

    // Indexing finishes -> invalidates preview
    preview.applyPollResult({
      ok: true,
      online: true,
      address: '127.0.0.1:29500',
      client: { minecraft: '1.21.4', ready: true, replay_open: true, quick_mode: true, quick_mode_pending: false },
    }, { onShaderStatus, onInvalidate });
    expect(preview.badge.text).toBe('Minecraft 1.21.4 · 快速跳轉');
    expect(onInvalidate).toHaveBeenCalledTimes(2);

    // Unsupported branch
    preview.applyPollResult({
      ok: true,
      online: false,
      unsupported: true,
      minecraft: '1.20.1',
      error: 'unsupported version',
    }, { onShaderStatus, onInvalidate });
    expect(preview.badge).toEqual({
      kind: 'offline',
      text: 'Minecraft 1.20.1 無預覽客戶端',
      title: 'unsupported version',
    });
    expect(onInvalidate).toHaveBeenCalledTimes(3);
  });

  it('polls on an interval and stops cleanly on dispose', async () => {
    vi.useFakeTimers();
    const preview = new PreviewState();
    const statusResponse: PreviewStatus = { ok: true, online: false, minecraft: '1.21.4', instance: 'mc-replay-preview' };
    const previewStatus = vi.fn().mockResolvedValue(statusResponse);
    const onShaderStatus = vi.fn();
    const onInvalidate = vi.fn();
    const ac = new AbortController();

    preview.startPolling({ previewStatus }, ac.signal, { onShaderStatus, onInvalidate }, 4000);
    await vi.advanceTimersByTimeAsync(0);
    expect(previewStatus).toHaveBeenCalledTimes(1);
    expect(preview.badge.text).toBe('Minecraft 1.21.4 未連線');

    await vi.advanceTimersByTimeAsync(4000);
    expect(previewStatus).toHaveBeenCalledTimes(2);

    preview.dispose();
    await vi.advanceTimersByTimeAsync(8000);
    expect(previewStatus).toHaveBeenCalledTimes(2);
  });

  it('handles starting state with optional progress and auto-invalidates when client comes online', () => {
    const preview = new PreviewState();
    const onShaderStatus = vi.fn();
    const onInvalidate = vi.fn();

    // 1. Default starting state without progress
    preview.applyPollResult({
      ok: true,
      online: false,
      starting: true,
      minecraft: '26.1.2',
    }, { onShaderStatus, onInvalidate });

    expect(preview.starting).toBe(true);
    expect(preview.progress).toBeNull();
    expect(preview.badge).toEqual({
      kind: 'busy',
      text: 'Minecraft 26.1.2 啟動中…',
      title: '預覽客戶端啟動中…',
    });
    expect(preview.status).toEqual({
      text: '預覽客戶端啟動中…',
      kind: 'starting',
    });
    expect(onShaderStatus).toHaveBeenLastCalledWith(false, undefined);
    expect(onInvalidate).not.toHaveBeenCalled();

    // 2. Progress update while still starting
    preview.applyPollResult({
      ok: true,
      online: false,
      starting: true,
      progress: '正在下載並載入模組…',
      minecraft: '26.1.2',
    }, { onShaderStatus, onInvalidate });

    expect(preview.starting).toBe(true);
    expect(preview.progress).toBe('正在下載並載入模組…');
    expect(preview.badge.title).toBe('正在下載並載入模組…');
    expect(preview.status).toEqual({
      text: '正在下載並載入模組…',
      kind: 'starting',
    });
    expect(onInvalidate).not.toHaveBeenCalled();

    // 3. Startup finishes -> online: true triggers invalidation for automatic frame fetch
    preview.applyPollResult({
      ok: true,
      online: true,
      starting: false,
      address: '127.0.0.1:29500',
      client: {
        minecraft: '26.1.2',
        backend: 'flashback',
        ready: true,
        replay_open: true,
        fps: 60,
      },
    }, { onShaderStatus, onInvalidate });

    expect(preview.starting).toBe(false);
    expect(preview.progress).toBeNull();
    expect(preview.badge.kind).toBe('online');
    expect(preview.badge.text).toBe('Minecraft 26.1.2 · Flashback');
    expect(onShaderStatus).toHaveBeenLastCalledWith(true, undefined);
    expect(onInvalidate).toHaveBeenCalledTimes(1);
  });

  it('clears starting status cleanly if startup fails or becomes unsupported, and supports pollNow()', async () => {
    vi.useFakeTimers();
    const preview = new PreviewState();
    const previewStatus = vi.fn()
      .mockResolvedValueOnce({ ok: true, online: false, starting: true, minecraft: '26.1.2', progress: '啟動中…' })
      .mockResolvedValueOnce({ ok: true, online: false, starting: false, unsupported: true, minecraft: '26.1.2', error: '啟動失敗' });
    const onShaderStatus = vi.fn();
    const onInvalidate = vi.fn();
    const ac = new AbortController();

    preview.startPolling({ previewStatus }, ac.signal, { onShaderStatus, onInvalidate }, 4000);
    await vi.advanceTimersByTimeAsync(0);
    expect(preview.starting).toBe(true);
    expect(preview.status.kind).toBe('starting');

    preview.pollNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(previewStatus).toHaveBeenCalledTimes(2);
    expect(preview.starting).toBe(false);
    expect(preview.status).toEqual({ text: '啟動失敗', kind: 'error' });

    preview.dispose();
  });

  it('uses hostHint in place of standalone mc-replay-preview prompt while yielding to starting and live frames', () => {
    const preview = new PreviewState();
    const onShaderStatus = vi.fn();
    const onInvalidate = vi.fn();

    // Standalone default
    expect(preview.displayStatus.text).toContain('mc-replay-preview');

    // Host managed hint overrides idle & offline/error prompts
    preview.setHostHint('需要安裝 Flashback 26.1.2 預覽客戶端');
    expect(preview.displayStatus).toEqual({
      text: '需要安裝 Flashback 26.1.2 預覽客戶端',
      kind: '',
    });

    preview.applyPollResult({
      ok: true,
      online: false,
      unsupported: true,
      minecraft: '26.1.2',
      error: 'preview-clients.json 沒有任何客戶端',
    }, { onShaderStatus, onInvalidate });
    expect(preview.badge.title).toBe('需要安裝 Flashback 26.1.2 預覽客戶端');
    expect(preview.displayStatus.text).toBe('需要安裝 Flashback 26.1.2 預覽客戶端');

    // Starting progress takes precedence over hostHint
    preview.applyPollResult({
      ok: true,
      online: false,
      starting: true,
      progress: '正在啟動 Flashback 26.1.2…',
      minecraft: '26.1.2',
    }, { onShaderStatus, onInvalidate });
    expect(preview.displayStatus).toEqual({
      text: '正在啟動 Flashback 26.1.2…',
      kind: 'starting',
    });

    // Live frame status takes precedence when url is present
    preview.setImage('blob:live');
    preview.setStatus('800×450 · 12 ms', 'ok');
    expect(preview.displayStatus).toEqual({ text: '800×450 · 12 ms', kind: 'ok' });

    // Clearing hostHint (manual mode) restores original standalone prompt
    preview.setImage(null);
    preview.setStatus('啟動 mc-replay-preview 實例並開啟 .mcpr 錄影後，這裡會顯示攝影機看到的真實遊戲畫面', '');
    preview.setHostHint(null);
    expect(preview.displayStatus.text).toContain('mc-replay-preview');
  });
});
