export type StatusKind = 'info' | 'error';

/** Info messages fade after this long; errors stay until the next message or a click. */
export const INFO_MESSAGE_MS = 6000;

const ERROR_PATTERN = /失敗|無法|錯誤|請先|不支援|找不到|讀不到|尚未載入|至少需要|必須|不能/;

/** Messages describing a failure or a blocked action are errors; everything else is info. */
export function classifyStatusMessage(text: string): StatusKind {
  return ERROR_PATTERN.test(text) ? 'error' : 'info';
}

/**
 * Transient status line for the status bar: one message at a time (info fades,
 * error sticks) plus a set of pending long-running operations that show one spinner.
 */
export class StatusState {
  message = $state('');
  kind = $state<StatusKind>('info');
  #operations = $state.raw<{ id: number; text: string }[]>([]);
  #nextId = 1;
  #timer: ReturnType<typeof setTimeout> | null = null;

  /** Text of the newest pending operation, or null when nothing is running. */
  readonly busy = $derived(this.#operations.at(-1)?.text ?? null);

  post(text: string, kind: StatusKind = classifyStatusMessage(text)) {
    this.#clearTimer();
    this.message = text;
    this.kind = kind;
    if (text && kind === 'info') {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.message = '';
      }, INFO_MESSAGE_MS);
    }
  }

  /** Clears the current message (e.g. on a click on the status line). */
  dismiss() {
    this.#clearTimer();
    this.message = '';
    this.kind = 'info';
  }

  /** Marks a long-running operation as pending; call the returned function when it settles. */
  begin(text: string): () => void {
    const id = this.#nextId++;
    this.dismiss();
    this.#operations = [...this.#operations, { id, text }];
    return () => {
      this.#operations = this.#operations.filter(op => op.id !== id);
    };
  }

  dispose() {
    this.#clearTimer();
  }

  #clearTimer() {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
