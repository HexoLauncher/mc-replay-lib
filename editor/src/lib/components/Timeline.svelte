<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Maximize2 from '@lucide/svelte/icons/maximize-2';
  import SkipBack from '@lucide/svelte/icons/skip-back';
  import SkipForward from '@lucide/svelte/icons/skip-forward';
  import StepBack from '@lucide/svelte/icons/step-back';
  import StepForward from '@lucide/svelte/icons/step-forward';
  import { hasActiveMask } from '../core/mask.js';
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Button } from './ui/button/index.js';
  import { Checkbox } from './ui/checkbox/index.js';
  import { Label } from './ui/label/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();

  const maskLaneSummary = $derived.by(() => {
    editor.maskDocument.revision;
    const s = editor.maskDocument.schedule;
    const boxes = s.boxes;
    const blocks = s.blocks;
    const hasBlocks = s.block_mode !== 'off' && blocks.length > 0;
    const blockPart = hasBlocks ? `${s.block_mode === 'blacklist' ? '黑名單' : '白名單'} ${blocks.length} 種` : '';
    const boxModeLabel = s.mode === 'blacklist' ? '隱藏內部' : s.mode === 'whitelist' ? '僅顯示內部' : '不限範圍';

    if (!boxes.length && !hasBlocks) return '無遮罩';
    if (!boxes.length && hasBlocks) return `全界 · ${blockPart}`;
    if (boxes.length && !hasBlocks) return `${boxes.length} 盒 · ${boxModeLabel}`;
    if (s.mode === 'off') return `全界 · ${blockPart}`;
    if (!hasActiveMask(s)) return `${boxes.length} 盒 · 未啟用`;
    return `${boxes.length} 盒 · ${blockPart}`;
  });
</script>

