import type { EditorBackend } from './backend.js';
import type { CameraTrack } from './types.js';

export interface ReplayEditorProps {
  backend: EditorBackend;
  recordingPath?: string;
  storageKey?: string;
  autofocus?: boolean;
  /** Optional host-supplied status hint shown in the camera preview stage when managed externally. */
  previewHint?: string | null;
  onStatus?: (message: string) => void;
  onTrackChange?: (track: CameraTrack) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onClose?: () => void;
}

export { default as ReplayEditor } from './components/ReplayEditor.svelte';
export { createHttpBackend, defaultDemoTrack } from './backend.js';
export type { EditorBackend } from './backend.js';
export type * from './types.js';
