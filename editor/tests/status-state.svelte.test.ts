import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyStatusMessage, INFO_MESSAGE_MS, StatusState } from '../src/lib/state/status-state.svelte.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('StatusState', () => {
  it('classifies failures and blocked actions as errors', () => {
    expect(classifyStatusMessage('開啟失敗：boom')).toBe('error');
    expect(classifyStatusMessage('請先開啟錄影檔後再輸出影片')).toBe('error');
    expect(classifyStatusMessage('已開啟錄影：a.mcpr')).toBe('info');
    expect(classifyStatusMessage('路徑已修改 · 尚未儲存')).toBe('info');
  });

  it('fades info messages but keeps errors until the next message or a click', () => {
    vi.useFakeTimers();
    const status = new StatusState();
    status.post('已複製關鍵影格');
    expect(status.message).toBe('已複製關鍵影格');
    vi.advanceTimersByTime(INFO_MESSAGE_MS - 1);
    expect(status.message).toBe('已複製關鍵影格');
    vi.advanceTimersByTime(1);
    expect(status.message).toBe('');

    status.post('開啟失敗：boom');
    expect(status.kind).toBe('error');
    vi.advanceTimersByTime(INFO_MESSAGE_MS * 10);
    expect(status.message).toBe('開啟失敗：boom');

    status.post('已復原');
    expect(status.kind).toBe('info');
    status.dismiss();
    expect(status.message).toBe('');
    // A fresh message is not cut short by the previous timer.
    status.post('一');
    vi.advanceTimersByTime(INFO_MESSAGE_MS - 100);
    status.post('二');
    vi.advanceTimersByTime(200);
    expect(status.message).toBe('二');
  });

  it('tracks pending operations with one visible text and clears the message while pending', () => {
    vi.useFakeTimers();
    const status = new StatusState();
    status.post('舊訊息');
    const endOpen = status.begin('正在開啟 a.mcpr…');
    expect(status.message).toBe('');
    expect(status.busy).toBe('正在開啟 a.mcpr…');
    const endTerrain = status.begin('正在載入地形…');
    expect(status.busy).toBe('正在載入地形…');
    endTerrain();
    expect(status.busy).toBe('正在開啟 a.mcpr…');
    endOpen();
    expect(status.busy).toBeNull();
    endOpen();
    expect(status.busy).toBeNull();
    status.dispose();
  });
});