<section class="area area-timeline mcr:flex mcr:min-h-0 mcr:min-w-0 mcr:flex-col mcr:overflow-hidden mcr:border mcr:border-border mcr:bg-card">
  <div class="area-header mcr:flex mcr:h-7 mcr:shrink-0 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border mcr:bg-popover mcr:px-2">
    <span class="mcr:px-1 mcr:text-xs mcr:font-medium mcr:text-foreground mcr:whitespace-nowrap">時間軸</span>

    <Tip text="自動插入關鍵影格（Auto Keying）">
      {#snippet children(props)}
        <Button
          {...props}
          data-control="autoKeyBtn"
          variant={editor.timeline.autoKey ? 'primary' : 'secondary'}
          size="icon"
          aria-label="自動插入關鍵影格"
          aria-pressed={editor.timeline.autoKey}
          class={editor.timeline.autoKey ? 'autokey active mcr:h-6 mcr:w-6' : 'autokey mcr:h-6 mcr:w-6'}
          onclick={() => editor.toggleAutoKey()}
        >
          <span
            class={`mcr:h-2 mcr:w-2 mcr:rounded-full ${
              editor.timeline.autoKey ? 'mcr:bg-primary-foreground' : 'mcr:bg-primary'
            }`}
          ></span>
        </Button>
      {/snippet}
    </Tip>

    <div class="mcr:inline-flex mcr:items-center mcr:gap-0.5 mcr:rounded-sm mcr:border mcr:border-border-strong/50 mcr:bg-input mcr:p-[2px]">
      <Tip text="跳到開頭" shortcut="Shift ←">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="tlStart"
            variant="ghost"
            size="icon"
            aria-label="跳到開頭"
            class="mcr:h-5 mcr:w-6"
            onclick={() => editor.jumpToStart()}
          >
            <SkipBack class="mcr:h-3.5 mcr:w-3.5" />
          </Button>
        {/snippet}
      </Tip>
      <Tip text="上一個關鍵影格" shortcut="[">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="tlPrevKey"
            variant="ghost"
            size="icon"
            aria-label="上一個關鍵影格"
            class="mcr:h-5 mcr:w-6"
            onclick={() => editor.jumpToPrevKey()}
          >
            <StepBack class="mcr:h-3.5 mcr:w-3.5" />
          </Button>
        {/snippet}
      </Tip>
      <Tip text="播放 / 暫停" shortcut="Space">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="play"
            variant={editor.timeline.playing ? 'active' : 'secondary'}
            size="xs"
            aria-label={editor.timeline.playing ? '暫停' : '播放'}
            class="play mcr:h-5 mcr:min-w-7 mcr:px-2 mcr:text-[11px] mcr:leading-none"
            onclick={() => editor.togglePlayback()}
          >
            {editor.timeline.playing ? 'Ⅱ' : '▶'}
          </Button>
        {/snippet}
      </Tip>
      <Tip text="下一個關鍵影格" shortcut="]">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="tlNextKey"
            variant="ghost"
            size="icon"
            aria-label="下一個關鍵影格"
            class="mcr:h-5 mcr:w-6"
            onclick={() => editor.jumpToNextKey()}
          >
            <StepForward class="mcr:h-3.5 mcr:w-3.5" />
          </Button>
        {/snippet}
      </Tip>
      <Tip text="跳到結尾">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="tlEnd"
            variant="ghost"
            size="icon"
            aria-label="跳到結尾"
            class="mcr:h-5 mcr:w-6"
            onclick={() => editor.jumpToEnd()}
          >
            <SkipForward class="mcr:h-3.5 mcr:w-3.5" />
          </Button>
        {/snippet}
      </Tip>
    </div>

    <Tip text="輸出時間">
      {#snippet children(props)}
        <div
          {...props}
          class="mcr:inline-flex mcr:h-6 mcr:items-center mcr:gap-1.5 mcr:rounded-sm mcr:border mcr:border-border-strong/50 mcr:bg-input mcr:px-2"
        >
          <small class="mcr:text-[10px] mcr:text-muted-foreground">輸出</small>
          <span data-control="outputClock" class="mcr:font-mono mcr:text-[12px] mcr:font-medium mcr:tabular-nums mcr:text-foreground">
            {editor.timeline.outputClock}
          </span>
        </div>
      {/snippet}
    </Tip>

    <Tip text={editor.timeline.replayClockTip}>
      {#snippet children(props)}
        <div
          {...props}
          class={`mcr:inline-flex mcr:h-6 mcr:items-center mcr:gap-1.5 mcr:rounded-sm mcr:border mcr:px-2 ${
            editor.timeline.overrun
              ? 'mcr:border-destructive mcr:bg-destructive/15'
              : 'mcr:border-border-strong/50 mcr:bg-input'
          }`}
        >
          <small data-control="replayClockSub" class="mcr:text-[10px] mcr:text-muted-foreground">
            {editor.timeline.replayClockSub}
          </small>
          <span data-control="replayClock" class="mcr:font-mono mcr:text-[12px] mcr:font-medium mcr:tabular-nums mcr:text-foreground">
            {editor.timeline.replayClock}
          </span>
          {#if editor.timeline.overrun}
            <small data-control="replayOverrun" class="mcr:text-[10px] mcr:text-destructive">超出錄影長度</small>
          {/if}
        </div>
      {/snippet}
    </Tip>

    <span class="mcr:flex-1"></span>

    <Tip text="在播放頭插入或更新關鍵影格" shortcut="I">
      {#snippet children(props)}
        <Button
          {...props}
          data-control="addKey"
          variant="default"
          size="xs"
          onclick={() => editor.insertKeyAtPlayhead()}
        >
          插入
        </Button>
      {/snippet}
    </Tip>

    <Tip text="複製選取影格" shortcut="Shift D">
      {#snippet children(props)}
        <Button
          {...props}
          data-control="duplicateKeyBtn"
          variant="default"
          size="xs"
          onclick={() => editor.duplicateSelectedKey()}
        >
          複製
        </Button>
      {/snippet}
    </Tip>

    <Tip text="刪除選取影格" shortcut="X / Delete">
      {#snippet children(props)}
        <Button
          {...props}
          data-control="deleteKey"
          variant="default"
          size="xs"
          disabled={!editor.availability.deleteKey}
          onclick={() => editor.deleteSelectedKeys()}
        >
          刪除
        </Button>
      {/snippet}
    </Tip>

    <Tip text="時間對齊 50 ms（1 tick）">
      {#snippet children(props)}
        <div {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5 mcr:px-1.5">
          <Checkbox id={editor.id('snap')} data-control="snap" bind:checked={editor.snap} />
          <Label for={editor.id('snap')} class="mcr:cursor-pointer mcr:text-xs mcr:text-foreground">吸附</Label>
        </div>
      {/snippet}
    </Tip>

    <Tip text="框選全部" shortcut="Home">
      {#snippet children(props)}
        <Button
          {...props}
          data-control="frameTimelineBtn"
          variant="ghost"
          size="icon"
          aria-label="框選全部時間軸"
          onclick={() => editor.frameTimeline()}
        >
          <Maximize2 class="mcr:h-3.5 mcr:w-3.5" />
        </Button>
      {/snippet}
    </Tip>
  </div>

  <div class="area-body editor-split mcr:grid mcr:min-h-0 mcr:flex-1 mcr:grid-cols-[180px_minmax(0,1fr)]">
    <div class="channels mcr:flex mcr:min-h-0 mcr:flex-col mcr:border-r mcr:border-border mcr:bg-card">
      <div class="channel-ruler mcr:h-6 mcr:shrink-0 mcr:border-b mcr:border-border mcr:bg-popover"></div>
      <div class="channel-lane mcr:flex mcr:min-h-0 mcr:flex-[34] mcr:items-center mcr:overflow-hidden mcr:border-b mcr:border-border mcr:px-2.5">
        <div class="mcr:min-w-0 mcr:leading-tight">
          <strong class="mcr:block mcr:text-[11px] mcr:font-medium mcr:text-foreground">攝影機</strong>
          <small data-control="tlKeySummary" class="mcr:block mcr:truncate mcr:text-[10px] mcr:text-muted-foreground">
            {editor.timeline.keySummary}
          </small>
        </div>
      </div>
      <div class="channel-lane mcr:flex mcr:min-h-0 mcr:flex-[34] mcr:items-center mcr:overflow-hidden mcr:border-b mcr:border-border mcr:px-2.5">
        <div class="mcr:min-w-0 mcr:leading-tight">
          <strong class="mcr:block mcr:text-[11px] mcr:font-medium mcr:text-foreground">錄影來源</strong>
          <small data-control="tlReplaySummary" class="mcr:block mcr:truncate mcr:text-[10px] mcr:text-muted-foreground">
            {editor.timeline.replaySummary}
          </small>
        </div>
      </div>
      <Tip text="開啟方塊遮罩面板" side="right">
        {#snippet children(props)}
          <button
            {...props}
            type="button"
            data-control="tlMaskLane"
            class="channel-lane group mcr:flex mcr:min-h-0 mcr:flex-[32] mcr:w-full mcr:cursor-pointer mcr:items-center mcr:gap-2 mcr:overflow-hidden mcr:border-0 mcr:bg-transparent mcr:px-2.5 mcr:text-left mcr:transition-colors mcr:hover:bg-secondary/60 mcr:focus-visible:bg-secondary/60"
            onclick={() => editor.selectPropertyTab('viewMaskPane')}
          >
            <div class="mcr:min-w-0 mcr:flex-1 mcr:leading-tight">
              <strong class="mcr:block mcr:text-[11px] mcr:font-medium mcr:text-foreground">遮罩</strong>
              <small data-control="tlMaskSummary" class="mcr:block mcr:truncate mcr:text-[10px] mcr:text-muted-foreground">
                {maskLaneSummary}
              </small>
            </div>
            <ChevronRight class="mcr:h-3 mcr:w-3 mcr:shrink-0 mcr:text-muted-foreground mcr:opacity-60 mcr:group-hover:text-foreground mcr:group-hover:opacity-100" />
          </button>
        {/snippet}
      </Tip>
    </div>
    <div class="canvas-wrap timeline-wrap mcr:relative mcr:min-h-0 mcr:min-w-0 mcr:overflow-hidden mcr:bg-row">
      <canvas data-control="timelineCanvas" tabindex="0" aria-label="時間軸" bind:this={editor.refs.timelineCanvas}></canvas>
    </div>
  </div>
</section>
