/**
 * Binds instance-scoped keyboard shortcuts and blur/focusout interaction cleanup.
 *
 * @param {{
 *   root: HTMLElement,
 *   view: import('./editor-view.svelte.js').EditorView,
 *   viewport: any,
 *   editors2d: any,
 *   recordings: ReturnType<import('./recording-actions.js').createRecordingActions>,
 *   signal: AbortSignal,
 * }} context
 */
export function bindEditorShortcuts({ root, view, viewport, editors2d, recordings, signal }) {
  const listen = (node, type, handler) => node.addEventListener(type, handler, { signal });

  listen(root, 'keydown', event => {
    if (
      event.defaultPrevented ||
      !root.contains(event.target) ||
      event.target.closest('input,select,textarea,[contenteditable]:not([contenteditable="false"])') ||
      view.pathDialogOpen ||
      view.archiveDialogOpen ||
      view.exportState.dialogOpen ||
      root.querySelector('dialog[open], [role="dialog"]')
    ) return;
    if (viewport.getViewState().modalText) { viewport.handleKeyDown(event); return; }
    if (editors2d.modalActive()) { editors2d.handleKeyDown(event); return; }
    if (event.target === view.refs.viewport3d || root.querySelector('.viewport-wrap:hover')) viewport.handleKeyDown(event);
    else editors2d.handleKeyDown(event);
    if (event.defaultPrevented) return;

    if (event.code === 'Space') { event.preventDefault(); view.togglePlayback(); }
    else if (event.key === 'Delete') { event.preventDefault(); view.deleteActiveSelection(); }
    else if (event.ctrlKey && event.key.toLowerCase() === 'z') { event.preventDefault(); view.undo(); }
    else if (event.ctrlKey && event.key.toLowerCase() === 'y') { event.preventDefault(); view.redo(); }
    else if (event.ctrlKey && event.key.toLowerCase() === 's') { event.preventDefault(); void recordings.saveTrack(); }
    else if (event.ctrlKey && event.key.toLowerCase() === 'd') { event.preventDefault(); view.duplicateSelectedKey(); }
    else if (event.key === '[') { event.preventDefault(); view.stepSelectedKey(-1); }
    else if (event.key === ']') { event.preventDefault(); view.stepSelectedKey(1); }
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      view.nudgePlayhead((event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 1000 : 50));
    }
  });

  listen(root, 'keyup', event => viewport.handleKeyUp(event));
  listen(root, 'focusout', event => {
    if (event.relatedTarget && root.contains(event.relatedTarget)) return;
    viewport.clearInteraction();
    editors2d.clearInteraction();
  });
  listen(root.ownerDocument.defaultView, 'blur', () => {
    viewport.clearInteraction();
    editors2d.clearInteraction();
  });
}
