import { clamp } from '../core/model.js';

export class Playback {
  playhead = $state(0);
  #playing = $state(false);
  autoKey = $state(false);
  #frameId: number | null = null;
  #startTime = 0;
  #startPlayhead = 0;

  constructor(private readonly getDuration: () => number) {}

  get playing() {
    return this.#playing;
  }

  seek(ms: number) {
    this.playhead = clamp(ms, 0, this.getDuration());
  }

  stop() {
    this.#playing = false;
    if (this.#frameId !== null) cancelAnimationFrame(this.#frameId);
    this.#frameId = null;
  }

  toggle(onFrame: () => void, onStop: () => void) {
    if (this.#playing) {
      this.stop();
      onStop();
      return;
    }
    if (this.playhead >= this.getDuration()) this.playhead = 0;
    this.#playing = true;
    this.#startPlayhead = this.playhead;
    this.#startTime = performance.now();

    const frame = (now: number) => {
      this.#frameId = null;
      if (!this.#playing) return;
      this.playhead = Math.min(this.getDuration(), this.#startPlayhead + now - this.#startTime);
      onFrame();
      if (!this.#playing) return;
      if (this.playhead >= this.getDuration()) {
        this.stop();
        onStop();
      } else {
        this.#frameId = requestAnimationFrame(frame);
      }
    };
    this.#frameId = requestAnimationFrame(frame);
  }
}
