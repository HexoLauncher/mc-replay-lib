<script lang="ts">
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import Video from '@lucide/svelte/icons/video';
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Badge, type BadgeVariant } from './ui/badge/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
  const badgeVariant = $derived<BadgeVariant>(
    editor.preview.badge.kind === 'online'
      ? 'online'
      : editor.preview.badge.kind === 'busy'
        ? 'busy'
        : 'offline',
  );
</script>

<section class="area area-camera mcr:flex mcr:min-h-0 mcr:min-w-0 mcr:flex-col mcr:overflow-hidden mcr:rounded-sm mcr:border mcr:border-border mcr:bg-card">
  <div class="area-header mcr:flex mcr:h-8 mcr:shrink-0 mcr:items-center mcr:gap-2 mcr:border-b mcr:border-border mcr:bg-popover mcr:px-2.5">
    <Tip text="攝影機預覽">
      {#snippet children(props)}
        <span {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5 mcr:text-xs mcr:font-semibold mcr:text-foreground">
          <Video class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
          <span>攝影機</span>
        </span>
      {/snippet}
    </Tip>
    <span class="mcr:flex-1"></span>
    <Tip text={editor.preview.badge.title || 'Minecraft 預覽客戶端'}>
      {#snippet children(props)}
        <Badge
          {...props}
          data-control="previewBadge"
          variant={badgeVariant}
          class={editor.preview.badge.kind}
        >
          {#if editor.preview.starting}
            <LoaderCircle class="mcr:h-3 mcr:w-3 mcr:animate-spin" />
          {/if}
          {editor.preview.badge.text}
        </Badge>
      {/snippet}
    </Tip>
  </div>
  <div class="area-body camera-stage mcr:relative mcr:flex mcr:min-h-0 mcr:flex-1 mcr:items-center mcr:justify-center mcr:overflow-hidden mcr:bg-row">
    <img
      data-control="livePreview"
      width="800"
      height="450"
      alt="Minecraft 客戶端算繪的攝影機畫面"
      hidden={!editor.preview.url}
      src={editor.preview.url ?? undefined}
      class="mcr:h-full mcr:w-full mcr:object-contain"
    >
    {#if editor.exportState.isRunning}
      <div
        data-control="previewExportOverlay"
        class="mcr:absolute mcr:inset-0 mcr:flex mcr:flex-col mcr:items-center mcr:justify-center mcr:gap-2 mcr:bg-[#120d0f]/75 mcr:p-3 mcr:text-center mcr:backdrop-blur-[2px]"
      >
        <LoaderCircle class="mcr:h-5 mcr:w-5 mcr:animate-spin mcr:text-primary" />
        <div class="mcr:text-xs mcr:font-semibold mcr:text-foreground">
          {editor.exportState.phaseLabel}
        </div>
        <div class="mcr:font-mono mcr:text-[11px] mcr:text-muted-foreground">
          影格 {editor.exportState.job.frame} / {editor.exportState.job.frames || '…'}
        </div>
        <button
          type="button"
          class="mcr:mt-0.5 mcr:cursor-pointer mcr:rounded-sm mcr:border mcr:border-border-strong mcr:bg-popover mcr:px-2.5 mcr:py-1 mcr:text-[11px] mcr:text-foreground mcr:hover:bg-card"
          onclick={() => { editor.exportState.dialogOpen = true; }}
        >
          查看輸出進度
        </button>
      </div>
    {/if}
    <div
      data-control="renderStatus"
      class={`camera-status mcr:pointer-events-none mcr:text-xs ${
        editor.preview.url
          ? 'mcr:absolute mcr:inset-x-0 mcr:bottom-0 mcr:truncate mcr:bg-gradient-to-t mcr:from-[#120d0f]/80 mcr:to-transparent mcr:px-2.5 mcr:pb-1.5 mcr:pt-4 mcr:text-left mcr:text-foreground'
          : 'mcr:max-w-[260px] mcr:px-3 mcr:text-center mcr:leading-relaxed mcr:text-muted-foreground'
      } ${editor.preview.displayStatus.kind === 'error' ? 'mcr:text-destructive' : ''}`}
      role="status"
      data-state={editor.preview.displayStatus.kind}
    >
      {#if editor.preview.displayStatus.kind === 'starting' && !editor.preview.url}
        <span class="mcr:inline-flex mcr:items-center mcr:justify-center mcr:gap-1.5">
          <LoaderCircle class="mcr:h-3.5 mcr:w-3.5 mcr:shrink-0 mcr:animate-spin" />
          <span>{editor.preview.displayStatus.text}</span>
        </span>
      {:else}
        {editor.preview.displayStatus.text}
      {/if}
    </div>
  </div>
</section>
