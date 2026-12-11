import { editorStorage } from './editor-storage.js';

export const splitters = {
  'right-w': { min: 260, max: 720, axis: 'x', sign: -1, target: '.area-right' },
  'tl-h': { min: 64, max: 420, axis: 'y', sign: -1, target: '.area-timeline' },
  'graph-h': { min: 80, max: 640, axis: 'y', sign: -1, target: '.area-graph' },
  'preview-h': { min: 110, max: 560, axis: 'y', sign: 1, target: '.area-camera' },
};

/**
 * @param {() => HTMLDivElement} getRoot
 * @param {() => HTMLDivElement} getLayout
 * @param {() => string | undefined} getStorageKey
 */
export function createLayout(getRoot, getLayout, getStorageKey) {
  let values = {};
  let finish;
  const storage = () => editorStorage(getRoot(), getStorageKey(), 'mcReplay.layout.v1');

  return {
    restore() {
      values = storage().read();
      for (const name of Object.keys(splitters)) {
        if (Number.isFinite(values[name])) getLayout().style.setProperty(`--${name}`, `${values[name]}px`);
      }
    },
    /** @param {keyof typeof splitters} name @param {PointerEvent} event */
    start(name, event) {
      if (event.button !== 0) return;
      const root = getRoot();
      const layout = getLayout();
      const { min, max, axis, sign, target } = splitters[name];
      const region = layout.querySelector(target);
      if (!region || !(event.currentTarget instanceof HTMLElement)) return;
      finish?.(false);
      event.preventDefault();
      const handle = event.currentTarget;
      const pointer = event.pointerId;
      const rect = region.getBoundingClientRect();
      const horizontal = axis === 'x';
      const start = horizontal ? rect.width : rect.height;
      const position = horizontal ? event.clientX : event.clientY;
      const cursor = horizontal ? 'resizing-x' : 'resizing-y';
      const listeners = new AbortController();
      handle.setPointerCapture(pointer);
      root.classList.add(cursor);
      finish = persist => {
        listeners.abort();
        if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
        root.classList.remove(cursor);
        finish = undefined;
        const size = parseFloat(layout.style.getPropertyValue(`--${name}`));
        if (persist && Number.isFinite(size)) {
          values[name] = size;
          storage().write(values);
        }
      };
      handle.addEventListener('pointermove', move => {
        if (move.pointerId !== pointer) return;
        const delta = (horizontal ? move.clientX : move.clientY) - position;
        const size = Math.round(Math.min(max, Math.max(min, start + sign * delta)));
        layout.style.setProperty(`--${name}`, `${size}px`);
      }, { signal: listeners.signal });
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
        handle.addEventListener(type, end => {
          if (end.pointerId === pointer) finish?.(true);
        }, { signal: listeners.signal });
      }
    },
    /** @param {keyof typeof splitters} name */
    reset(name) {
      getLayout().style.removeProperty(`--${name}`);
      delete values[name];
      storage().write(values);
    },
    dispose() { finish?.(false); },
  };
}
