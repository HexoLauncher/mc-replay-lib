import { describe, expect, it, vi } from 'vitest';
import { ViewportSettings } from '../src/lib/state/viewport-settings.svelte.js';

describe('ViewportSettings', () => {
  it('loads, clamps, and persists distance, fog, and shaders', () => {
    let saved: Record<string, unknown> = { renderDistance: 99, fog: true, shaders: false };
    const write = vi.fn((value: { renderDistance: number; fog: boolean; shaders: boolean }) => {
      saved = value;
    });
    const settings = new ViewportSettings();
    settings.attachStorage({ read: () => saved, write });

    expect(settings.distance).toBe(32);
    expect(settings.fog).toBe(true);
    expect(settings.shaders).toBe(false);

    settings.setDistance(1);
    expect(settings.distance).toBe(2);
    expect(write).toHaveBeenLastCalledWith({ renderDistance: 2, fog: true, shaders: false });

    settings.setFog(false);
    settings.setShaders(true);
    expect(settings.frameSettings).toEqual({ renderDistance: 2, fog: false, shaders: true });
    expect(saved).toEqual({ renderDistance: 2, fog: false, shaders: true });
  });

  it('falls back to defaults on broken storage and formats shader/terrain/view state', () => {
    const settings = new ViewportSettings();
    settings.attachStorage({
      read() { throw new Error('denied'); },
      write() {},
    });
    expect(settings.frameSettings).toEqual({ renderDistance: 16, fog: false, shaders: true });

    settings.applyViewState({
      transformMode: 'rotate',
      viewMode: 'camera',
      ortho: true,
      lockCameraToView: false,
      shadingMode: 'rendered',
    });
    expect(settings.move).toBe(false);
    expect(settings.rotate).toBe(true);
    expect(settings.camera).toBe(true);
    expect(settings.ortho).toBe(true);
    expect(settings.locked).toBe(false);
    expect(settings.shading).toBe('rendered');

    expect(settings.shadersDisabled).toBe(true);
    settings.applyShaderStatus(false);
    expect(settings.shadersDisabled).toBe(true);
    expect(settings.shaderInfo).toBe('');
    expect(settings.shadersDisabledReason).toContain('尚未連線到 Minecraft');

    settings.applyShaderStatus(true, { available: false });
    expect(settings.shadersDisabled).toBe(true);
    expect(settings.shaderInfo).toBe('預覽客戶端沒有安裝 Iris，無法使用光影');

    settings.applyShaderStatus(true, { available: true, pack: 'Complementary.zip', enabled: true, in_use: true });
    expect(settings.shadersDisabled).toBe(false);
    expect(settings.shadersDisabledReason).toBe('');
    expect(settings.shaderInfo).toBe('光影包：Complementary（使用中）');

    settings.setTerrainLoaded({ timeMs: 2500, loadedChunks: 42, quads: 12000 }, { chunks: [1, 2, 3], coloursKnown: false });
    expect(settings.terrainInfo).toBe('錄影 2.5s：顯示 3 / 已載入 42 個區塊，12k 個面（此版本沒有方塊色表，以高度著色）');
    settings.resetTerrainInfo();
    expect(settings.terrainInfo).toBe('尚未載入地形');
  });
});
