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

    expect(preview.badge.kind).toBe('busy');
    expect(preview.badge.text).toBe('Minecraft 1.21.4 · 建立索引中');
    expect(preview.badge.title).toContain('可以直接輸出');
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
    expect(preview.badge.kind).toBe('online');
    expect(preview.badge.text).toBe('Minecraft 1.21.4 · 就緒');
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
      text: 'Minecraft 1.20.1 · 無預覽客戶端',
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
    expect(preview.badge.text).toBe('Minecraft 1.21.4 · 未連線');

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
    expect(preview.badge.kind).toBe('busy');
    expect(preview.badge.text).toBe('Minecraft 26.1.2 · 啟動中');
    // Tooltip is a static explanation, not the progress string.
    expect(preview.badge.title).toContain('正在啟動預覽客戶端');
    expect(preview.body).toMatchObject({ kind: 'starting', spinner: true, title: '預覽客戶端啟動中…' });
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
    expect(preview.badge.title).not.toContain('正在下載並載入模組');
    expect(preview.body).toMatchObject({ kind: 'starting', spinner: true, title: '正在下載並載入模組…' });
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
    expect(preview.badge.text).toBe('Minecraft 26.1.2 · 就緒');
    expect(preview.body).toMatchObject({ kind: 'idle', spinner: false });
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

  it('derives one panel body, one corner chip and one caption from the preview state', () => {
    const preview = new PreviewState();
    const onShaderStatus = vi.fn();
    const onInvalidate = vi.fn();
    const callbacks = { onShaderStatus, onInvalidate };

    // Nothing polled yet: offline sentence plus what to do, no raw error as the headline.
    expect(preview.body).toMatchObject({ kind: 'offline', spinner: false, title: '尚未連線到 Minecraft 預覽客戶端' });
    expect(preview.body?.hint).toContain('mc-replay-preview');

    preview.applyPollResult({ ok: true, online: false, minecraft: '1.20.1', instance: 'my-inst', address: '127.0.0.1:7879' }, callbacks);
    preview.setStatus('Preview client offline: 無法連線 127.0.0.1:7879', 'error');
    expect(preview.body?.hint).toContain('my-inst');
    expect(preview.body?.detail).toBe('Preview client offline: 無法連線 127.0.0.1:7879');
    expect(preview.body?.title).not.toContain('Preview client offline');
    expect(preview.badge.text).toBe('Minecraft 1.20.1 · 未連線');
    expect(preview.badge.title).toContain('127.0.0.1:7879');

    // Host hint replaces the default what-to-do sentence.
    preview.setHostHint('需要安裝 Flashback 26.1.2 預覽客戶端');
    expect(preview.body?.hint).toBe('需要安裝 Flashback 26.1.2 預覽客戶端');

    // Unsupported version.
    preview.setHostHint(null);
    preview.applyPollResult({ ok: true, online: false, unsupported: true, minecraft: '1.8', error: 'no client' }, callbacks);
    expect(preview.body).toMatchObject({ kind: 'unsupported', spinner: false, detail: 'no client' });
    expect(preview.badge.text).toBe('Minecraft 1.8 · 無預覽客戶端');

    // Online with no frame yet: a single spinner in the body, never in the badge.
    preview.applyPollResult({ ok: true, online: true, address: 'a', client: { minecraft: '1.20.1', ready: true, replay_open: true } }, callbacks);
    preview.setStatus('正在向 Minecraft 客戶端要求畫面…', 'busy');
    expect(preview.body).toMatchObject({ kind: 'requesting', spinner: true });
    preview.setStatus('boom', 'error');
    expect(preview.body).toMatchObject({ kind: 'error', spinner: false, title: '無法取得預覽畫面', detail: 'boom' });
    expect(preview.chip).toBeNull();
    expect(preview.caption).toBeNull();

    // A frame is on screen: body disappears, only caption (or one chip) remains.
    preview.setImage('blob:live');
    preview.setStatus('錄影 6.20s', 'ok', '解析度 800×450；本次取得畫面花了 12 ms');
    expect(preview.body).toBeNull();
    expect(preview.chip).toBeNull();
    expect(preview.caption).toEqual({ text: '錄影 6.20s', detail: '解析度 800×450；本次取得畫面花了 12 ms' });

    preview.setStatus('timeout', 'error');
    expect(preview.chip).toMatchObject({ kind: 'error', spinner: false, detail: 'timeout' });
    expect(preview.caption).toBeNull();

    // Starting while an older frame is shown: one spinner chip, no body.
    preview.applyPollResult({ ok: true, online: false, starting: true, progress: '載入模組 38%', minecraft: '1.20.1' }, callbacks);
    expect(preview.body).toBeNull();
    expect(preview.chip).toEqual({ kind: 'starting', spinner: true, text: '載入模組 38%' });

    // Connection lost while a frame is shown.
    preview.applyPollResult({ ok: true, online: false, minecraft: '1.20.1' }, callbacks);
    expect(preview.chip).toMatchObject({ kind: 'offline', spinner: false });
  });
});
