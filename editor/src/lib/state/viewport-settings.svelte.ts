import { clamp } from '../core/model.js';
import type { PreviewStatus } from '../types.js';

export interface SettingsStorage {
  read(): Record<string, unknown>;
  write(value: { renderDistance: number; fog: boolean; shaders: boolean; shaderPack?: string }): void;
}

export interface ViewportViewStateSnapshot {
  transformMode: string;
  viewMode: string;
  ortho: boolean;
  lockCameraToView: boolean;
  shadingMode: string;
}

export class ViewportSettings {
  move = $state(false);
  rotate = $state(false);
  maskBox = $state(false);
  camera = $state(false);
  ortho = $state(false);
  locked = $state(true);
  shading = $state('');
  distance = $state(16);
  fog = $state(false);
  shaders = $state(true);
  shadersDisabled = $state(true);
  showTerrain = $state(true);
  showEntities = $state(true);
  showGizmo = $state(true);
  showMasks = $state(true);
  terrainInfo = $state('尚未載入地形');
  shaderInfo = $state('');
  /** Whether the preview client is currently reachable. */
  shaderClientOnline = $state(false);
  /** Whether the connected preview client reports Iris installed. */
  irisAvailable = $state(false);
  /** Active shader pack name reported by the client (without trailing .zip). */
  shaderPack = $state('');
  /** Shader packs detected in the client's shaderpacks/ directory. */
  shaderPacks = $state.raw<string[]>([]);
  shaderPackSelection = $state(false);
  #activeShaderPack = $state('');
  #preferredShaderPack = $state('');
  readonly requestedShaderPack = $derived(
    this.shaderPackSelection && this.shaderPacks.includes(this.#preferredShaderPack)
      ? this.#preferredShaderPack
      : undefined,
  );
  readonly selectedShaderPack = $derived(this.requestedShaderPack ?? this.#activeShaderPack);
  shaderEnabled = $state(false);
  shaderInUse = $state(false);
  shaderActionBusy = $state<'install' | 'import' | null>(null);
  /** Why the 光影 checkbox is disabled when the preview client is not connected ('' otherwise). */
  shadersDisabledReason = $state('尚未連線到 Minecraft，連線後才能使用光影');

  readonly isRendered = $derived(this.shading === 'rendered');

  #storage: SettingsStorage | null = null;

  get frameSettings() {
    return {
      renderDistance: this.distance,
      fog: this.fog,
      shaders: this.shaders,
      ...(this.requestedShaderPack ? { shaderPack: this.requestedShaderPack } : {}),
    };
  }

  attachStorage(storage: SettingsStorage) {
    this.#storage = storage;
    try {
      const saved = storage.read();
      this.distance = clamp(Math.round(Number(saved.renderDistance) || 16), 2, 32);
      this.fog = typeof saved.fog === 'boolean' ? saved.fog : false;
      this.shaders = typeof saved.shaders === 'boolean' ? saved.shaders : true;
      this.#preferredShaderPack = typeof saved.shaderPack === 'string' ? saved.shaderPack : '';
    } catch {
      this.distance = 16;
      this.fog = false;
      this.shaders = true;
      this.#preferredShaderPack = '';
    }
  }

  persist() {
    this.#storage?.write({
      renderDistance: this.distance,
      fog: this.fog,
      shaders: this.shaders,
      ...(this.#preferredShaderPack ? { shaderPack: this.#preferredShaderPack } : {}),
    });
  }

  setDistance(value: number) {
    this.distance = clamp(Math.round(Number(value)), 2, 32);
    this.persist();
  }

  setFog(enabled: boolean) {
    this.fog = enabled;
    this.persist();
  }

  setShaders(enabled: boolean) {
    this.shaders = enabled;
    this.persist();
  }

  setShaderPack(name: string) {
    if (!this.shaderPackSelection || !this.shaderPacks.includes(name)) return;
    this.#preferredShaderPack = name;
    this.persist();
  }

  setShowTerrain(show: boolean) {
    this.showTerrain = show;
  }

  setShowEntities(show: boolean) {
    this.showEntities = show;
  }

  setShowGizmo(show: boolean) {
    this.showGizmo = show;
  }

  setShowMasks(show: boolean) {
    this.showMasks = show;
  }

  applyViewState(vs: ViewportViewStateSnapshot) {
    this.move = vs.transformMode === 'move';
    this.rotate = vs.transformMode === 'rotate';
    this.maskBox = vs.transformMode === 'maskBox';
    this.camera = vs.viewMode === 'camera';
    this.ortho = vs.ortho;
    this.locked = vs.lockCameraToView;
    this.shading = vs.shadingMode;
  }

  applyShaderStatus(online: boolean, shaders?: NonNullable<PreviewStatus['client']>['shaders']) {
    this.shaderClientOnline = online;
    this.shaderPackSelection = online && shaders?.available === true && shaders.pack_selection === true;
    this.#activeShaderPack = online && shaders?.available ? shaders.pack ?? '' : '';
    if (!online) {
      this.irisAvailable = false;
      this.shaderPack = '';
      this.shaderPacks = [];
      this.shaderEnabled = false;
      this.shaderInUse = false;
      this.shadersDisabled = true;
      this.shadersDisabledReason = '尚未連線到 Minecraft，連線後才能使用光影';
      this.shaderInfo = '';
      return;
    }
    if (!shaders?.available) {
      this.irisAvailable = false;
      this.shaderPack = '';
      this.shaderPacks = [];
      this.shaderEnabled = false;
      this.shaderInUse = false;
      this.shadersDisabled = true;
      this.shadersDisabledReason = '預覽客戶端尚未安裝 Iris';
      this.shaderInfo = '尚未安裝 Iris，可在 HexoLauncher 安裝光影支援';
      return;
    }
    this.irisAvailable = true;
    this.shadersDisabledReason = '';
    this.shadersDisabled = false;
    this.shaderEnabled = Boolean(shaders.enabled);
    this.shaderInUse = Boolean(shaders.in_use);
    this.shaderPacks = Array.isArray(shaders.packs)
      ? shaders.packs.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      : [];
    const pack = (shaders.pack ?? '').replace(/\.zip$/i, '');
    this.shaderPack = pack;
    if (!pack) this.shaderInfo = 'shaderpacks 資料夾裡沒有光影包';
    else if (shaders.enabled && !shaders.in_use) this.shaderInfo = `光影包 ${pack} 載入失敗，請查看客戶端記錄`;
    else this.shaderInfo = `光影包：${pack}${shaders.in_use ? '（使用中）' : ''}`;
  }

  setTerrainLoaded(info: { timeMs: number; loadedChunks: number; quads: number }, parsed: { chunks: unknown[]; coloursKnown: boolean }) {
    this.terrainInfo = `錄影 ${(info.timeMs / 1000).toFixed(1)}s：顯示 ${parsed.chunks.length} / 已載入 ${info.loadedChunks} 個區塊，${(info.quads / 1000).toFixed(0)}k 個面`
      + (parsed.coloursKnown ? '' : '（此版本沒有方塊色表，以高度著色）');
  }

  setTerrainError(message: string) {
    this.terrainInfo = `地形載入失敗：${message}`;
  }

  resetTerrainInfo() {
    this.terrainInfo = '尚未載入地形';
  }
}
