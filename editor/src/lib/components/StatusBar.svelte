<script lang="ts">
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import CheckCircle2 from '@lucide/svelte/icons/check-circle-2';
  import FolderOpen from '@lucide/svelte/icons/folder-open';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Badge } from './ui/badge/index.js';
  import Kbd from './ui/kbd.svelte';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
  const line = $derived(editor.statusLine);
  const exp = $derived(editor.exportState);
  const exportPct = $derived(Math.round(exp.progress * 100));
  const hasContent = $derived(Boolean(line.busy || line.message));
  const shortcuts = [
    ['MMB', '環繞'],
    ['Shift MMB', '平移'],
    ['G', '移動'],
    ['R', '旋轉'],
    ['I', '插入影格'],
    ['Z', '著色'],
    ['Space', '播放'],
  ] as const;
</script>

<footer data-backend={editor.replayData.backendState} class="statusbar mcr:flex mcr:h-6 mcr:items-center mcr:gap-3 mcr:border-t mcr:border-border mcr:bg-background mcr:px-2.5 mcr:text-[11px] mcr:text-muted-foreground">
  {#if !hasContent}
    <span class="hints mcr:pointer-events-none mcr:flex mcr:items-center mcr:gap-2.5 mcr:whitespace-nowrap mcr:opacity-60">
      {#each shortcuts as [key, label] (key)}
        <span class="mcr:inline-flex mcr:items-center mcr:gap-1"><Kbd>{key}</Kbd> {label}</span>
      {/each}
    </span>
  {/if}
  <!-- One slot: pending operation (spinner) > message > idle shortcut strip. -->
  <button
    type="button"
    data-control="status"
    data-kind={line.busy ? 'busy' : line.message ? line.kind : 'idle'}
    tabindex="-1"
    class={`status-text mcr:flex mcr:h-full mcr:min-w-0 mcr:flex-1 mcr:cursor-default mcr:items-center mcr:gap-1.5 mcr:border-0 mcr:bg-transparent mcr:p-0 mcr:text-left mcr:text-[11px] ${
      line.kind === 'error' && !line.busy ? 'mcr:text-destructive' : 'mcr:text-foreground'
    }`}
    aria-live="polite"
    onclick={() => line.dismiss()}
  >
    {#if line.busy}
      <LoaderCircle class="mcr:h-3 mcr:w-3 mcr:shrink-0 mcr:animate-spin mcr:text-primary" />
      <span class="mcr:truncate">{line.busy}</span>
    {:else if line.message}
      {#if line.kind === 'error'}
        <AlertTriangle class="mcr:h-3 mcr:w-3 mcr:shrink-0" />
      {/if}
      <span class="mcr:truncate">{line.message}</span>
    {/if}
  </button>
  {#if exp.showStatusChip}
    <div class="mcr:inline-flex mcr:items-center mcr:gap-1">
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
              {#if !exp.dialogOpen}
                <LoaderCircle class="mcr:h-2.5 mcr:w-2.5 mcr:animate-spin" />
              {/if}
              <span>輸出中{exp.stepTotal > 1 ? ` ${Math.max(1, exp.stepIndex)}/${exp.stepTotal}` : ''} {exp.job.frame}/{exp.job.frames || '…'} ({exportPct}%)</span>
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
      {#if exp.job.state === 'done' && editor.canRevealPath && exp.primaryOutput}
        <Tip text="在檔案總管開啟輸出檔案" side="top">
          {#snippet children(props)}
            <button
              {...props}
              type="button"
              data-control="exportStatusRevealBtn"
              class="mcr:inline-flex mcr:h-4 mcr:cursor-pointer mcr:items-center mcr:gap-1 mcr:rounded-full mcr:border mcr:border-border mcr:bg-muted mcr:px-2 mcr:text-[10px] mcr:font-medium mcr:text-foreground mcr:transition-colors hover:mcr:bg-accent"
              onclick={() => { if (exp.primaryOutput) void editor.revealPath(exp.primaryOutput); }}
            >
              <FolderOpen class="mcr:h-2.5 mcr:w-2.5 mcr:text-muted-foreground" />
              <span>開啟資料夾</span>
            </button>
          {/snippet}
        </Tip>
      {/if}
    </div>
  {/if}
  {#if editor.replayData.backendOffline}
    <Tip text="找不到本機解析服務（mc-replay-editor），無法開啟錄影或輸出；請先啟動它" side="top">
      {#snippet children(props)}
        <Badge {...props} data-control="backendBadge" variant="danger" class="offline">
          {editor.replayData.backendBadge.text}
        </Badge>
      {/snippet}
    </Tip>
  {/if}
</footer>
