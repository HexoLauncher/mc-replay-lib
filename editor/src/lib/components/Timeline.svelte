<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Clock from '@lucide/svelte/icons/clock';
  import Copy from '@lucide/svelte/icons/copy';
  import Diamond from '@lucide/svelte/icons/diamond';
  import Maximize2 from '@lucide/svelte/icons/maximize-2';
  import SkipBack from '@lucide/svelte/icons/skip-back';
  import SkipForward from '@lucide/svelte/icons/skip-forward';
  import StepBack from '@lucide/svelte/icons/step-back';
  import StepForward from '@lucide/svelte/icons/step-forward';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Button } from './ui/button/index.js';
  import { Checkbox } from './ui/checkbox/index.js';
  import { Label } from './ui/label/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();

  const maskLaneSummary = $derived.by(() => {
    const boxes = editor.maskDocument.schedule.boxes;
    const mode = editor.maskDocument.schedule.mode;
    if (!boxes.length) return '尚無遮罩盒';
    const modeLabel = mode === 'blacklist' ? '隱藏內部' : mode === 'whitelist' ? '僅顯示內部' : '已停用';
    return `${boxes.length} 盒 · ${modeLabel}`;
  });
</script>

<section class="area area-timeline mcr:flex mcr:min-h-0 mcr:min-w-0 mcr:flex-col mcr:overflow-hidden mcr:rounded-sm mcr:border mcr:border-border mcr:bg-card">
  <div class="area-header mcr:flex mcr:h-8 mcr:shrink-0 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border mcr:bg-popover mcr:px-2">
    <Tip text="時間軸">
      {#snippet children(props)}
        <span {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5 mcr:px-1 mcr:text-xs mcr:font-semibold mcr:text-foreground mcr:whitespace-nowrap">
          <Clock class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
          <span>時間軸</span>
        </span>
      {/snippet}
    </Tip>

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
            class={`mcr:h-2.5 mcr:w-2.5 mcr:rounded-full ${
              editor.timeline.autoKey ? 'mcr:bg-primary-foreground' : 'mcr:bg-primary/80'
            }`}
          ></span>
        </Button>
      {/snippet}
    </Tip>

    <div class="mcr:inline-flex mcr:items-center mcr:gap-0.5 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row mcr:p-0.5">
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
            variant={editor.timeline.playing ? 'primary' : 'secondary'}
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
          class="mcr:inline-flex mcr:h-6 mcr:items-center mcr:gap-1.5 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row mcr:px-2"
        >
          <small class="mcr:text-[10px] mcr:text-muted-foreground">輸出</small>
          <strong data-control="outputClock" class="mcr:font-mono mcr:text-[12px] mcr:font-semibold mcr:tabular-nums mcr:text-foreground">
            {editor.timeline.outputClock}
          </strong>
        </div>
      {/snippet}
    </Tip>

    <Tip text={editor.timeline.replayClockTip}>
      {#snippet children(props)}
        <div
          {...props}
          class={`mcr:inline-flex mcr:h-6 mcr:items-center mcr:gap-1.5 mcr:rounded-sm mcr:border mcr:px-2 ${
            editor.timeline.overrun
              ? 'mcr:border-destructive/70 mcr:bg-destructive/20'
              : 'mcr:border-border mcr:bg-row'
          }`}
        >
          <small data-control="replayClockSub" class="mcr:text-[10px] mcr:text-muted-foreground">
            {editor.timeline.replayClockSub}
          </small>
          <strong data-control="replayClock" class="mcr:font-mono mcr:text-[12px] mcr:font-semibold mcr:tabular-nums mcr:text-foreground">
            {editor.timeline.replayClock}
          </strong>
          {#if editor.timeline.overrun}
            <small data-control="replayOverrun" class="mcr:text-[10px] mcr:font-medium mcr:text-destructive">超出錄影長度</small>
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
          <Diamond class="mcr:h-3 mcr:w-3 mcr:text-primary" />
          <span>插入</span>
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
          <Copy class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
          <span>複製</span>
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
          <Trash2 class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
          <span>刪除</span>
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
    <div class="channels mcr:flex mcr:min-h-0 mcr:flex-col mcr:border-r mcr:border-border mcr:bg-muted">
      <div class="channel-ruler mcr:h-6 mcr:shrink-0 mcr:border-b mcr:border-border mcr:bg-popover/60"></div>
      <div class="channel-lane mcr:flex mcr:min-h-0 mcr:flex-[34] mcr:items-center mcr:gap-2 mcr:overflow-hidden mcr:border-b mcr:border-border/70 mcr:px-2.5">
        <span class="lane-icon cam mcr:h-2 mcr:w-2 mcr:shrink-0 mcr:rotate-45 mcr:rounded-[1px] mcr:bg-[#ffbe32]"></span>
        <div class="mcr:min-w-0 mcr:leading-tight">
          <strong class="mcr:block mcr:text-[11px] mcr:font-medium mcr:text-foreground">攝影機</strong>
          <small data-control="tlKeySummary" class="mcr:block mcr:truncate mcr:text-[10px] mcr:text-muted-foreground">
            {editor.timeline.keySummary}
          </small>
        </div>
      </div>
      <div class="channel-lane mcr:flex mcr:min-h-0 mcr:flex-[34] mcr:items-center mcr:gap-2 mcr:overflow-hidden mcr:border-b mcr:border-border/70 mcr:px-2.5">
        <span class="lane-icon rec mcr:h-2 mcr:w-2 mcr:shrink-0 mcr:rounded-full mcr:bg-[#b38ae0]"></span>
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
            class="channel-lane group mcr:flex mcr:min-h-0 mcr:flex-[32] mcr:w-full mcr:cursor-pointer mcr:items-center mcr:gap-2 mcr:overflow-hidden mcr:border-0 mcr:bg-transparent mcr:px-2.5 mcr:text-left mcr:transition-colors mcr:hover:bg-primary-soft mcr:focus-visible:bg-primary-soft"
            onclick={() => editor.selectPropertyTab('viewMaskPane')}
          >
            <span class="lane-icon mask mcr:h-2 mcr:w-2 mcr:shrink-0 mcr:rounded-[2px] mcr:bg-[#ffaa40]"></span>
            <div class="mcr:min-w-0 mcr:flex-1 mcr:leading-tight">
              <strong class="mcr:block mcr:text-[11px] mcr:font-medium mcr:text-foreground">遮罩</strong>
              <small data-control="tlMaskSummary" class="mcr:block mcr:truncate mcr:text-[10px] mcr:text-muted-foreground">
                {maskLaneSummary}
              </small>
            </div>
            <ChevronRight class="mcr:h-3 mcr:w-3 mcr:shrink-0 mcr:text-muted-foreground mcr:opacity-60 mcr:group-hover:text-primary mcr:group-hover:opacity-100" />
          </button>
        {/snippet}
      </Tip>
    </div>
    <div class="canvas-wrap timeline-wrap mcr:relative mcr:min-h-0 mcr:min-w-0 mcr:overflow-hidden mcr:bg-row">
      <canvas data-control="timelineCanvas" tabindex="0" aria-label="時間軸" bind:this={editor.refs.timelineCanvas}></canvas>
    </div>
  </div>
</section>
