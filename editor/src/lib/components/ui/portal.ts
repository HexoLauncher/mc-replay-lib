import { getEditor, type EditorView } from '../../state/editor-view.svelte.js';

export function getEditorOptional(): EditorView | undefined {
  try {
    return getEditor();
  } catch {
    return undefined;
  }
}

export function getPortalTarget(): HTMLElement | undefined {
  return getEditorOptional()?.portalTarget;
}
