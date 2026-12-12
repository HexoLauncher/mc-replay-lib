import { describe, expect, it, vi } from 'vitest';
import { ViewportSettings } from '../src/lib/state/viewport-settings.svelte.js';

describe('ViewportSettings', () => {
  it('preselects the active pack and restores a saved choice when the bridge supports it', () => {
    let saved: Record<string, unknown> = {};
    const storage = { read: () => saved, write: (value: typeof saved) => { saved = value; } };
    const settings = new ViewportSettings();
    settings.attachStorage(storage);
    const status = { available: true, pack_selection: true, pack: 'BSL.zip', packs: ['BSL.zip', 'Other'] };
    settings.applyShaderStatus(true, status);
    expect(settings.selectedShaderPack).toBe('BSL.zip');
    expect(settings.frameSettings).not.toHaveProperty('shaderPack');

    settings.setShaderPack('Other');
    expect(settings.frameSettings.shaderPack).toBe('Other');

    const restored = new ViewportSettings();
    restored.attachStorage(storage);
    restored.applyShaderStatus(true, { ...status, pack_selection: undefined });
    expect(restored.selectedShaderPack).toBe('BSL.zip');
    expect(restored.frameSettings).not.toHaveProperty('shaderPack');
    restored.setFog(true);
    expect(saved.shaderPack).toBe('Other');
    restored.applyShaderStatus(true, status);
    expect(restored.selectedShaderPack).toBe('Other');
    restored.applyShaderStatus(true, { ...status, packs: ['BSL.zip'] });
    expect(restored.selectedShaderPack).toBe('BSL.zip');
    expect(restored.frameSettings).not.toHaveProperty('shaderPack');
  });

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
    expect(settings.shaderClientOnline).toBe(false);
    expect(settings.irisAvailable).toBe(false);
    expect(settings.shadersDisabled).toBe(true);
    expect(settings.shaderInfo).toBe('');
    expect(settings.shadersDisabledReason).toContain('尚未連線到 Minecraft');

    settings.applyShaderStatus(true, { available: false });
    expect(settings.shaderClientOnline).toBe(true);
    expect(settings.irisAvailable).toBe(false);
    expect(settings.shadersDisabled).toBe(true);
    expect(settings.shadersDisabledReason).toBe('預覽客戶端尚未安裝 Iris');
    expect(settings.shaderInfo).toBe('尚未安裝 Iris，可在 HexoLauncher 安裝光影支援');

    settings.applyShaderStatus(true, { available: true, pack: '', packs: [], enabled: false, in_use: false });
    expect(settings.irisAvailable).toBe(true);
    expect(settings.shadersDisabled).toBe(false);
    expect(settings.shaderPacks).toEqual([]);
    expect(settings.shaderInfo).toBe('shaderpacks 資料夾裡沒有光影包');

    settings.applyShaderStatus(true, {
      available: true,
      pack: 'Complementary.zip',
      packs: ['Complementary.zip', 'BSL_v8.zip'],
      enabled: true,
      in_use: true,
    });
    expect(settings.shadersDisabled).toBe(false);
    expect(settings.shadersDisabledReason).toBe('');
    expect(settings.shaderPack).toBe('Complementary');
    expect(settings.shaderPacks).toEqual(['Complementary.zip', 'BSL_v8.zip']);
    expect(settings.shaderInUse).toBe(true);
    expect(settings.shaderInfo).toBe('光影包：Complementary（使用中）');

    settings.applyShaderStatus(true, {
      available: true,
      pack: 'Broken.zip',
      packs: ['Broken.zip'],
      enabled: true,
      in_use: false,
    });
    expect(settings.shaderInfo).toBe('光影包 Broken 載入失敗，請查看客戶端記錄');

    settings.setTerrainLoaded({ timeMs: 2500, loadedChunks: 42, quads: 12000 }, { chunks: [1, 2, 3], coloursKnown: false });
    expect(settings.terrainInfo).toBe('錄影 2.5s：顯示 3 / 已載入 42 個區塊，12k 個面（此版本沒有方塊色表，以高度著色）');
    settings.resetTerrainInfo();
    expect(settings.terrainInfo).toBe('尚未載入地形');
  });
});
