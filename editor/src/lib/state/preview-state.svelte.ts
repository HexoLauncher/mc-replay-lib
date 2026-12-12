import type { EditorBackend } from '../backend.js';
import type { PreviewStatus } from '../types.js';

export interface PreviewPollCallbacks {
  onShaderStatus: (online: boolean, shaders?: NonNullable<PreviewStatus['client']>['shaders']) => void;
  onInvalidate: () => void;
}

export type PreviewBadgeKind = 'online' | 'busy' | 'offline';

/** Centred block shown in the camera panel while no frame is on screen. */
export interface PreviewBody {
  kind: 'starting' | 'requesting' | 'offline' | 'unsupported' | 'error' | 'idle';
  /** True when this block carries the one spinner of the panel. */
  spinner: boolean;
  title: string;
  /** What to do / what happens next. */
  hint?: string;
  /** Raw backend error, shown collapsed under "詳細資訊". */
  detail?: string;
}

/** Small corner chip shown over an older frame instead of a second text line. */
export interface PreviewChip {
  kind: 'starting' | 'offline' | 'error';
  spinner: boolean;
  text: string;
  /** Raw detail for the tooltip. */
  detail?: string;
}

const IDLE_HINT = '開啟錄影後，這裡會顯示攝影機畫面';

export class PreviewState {
  badge = $state<{ kind: PreviewBadgeKind; text: string; title: string }>({
    kind: 'offline',
    text: 'Minecraft · 未連線',
    title: 'Minecraft 預覽客戶端尚未連線；啟動後會自動連線。',
  });
  url = $state<string | null>(null);
  online = $state(false);
  starting = $state(false);
  unsupported = $state(false);
  quickModePending = $state(false);
  progress = $state<string | null>(null);
  hostHint = $state<string | null>(null);
  address = $state('');
  instance = $state('mc-replay-preview');
  backendError = $state<string | null>(null);
  version = $state('');
  /** Raw feed from the frame loader: `ok` text is the short caption, `detail` its tooltip. */
  status = $state<{ text: string; kind: string; detail?: string }>({ text: '', kind: '' });

  /** Panel body while no frame is on screen (null once an image is shown). */
  readonly body = $derived.by<PreviewBody | null>(() => {
    if (this.url) return null;
    if (this.starting) {
      return {
        kind: 'starting',
        spinner: true,
        title: this.progress?.trim() || this.status.text || '預覽客戶端啟動中…',
        hint: '啟動完成後會自動顯示畫面，不需要手動操作',
      };
    }
    if (this.unsupported) {
      return {
        kind: 'unsupported',
        spinner: false,
        title: '這個版本沒有預覽客戶端',
        hint: this.hostHint ?? '錄影仍可編輯與輸出路徑，只是不會顯示遊戲畫面',
        detail: this.backendError ?? undefined,
      };
    }
    if (!this.online) {
      return {
        kind: 'offline',
        spinner: false,
        title: '尚未連線到 Minecraft 預覽客戶端',
        hint: this.hostHint ?? `請啟動 ${this.instance} 實例，連線後會自動顯示畫面`,
        detail: this.status.kind === 'error' ? this.status.text : undefined,
      };
    }
    if (this.status.kind === 'busy') {
      return { kind: 'requesting', spinner: true, title: '正在取得預覽畫面…' };
    }
    if (this.status.kind === 'error') {
      return { kind: 'error', spinner: false, title: '無法取得預覽畫面', detail: this.status.text };
    }
    return { kind: 'idle', spinner: false, title: this.hostHint ?? IDLE_HINT };
  });

  /** Corner chip over an older frame; the body above is used when there is no frame. */
  readonly chip = $derived.by<PreviewChip | null>(() => {
    if (!this.url) return null;
    if (this.starting) {
      return { kind: 'starting', spinner: true, text: this.progress?.trim() || '預覽客戶端啟動中…' };
    }
    if (!this.online) {
      return { kind: 'offline', spinner: false, text: '預覽已中斷，顯示的是舊畫面', detail: this.status.kind === 'error' ? this.status.text : undefined };
    }
    if (this.status.kind === 'error') {
      return { kind: 'error', spinner: false, text: '無法更新畫面', detail: this.status.text };
    }
    return null;
  });

