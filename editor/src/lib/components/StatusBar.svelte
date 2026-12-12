<script lang="ts">
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import CheckCircle2 from '@lucide/svelte/icons/check-circle-2';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Badge } from './ui/badge/index.js';
  import Kbd from './ui/kbd.svelte';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
  const online = $derived(editor.replayData.backendBadge.online);
  const exp = $derived(editor.exportState);
  const showExportChip = $derived(
    exp.isRunning
    || exp.job.state === 'done'
    || exp.job.state === 'failed'
    || exp.job.state === 'cancelled',
  );
  const exportPct = $derived(Math.round(exp.progress * 100));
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
  {#if showExportChip}
    <Tip text="點擊重新開啟影片輸出視窗" side="top">
      {#snippet children(props)}
        <button
          {...props}
          type="button"
          data-control="exportStatusBadge"
          class={`mcr:inline-flex mcr:h-4 mcr:cursor-pointer mcr:items-center mcr:gap-1 mcr:rounded-full mcr:border mcr:px-2 mcr:font-mono mcr:text-[10px] mcr:font-medium mcr:transition-colors ${
            exp.isRunning
              ? 'mcr:border-primary/60 mcr:bg-primary-soft mcr:text-primary'
              : exp.job.state === 'done'
                ? 'mcr:border-success/60 mcr:bg-success/15 mcr:text-success'
                : exp.job.state === 'failed'
                  ? 'mcr:border-destructive/60 mcr:bg-destructive/15 mcr:text-destructive'
                  : 'mcr:border-border mcr:bg-muted mcr:text-muted-foreground'
          }`}
          onclick={() => { editor.exportState.dialogOpen = true; }}
        >
          {#if exp.isRunning}
            <LoaderCircle class="mcr:h-2.5 mcr:w-2.5 mcr:animate-spin" />
            <span>輸出中 {exp.job.frame}/{exp.job.frames || '…'} ({exportPct}%)</span>
          {:else if exp.job.state === 'done'}
            <CheckCircle2 class="mcr:h-2.5 mcr:w-2.5" />
            <span>輸出完成</span>
          {:else if exp.job.state === 'failed'}
            <AlertTriangle class="mcr:h-2.5 mcr:w-2.5" />
            <span>輸出失敗</span>
          {:else}
            <span>已取消輸出</span>
          {/if}
        </button>
      {/snippet}
    </Tip>
  {/if}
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
