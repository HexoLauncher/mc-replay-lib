import { getEditor } from '../../state/editor-view.svelte.js';

export function getPortalTarget(): HTMLElement | undefined {
  try {
    return getEditor()?.portalTarget;
  } catch {
    return undefined;
  }
}
