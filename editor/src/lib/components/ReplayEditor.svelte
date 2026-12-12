<script lang="ts">
  import { onMount } from 'svelte';
  import type { ReplayEditorProps } from '../index.js';
  import { createEditor } from '../state/editor-controller.svelte.js';
  import { provideEditor } from '../state/editor-view.svelte.js';
  import { createLayout } from '../state/editor-layout.js';
  import '../styles/theme.css';
  import { TooltipProvider } from './ui/tooltip/index.js';
  import TopBar from './TopBar.svelte';
  import Viewport3D from './Viewport3D.svelte';
  import PreviewArea from './PreviewArea.svelte';
  import PropertiesPanel from './PropertiesPanel.svelte';
  import Timeline from './Timeline.svelte';
  import GraphEditor from './GraphEditor.svelte';
  import StatusBar from './StatusBar.svelte';
  import OpenPathDialog from './OpenPathDialog.svelte';
  import ArchiveDialog from './ArchiveDialog.svelte';
  import RenderDialog from './RenderDialog.svelte';
  import SplitHandle from './SplitHandle.svelte';

  let { backend, recordingPath, storageKey, autofocus = true, previewHint = null, onStatus, onTrackChange, onDirtyChange }: ReplayEditorProps = $props();
  const id = $props.id();
  const editor = provideEditor(id, track => onTrackChange?.(track), dirty => onDirtyChange?.(dirty));
  $effect(() => {
    editor.preview.setHostHint(previewHint ?? null);
  });
  let root: HTMLDivElement;
  let layout: HTMLDivElement;
  const sizes = createLayout(() => root, () => layout, () => storageKey);

  onMount(() => {
    const instance = createEditor(root, editor, backend, { recordingPath, storageKey, onStatus: (message: string) => onStatus?.(message) });
    sizes.restore();
    instance.start();
    if (autofocus) root.focus({ preventScroll: true });
    return () => {
      instance.dispose();
      sizes.dispose();
    };
  });
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div class="mcr-editor" role="application" aria-label="MC Replay · 攝影機編輯器" tabindex="0" bind:this={root}>
  <TooltipProvider delayDuration={350}>
    <div class="app" bind:this={layout}>
      <TopBar />
      <Viewport3D />
      <SplitHandle name="right-w" layout={sizes} />
      <div class="area-right">
        <PreviewArea />
        <SplitHandle name="preview-h" layout={sizes} />
        <PropertiesPanel />
      </div>
      <SplitHandle name="tl-h" layout={sizes} />
      <Timeline />
      <SplitHandle name="graph-h" layout={sizes} />
      <GraphEditor />
      <StatusBar />
    </div>
    <OpenPathDialog />
    <ArchiveDialog />
    <RenderDialog />
  </TooltipProvider>
  <a href="#download" hidden aria-hidden="true" bind:this={editor.refs.downloadLink}></a>
  <div class="mcr-portal-root" bind:this={editor.portalTarget}></div>
</div>
