<script lang="ts">
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Badge } from './ui/badge/index.js';
  import Kbd from './ui/kbd.svelte';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
  const online = $derived(editor.replayData.backendBadge.online);
</script>

<footer class="statusbar mcr:flex mcr:h-6 mcr:items-center mcr:gap-3 mcr:border-t mcr:border-border mcr:bg-background mcr:px-2.5 mcr:text-[11px] mcr:text-muted-foreground">
  <span class="hints mcr:flex mcr:items-center mcr:gap-2.5 mcr:whitespace-nowrap">
    <span class="mcr:inline-flex mcr:items-center mcr:gap-1"><Kbd class="mcr:text-foreground">MMB</Kbd> 環繞</span>
    <span class="mcr:inline-flex mcr:items-center mcr:gap-1"><Kbd class="mcr:text-foreground">Shift MMB</Kbd> 平移</span>
    <span class="mcr:inline-flex mcr:items-center mcr:gap-1"><Kbd class="mcr:text-foreground">G</Kbd> 移動</span>
    <span class="mcr:inline-flex mcr:items-center mcr:gap-1"><Kbd class="mcr:text-foreground">R</Kbd> 旋轉</span>
    <span class="mcr:inline-flex mcr:items-center mcr:gap-1"><Kbd class="mcr:text-foreground">I</Kbd> 插入影格</span>
    <span class="mcr:inline-flex mcr:items-center mcr:gap-1"><Kbd class="mcr:text-foreground">Z</Kbd> 著色</span>
    <span class="mcr:inline-flex mcr:items-center mcr:gap-1"><Kbd class="mcr:text-foreground">Space</Kbd> 播放</span>
  </span>
  <span data-control="status" class="status-text mcr:min-w-0 mcr:flex-1 mcr:truncate mcr:text-right mcr:text-foreground">
    {editor.status}
  </span>
  <Tip text="本機 Rust 後端" side="top">
    {#snippet children(props)}
      <Badge
        {...props}
        data-control="backendBadge"
        variant={online ? 'online' : 'offline'}
        class={online ? 'online' : 'offline'}
      >
        {editor.replayData.backendBadge.text}
      </Badge>
    {/snippet}
  </Tip>
</footer>
