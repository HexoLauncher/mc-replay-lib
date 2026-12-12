<script lang="ts">
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import Video from '@lucide/svelte/icons/video';
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Badge, type BadgeVariant } from './ui/badge/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
  const preview = $derived(editor.preview);
  const body = $derived(preview.body);
  const chip = $derived(preview.chip);
  const caption = $derived(preview.caption);
  const exporting = $derived(editor.exportState.isRunning);
  const exportPct = $derived(Math.round(editor.exportState.progress * 100));
  const badgeVariant = $derived<BadgeVariant>(
    preview.badge.kind === 'online' ? 'online' : preview.badge.kind === 'busy' ? 'busy' : 'offline',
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
    <!-- The single state indicator of the preview client; it never spins, the panel body does. -->
    <Tip text={preview.badge.title} side="bottom">
      {#snippet children(props)}
        <Badge
          {...props}
          data-control="previewBadge"
          variant={badgeVariant}
          class={preview.badge.kind}
        >
          {preview.badge.text}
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
      hidden={!preview.url}
      src={preview.url ?? undefined}
      class="mcr:h-full mcr:w-full mcr:object-contain"
    >

    {#if body && !exporting}
      <div
        data-control="renderStatus"
        data-state={body.kind}
        role="status"
        class="camera-status mcr:flex mcr:max-w-[280px] mcr:flex-col mcr:items-center mcr:gap-1.5 mcr:px-3 mcr:text-center mcr:text-xs mcr:leading-relaxed"
      >
        {#if body.spinner}
          <LoaderCircle class="mcr:h-4 mcr:w-4 mcr:animate-spin mcr:text-primary" />
        {/if}
        <div class={body.kind === 'idle' ? 'mcr:text-muted-foreground' : 'mcr:font-medium mcr:text-foreground'}>{body.title}</div>
        {#if body.hint}
          <div class="mcr:text-[11px] mcr:text-muted-foreground">{body.hint}</div>
        {/if}
        {#if body.detail}
          <details class="mcr:w-full mcr:text-[11px] mcr:text-muted-foreground">
            <summary class="mcr:cursor-pointer mcr:select-none">詳細資訊</summary>
            <p class="mcr:mt-1 mcr:break-words mcr:text-left mcr:font-mono mcr:text-[10px]">{body.detail}</p>
          </details>
        {/if}
      </div>
    {:else if chip && !exporting}
      <Tip text={chip.detail || chip.text} side="left">
        {#snippet children(props)}
          <div
            {...props}
            data-control="renderStatus"
            data-state={chip.kind}
            role="status"
            class={`camera-status mcr:absolute mcr:right-2 mcr:top-2 mcr:inline-flex mcr:max-w-[85%] mcr:items-center mcr:gap-1.5 mcr:rounded-sm mcr:border mcr:px-2 mcr:py-1 mcr:text-[11px] mcr:backdrop-blur-sm ${
              chip.kind === 'error'
                ? 'mcr:border-destructive/60 mcr:bg-destructive/20 mcr:text-destructive'
                : chip.kind === 'starting'
                  ? 'mcr:border-[#785c2d] mcr:bg-[#46361c]/90 mcr:text-[#ffd98f]'
                  : 'mcr:border-border mcr:bg-popover/90 mcr:text-muted-foreground'
            }`}
          >
            {#if chip.spinner}
              <LoaderCircle class="mcr:h-3 mcr:w-3 mcr:shrink-0 mcr:animate-spin" />
            {:else if chip.kind === 'error'}
              <AlertTriangle class="mcr:h-3 mcr:w-3 mcr:shrink-0" />
            {/if}
            <span class="mcr:truncate">{chip.text}</span>
          </div>
        {/snippet}
      </Tip>
    {/if}

    {#if caption && !exporting}
      <Tip text={caption.detail || caption.text} side="top">
        {#snippet children(props)}
          <div
            {...props}
            data-control="renderCaption"
            class="camera-caption mcr:absolute mcr:bottom-1.5 mcr:left-2 mcr:rounded-sm mcr:bg-[#120d0f]/70 mcr:px-1.5 mcr:py-0.5 mcr:font-mono mcr:text-[11px] mcr:text-foreground"
          >
            {caption.text}
          </div>
        {/snippet}
      </Tip>
    {/if}

    {#if exporting}
      <div
        data-control="previewExportOverlay"
        class="mcr:absolute mcr:inset-0 mcr:flex mcr:flex-col mcr:items-center mcr:justify-center mcr:gap-2.5 mcr:bg-[#120d0f]/80 mcr:p-4 mcr:text-center mcr:backdrop-blur-[2px]"
      >
        <div class="mcr:text-xs mcr:font-semibold mcr:text-foreground">輸出影片中，預覽暫停</div>
        <div
          role="progressbar"
          aria-label="影片輸出進度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={exportPct}
          class="mcr:h-1 mcr:w-40 mcr:max-w-full mcr:overflow-hidden mcr:rounded-full mcr:bg-border"
        >
          <div class="mcr:h-full mcr:bg-primary mcr:transition-all mcr:duration-300" style={`width: ${Math.max(3, exportPct)}%`}></div>
        </div>
        <button
          type="button"
          class="mcr:cursor-pointer mcr:rounded-sm mcr:border mcr:border-border-strong mcr:bg-popover mcr:px-2.5 mcr:py-1 mcr:text-[11px] mcr:text-foreground mcr:hover:bg-card"
          onclick={() => { editor.exportState.dialogOpen = true; }}
        >
          查看輸出進度
        </button>
      </div>
    {/if}
  </div>
</section>
