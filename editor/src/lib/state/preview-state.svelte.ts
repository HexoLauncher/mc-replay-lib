import type { EditorBackend } from '../backend.js';
import type { PreviewStatus } from '../types.js';

export interface PreviewPollCallbacks {
  onShaderStatus: (online: boolean, shaders?: NonNullable<PreviewStatus['client']>['shaders']) => void;
  onInvalidate: () => void;
}

export class PreviewState {
  badge = $state({ kind: 'offline', text: 'Minecraft 未連線', title: 'Minecraft 預覽客戶端' });
  url = $state<string | null>(null);
  online = $state(false);
  starting = $state(false);
  quickModePending = $state(false);
  progress = $state<string | null>(null);
  hostHint = $state<string | null>(null);
  status = $state({
    text: '啟動 mc-replay-preview 實例並開啟 .mcpr 錄影後，這裡會顯示攝影機看到的真實遊戲畫面',
    kind: '',
  });

  readonly displayStatus = $derived.by(() => {
    if (
      this.url ||
      this.status.kind === 'starting' ||
      this.status.kind === 'busy' ||
      this.status.kind === 'ok'
    ) {
      return this.status;
    }
    if (this.hostHint) {
      return { text: this.hostHint, kind: '' };
    }
    return this.status;
  });

  #lastOnline: boolean | undefined = undefined;
  #lastIndexing = false;
  #interval: ReturnType<typeof setInterval> | null = null;
  #pollConfig: {
    backend: Pick<EditorBackend, 'previewStatus'>;
    signal: AbortSignal;
    callbacks: PreviewPollCallbacks;
  } | null = null;

  setImage(url: string | null) {
    this.url = url;
  }

  setStatus(text: string, kind = '') {
    this.status = { text, kind };
  }

  setHostHint(hint: string | null) {
    const trimmed = hint?.trim() || null;
    this.hostHint = trimmed;
  }

  applyPollResult(json: PreviewStatus, callbacks: PreviewPollCallbacks) {
    const client = json.client ?? {};
    const online = Boolean(json.online);
    const wasStarting = this.starting;
    if (json.starting && !online) {
      const version = client.minecraft ?? json.minecraft ?? '';
      const progressText = json.progress?.trim() || '預覽客戶端啟動中…';
      this.online = false;
      this.starting = true;
      this.quickModePending = false;
      this.progress = json.progress ?? null;
      this.badge = {
        kind: 'busy',
        text: version ? `Minecraft ${version} 啟動中…` : '預覽客戶端啟動中…',
        title: progressText,
      };
      this.setStatus(progressText, 'starting');
      callbacks.onShaderStatus(false, undefined);
      this.#lastOnline = false;
      this.#lastIndexing = false;
      return;
    }
    this.starting = false;
    this.progress = null;
    if (json.unsupported) {
      this.online = false;
      this.quickModePending = false;
      this.badge = {
        kind: 'offline',
        text: `Minecraft ${json.minecraft ?? ''} 無預覽客戶端`,
        title: this.hostHint ?? json.error ?? '',
      };
      if (wasStarting && !this.url) {
        this.setStatus(this.hostHint || json.error || '目前沒有對應版本的預覽客戶端', this.hostHint ? '' : 'error');
      }
      callbacks.onShaderStatus(false, undefined);
      if (this.#lastOnline !== false) callbacks.onInvalidate();
      this.#lastOnline = false;
      return;
    }
    this.online = online;
    const version = client.minecraft ?? json.minecraft ?? '';
    const mode = client.backend === 'flashback'
      ? 'Flashback'
      : (client.quick_mode ? '快速跳轉' : (client.quick_mode_pending ? '建立索引中' : '完整模式'));
    this.badge = {
      kind: online ? (client.ready ? 'online' : 'busy') : 'offline',
      text: online
        ? (client.replay_open ? `Minecraft ${version} · ${mode}` : `Minecraft ${version} 就緒`)
        : `Minecraft ${json.minecraft ?? ''} 未連線`,
      title: online
        ? `預覽客戶端 ${json.address} · ${client.fps ?? ''}`
        : (this.hostHint ?? `找不到預覽客戶端 ${json.address ?? ''}；請啟動 ${json.instance ?? 'mc-replay-preview'} 實例`),
    };
    if (wasStarting && !online && !this.url) {
      this.setStatus(
        this.hostHint ?? `找不到預覽客戶端 ${json.address ?? ''}；請啟動 ${json.instance ?? 'mc-replay-preview'} 實例`,
        this.hostHint ? '' : 'error',
      );
    }
    callbacks.onShaderStatus(online, client.shaders);
    const indexing = Boolean(online && client.quick_mode_pending);
    this.quickModePending = indexing;
    if (online !== this.#lastOnline || (this.#lastIndexing && !indexing)) callbacks.onInvalidate();
    this.#lastOnline = online;
    this.#lastIndexing = indexing;
  }

  applyPollError() {
    this.online = false;
    this.starting = false;
    this.quickModePending = false;
    this.progress = null;
    this.badge.kind = 'offline';
    this.badge.text = 'Minecraft 未連線';
  }

  async poll(
    backend: Pick<EditorBackend, 'previewStatus'>,
    signal: AbortSignal,
    callbacks: PreviewPollCallbacks,
  ) {
    try {
      const json = await backend.previewStatus(signal);
      signal.throwIfAborted();
      this.applyPollResult(json, callbacks);
    } catch {
      if (signal.aborted) return;
      this.applyPollError();
    }
  }

  pollNow() {
    if (!this.#pollConfig || this.#pollConfig.signal.aborted) return;
    const { backend, signal, callbacks } = this.#pollConfig;
    void this.poll(backend, signal, callbacks);
  }

  startPolling(
    backend: Pick<EditorBackend, 'previewStatus'>,
    signal: AbortSignal,
    callbacks: PreviewPollCallbacks,
    intervalMs = 4000,
  ) {
    this.stopPolling();
    this.#pollConfig = { backend, signal, callbacks };
    this.#interval = setInterval(() => void this.poll(backend, signal, callbacks), intervalMs);
    void this.poll(backend, signal, callbacks);
  }

  stopPolling() {
    if (this.#interval !== null) clearInterval(this.#interval);
    this.#interval = null;
    this.#pollConfig = null;
  }

  dispose() {
    this.stopPolling();
  }
}