  /** Frame caption ("錄影 6.20s") with resolution/timing as tooltip, only while a fresh frame is shown. */
  readonly caption = $derived.by<{ text: string; detail: string } | null>(() => {
    if (!this.url || this.status.kind !== 'ok') return null;
    return { text: this.status.text, detail: this.status.detail ?? '' };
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

  setStatus(text: string, kind = '', detail?: string) {
    this.status = { text, kind, detail };
  }

  setHostHint(hint: string | null) {
    const trimmed = hint?.trim() || null;
    this.hostHint = trimmed;
  }

  applyPollResult(json: PreviewStatus, callbacks: PreviewPollCallbacks) {
    const client = json.client ?? {};
    const online = Boolean(json.online);
    const wasStarting = this.starting;
    const version = client.minecraft ?? json.minecraft ?? '';
    if (version) this.version = version;
    const mc = this.version ? `Minecraft ${this.version}` : 'Minecraft';
    this.address = json.address ?? this.address;
    this.instance = json.instance ?? this.instance;
    this.backendError = json.error ?? null;
    if (json.starting && !online) {
      const progressText = json.progress?.trim() || '預覽客戶端啟動中…';
      this.online = false;
      this.starting = true;
      this.unsupported = false;
      this.quickModePending = false;
      this.progress = json.progress ?? null;
      this.badge = {
        kind: 'busy',
        text: `${mc} · 啟動中`,
        title: `正在啟動預覽客戶端${this.address ? `（${this.address}）` : ''}，完成後會自動連線；進度顯示在攝影機畫面中。`,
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
      this.unsupported = true;
      this.quickModePending = false;
      this.badge = {
        kind: 'offline',
        text: `${mc} · 無預覽客戶端`,
        title: this.hostHint ?? json.error ?? '這個 Minecraft 版本沒有對應的預覽客戶端。',
      };
      if (wasStarting && !this.url) {
        this.setStatus(this.hostHint || json.error || '目前沒有對應版本的預覽客戶端', this.hostHint ? '' : 'error');
      }
      callbacks.onShaderStatus(false, undefined);
      if (this.#lastOnline !== false) callbacks.onInvalidate();
      this.#lastOnline = false;
      return;
    }
    this.unsupported = false;
    this.online = online;
    const indexing = Boolean(online && client.quick_mode_pending);
    const ready = Boolean(client.ready);
    const word = !online ? '未連線' : indexing ? '建立索引中' : ready ? '就緒' : '準備中';
    const kind: PreviewBadgeKind = !online ? 'offline' : indexing || !ready ? 'busy' : 'online';
    const details = [
      client.backend === 'flashback' ? 'Flashback' : client.backend ? 'Replay Mod' : '',
      client.fps ? `${client.fps} fps` : '',
    ].filter(Boolean).join(' · ');
    this.badge = {
      kind,
      text: `${mc} · ${word}`,
      title: !online
        ? (this.hostHint ?? `找不到預覽客戶端${this.address ? `（${this.address}）` : ''}；請啟動 ${this.instance} 實例，啟動後會自動連線。`)
        : indexing
          ? 'Replay Mod 正在建立快速跳轉索引：可以直接輸出；即時預覽在索引完成後才會更新。'
          : `預覽客戶端已連線${this.address ? `（${this.address}）` : ''}，攝影機畫面由 Minecraft 即時算繪${details ? `。${details}` : '。'}`,
    };
    if (wasStarting && !online && !this.url) {
      this.setStatus(
        this.hostHint ?? `找不到預覽客戶端 ${json.address ?? ''}；請啟動 ${json.instance ?? 'mc-replay-preview'} 實例`,
        this.hostHint ? '' : 'error',
      );
    }
    callbacks.onShaderStatus(online, client.shaders);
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
    this.badge.text = `${this.version ? `Minecraft ${this.version}` : 'Minecraft'} · 未連線`;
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
