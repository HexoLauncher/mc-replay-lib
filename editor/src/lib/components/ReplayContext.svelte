<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Compass from '@lucide/svelte/icons/compass';
  import FastForward from '@lucide/svelte/icons/fast-forward';
  import Megaphone from '@lucide/svelte/icons/megaphone';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import Pin from '@lucide/svelte/icons/pin';
  import Plus from '@lucide/svelte/icons/plus';
  import User from '@lucide/svelte/icons/user';
  import UserPlus from '@lucide/svelte/icons/user-plus';
  import X from '@lucide/svelte/icons/x';
  import { clock } from '../state/clock.js';
  import { getEditor } from '../state/editor-view.svelte.js';
  import type { ReplayEvent } from '../types.js';
  import { Button } from './ui/button/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();

  function describe(event: ReplayEvent) {
    if (event.type === 'chat') {
      return `${event.sender_name ? event.sender_name + ': ' : ''}${event.message}`;
    }
    if (event.type === 'dimension_change') return `切換維度 → ${event.dimension}`;
    if (event.type === 'player_join') return `玩家加入：${event.name}`;
    if (event.type === 'segment_reset') return `Flashback 分段快照：${event.segment}`;
    return '';
  }
</script>

<details class="mcr:group mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted" open>
  <summary class="mcr:flex mcr:cursor-pointer mcr:list-none mcr:items-center mcr:gap-1.5 mcr:px-2.5 mcr:py-1.5 mcr:text-[11px] mcr:font-semibold mcr:text-foreground mcr:select-none">
    <ChevronDown class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground mcr:transition-transform mcr:group-open:rotate-0 mcr:-rotate-90" />
    <span>標記點</span>
    <span class="mcr:ml-auto mcr:font-mono mcr:text-[10px] mcr:font-normal mcr:text-muted-foreground">
      {editor.replayData.markers.length}
    </span>
  </summary>
  <div class="mcr:flex mcr:flex-col mcr:gap-2 mcr:border-t mcr:border-border mcr:p-2">
    <Button
      data-control="addMarkerFromCam"
      variant="default"
      size="sm"
      class="mcr:h-7 mcr:w-full"
      onclick={() => editor.addMarkerFromCamera()}
    >
      <Plus class="mcr:h-3.5 mcr:w-3.5" />
      <span>以目前鏡頭新增標記</span>
    </Button>

    <div
      data-control="markerList"
      class="mcr:flex mcr:flex-col mcr:gap-1"
      class:empty-hint={!editor.replayData.markers.length}
    >
      {#each editor.replayData.markers as marker, index}
        <div class="mcr:flex mcr:items-center mcr:gap-1.5 mcr:rounded-sm mcr:border mcr:border-border/70 mcr:bg-row mcr:px-2 mcr:py-1 mcr:text-[12px]">
          <button
            type="button"
            class="mcr:shrink-0 mcr:cursor-pointer mcr:rounded-[3px] mcr:border-0 mcr:bg-secondary mcr:px-1.5 mcr:py-0.5 mcr:font-mono mcr:text-[11px] mcr:tabular-nums mcr:text-foreground mcr:transition-colors mcr:hover:bg-secondary-hover"
            data-action="seekMarker"
            data-index={index}
            onclick={() => editor.seekMarker(index)}
          >
            {clock(marker.time_ms)}
          </button>
          <Tip text="點擊於此標記位置建立關鍵影格">
            {#snippet children(props)}
              <button
                {...props}
                type="button"
                class="mcr:min-w-0 mcr:flex-1 mcr:cursor-pointer mcr:truncate mcr:border-0 mcr:bg-transparent mcr:text-left mcr:text-[12px] mcr:text-foreground mcr:hover:text-primary"
                data-action="keyFromMarker"
                data-index={index}
                onclick={() => editor.keyFromMarker(index)}
              >
                {marker.name || `標記 #${index + 1}`}
                {marker.position ? ` (${marker.position.map(v => v.toFixed(0)).join(', ')})` : ''}
              </button>
            {/snippet}
          </Tip>
          <Tip text="刪除標記">
            {#snippet children(props)}
              <Button
                {...props}
                variant="ghost"
                size="icon"
                class="mcr:h-5 mcr:w-5 mcr:shrink-0 mcr:text-muted-foreground mcr:hover:text-destructive"
                data-action="delMarker"
                data-index={index}
                aria-label="刪除標記"
                onclick={() => editor.deleteMarker(index)}
              >
                <X class="mcr:h-3 mcr:w-3" />
              </Button>
            {/snippet}
          </Tip>
        </div>
      {:else}
        <p class="mcr:rounded-sm mcr:bg-row mcr:px-2.5 mcr:py-2 mcr:text-[11px] mcr:leading-relaxed mcr:text-muted-foreground">
          尚無標記點（可點擊上方「以目前鏡頭新增標記」）
        </p>
      {/each}
    </div>
  </div>
</details>

<details class="mcr:group mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted" open>
  <summary class="mcr:flex mcr:cursor-pointer mcr:list-none mcr:items-center mcr:gap-1.5 mcr:px-2.5 mcr:py-1.5 mcr:text-[11px] mcr:font-semibold mcr:text-foreground mcr:select-none">
    <ChevronDown class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground mcr:transition-transform mcr:group-open:rotate-0 mcr:-rotate-90" />
    <span>玩家</span>
    <span class="mcr:ml-auto mcr:font-mono mcr:text-[10px] mcr:font-normal mcr:text-muted-foreground">
      {editor.replayData.summary?.players.length ?? 0}
    </span>
  </summary>
  <div class="mcr:border-t mcr:border-border mcr:p-2">
    <div data-control="playerChips" class="mcr:flex mcr:flex-wrap mcr:gap-1.5">
      {#each editor.replayData.summary?.players ?? [] as player (player.uuid)}
        <Tip text={`UUID: ${player.uuid} · 點擊在目前時間對準此玩家`}>
          {#snippet children(props)}
            <button
              {...props}
              type="button"
              class="player-chip mcr:inline-flex mcr:h-6 mcr:cursor-pointer mcr:items-center mcr:gap-1.5 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-secondary mcr:px-2 mcr:text-[12px] mcr:text-foreground mcr:transition-colors mcr:hover:border-primary/60 mcr:hover:bg-secondary-hover"
              data-player-uuid={player.uuid}
              onclick={() => editor.aimAtPlayer(player.uuid)}
            >
              <User class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
              <span>{player.name}</span>
            </button>
          {/snippet}
        </Tip>
      {:else}
        <p class="mcr:w-full mcr:rounded-sm mcr:bg-row mcr:px-2.5 mcr:py-2 mcr:text-[11px] mcr:text-muted-foreground">
          錄影中沒有玩家紀錄
        </p>
      {/each}
    </div>
  </div>
</details>

<details class="mcr:group mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted" open>
  <summary class="mcr:flex mcr:cursor-pointer mcr:list-none mcr:items-center mcr:gap-1.5 mcr:px-2.5 mcr:py-1.5 mcr:text-[11px] mcr:font-semibold mcr:text-foreground mcr:select-none">
    <ChevronDown class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground mcr:transition-transform mcr:group-open:rotate-0 mcr:-rotate-90" />
    <span>事件</span>
    <span class="mcr:ml-auto mcr:font-mono mcr:text-[10px] mcr:font-normal mcr:text-muted-foreground">
      {editor.replayData.events.length}
    </span>
  </summary>
  <div class="mcr:border-t mcr:border-border mcr:p-2">
    <div
      data-control="eventList"
      class="mcr:flex mcr:max-h-[320px] mcr:flex-col mcr:gap-1 mcr:overflow-y-auto"
      class:empty-hint={!editor.replayData.events.length}
    >
      {#each editor.replayData.events as event}
        <button
          type="button"
          class="mcr:flex mcr:w-full mcr:cursor-pointer mcr:items-start mcr:gap-2 mcr:rounded-sm mcr:border mcr:border-border/60 mcr:bg-row mcr:px-2 mcr:py-1.5 mcr:text-left mcr:text-[12px] mcr:transition-colors mcr:hover:border-border-strong mcr:hover:bg-secondary/60"
          data-seek-replay={event.time_ms}
          onclick={() => editor.seekOutputForReplayTime(event.time_ms)}
        >
          <span class="mcr:shrink-0 mcr:font-mono mcr:text-[11px] mcr:tabular-nums mcr:text-muted-foreground">
            {clock(event.time_ms)}
          </span>
          <span class="mcr:mt-0.5 mcr:shrink-0 mcr:text-muted-foreground">
            {#if event.type === 'chat' && event.system}
              <Megaphone class="mcr:h-3 mcr:w-3" />
            {:else if event.type === 'chat'}
              <MessageSquare class="mcr:h-3 mcr:w-3" />
            {:else if event.type === 'dimension_change'}
              <Compass class="mcr:h-3 mcr:w-3" />
            {:else if event.type === 'player_join'}
              <UserPlus class="mcr:h-3 mcr:w-3" />
            {:else if event.type === 'segment_reset'}
              <FastForward class="mcr:h-3 mcr:w-3" />
            {:else}
              <Pin class="mcr:h-3 mcr:w-3" />
            {/if}
          </span>
          <span class="mcr:min-w-0 mcr:flex-1 mcr:break-words mcr:text-[12px] mcr:leading-snug mcr:text-foreground">
            {describe(event)}
          </span>
        </button>
      {:else}
        <p class="mcr:rounded-sm mcr:bg-row mcr:px-2.5 mcr:py-2 mcr:text-[11px] mcr:leading-relaxed mcr:text-muted-foreground">
          {editor.replayData.summary
            ? '此錄影中無聊天或維度切換事件'
            : '開啟 .mcpr 或 Flashback 錄影後顯示玩家、維度切換與聊天紀錄'}
        </p>
      {/each}
    </div>
  </div>
</details>
