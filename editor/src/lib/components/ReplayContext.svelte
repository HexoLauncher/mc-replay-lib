<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import { clock } from '../state/clock.js';
  import { getEditor } from '../state/editor-view.svelte.js';
  import type { ReplayEvent } from '../types.js';
  import { Button } from './ui/button/index.js';
  import { InspectorSection } from './ui/section/index.js';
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

<InspectorSection title="標記點" value={editor.replayData.markers.length} open>
  <Button
    data-control="addMarkerFromCam"
    variant="default"
    size="xs"
    class="mcr:w-full"
    onclick={() => editor.addMarkerFromCamera()}
  >
    以目前鏡頭新增標記
  </Button>

  <div
    data-control="markerList"
    class="mcr:flex mcr:flex-col"
    class:empty-hint={!editor.replayData.markers.length}
  >
    {#each editor.replayData.markers as marker, index}
      <div class="mcr:flex mcr:h-6 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border/60 mcr:text-[12px] last:mcr:border-b-0">
        <button
          type="button"
          class="mcr:shrink-0 mcr:cursor-pointer mcr:rounded-sm mcr:bg-input mcr:px-1.5 mcr:py-0.5 mcr:font-mono mcr:text-[11px] mcr:tabular-nums mcr:text-muted-foreground mcr:hover:bg-secondary mcr:hover:text-foreground"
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
              class="mcr:min-w-0 mcr:flex-1 mcr:cursor-pointer mcr:truncate mcr:bg-transparent mcr:text-left mcr:text-[12px] mcr:text-foreground mcr:hover:underline"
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
      <p class="mcr:py-1 mcr:text-[11px] mcr:text-muted-foreground">尚無標記點</p>
    {/each}
  </div>
</InspectorSection>

<InspectorSection title="玩家" value={editor.replayData.summary?.players.length ?? 0} open>
  <div data-control="playerChips" class="mcr:flex mcr:flex-wrap mcr:gap-1">
    {#each editor.replayData.summary?.players ?? [] as player (player.uuid)}
      <Tip text={`UUID: ${player.uuid} · 點擊在目前時間對準此玩家`}>
        {#snippet children(props)}
          <button
            {...props}
            type="button"
            class="player-chip mcr:inline-flex mcr:h-6 mcr:cursor-pointer mcr:items-center mcr:rounded-sm mcr:border mcr:border-border-strong/50 mcr:bg-secondary mcr:px-2 mcr:text-[12px] mcr:text-foreground mcr:transition-colors mcr:hover:bg-secondary-hover"
            data-player-uuid={player.uuid}
            onclick={() => editor.aimAtPlayer(player.uuid)}
          >
            {player.name}
          </button>
        {/snippet}
      </Tip>
    {:else}
      <p class="mcr:py-1 mcr:text-[11px] mcr:text-muted-foreground">無玩家紀錄</p>
    {/each}
  </div>
</InspectorSection>

<InspectorSection title="事件" value={editor.replayData.events.length} open>
  <div
    data-control="eventList"
    class="mcr:flex mcr:max-h-[320px] mcr:flex-col mcr:overflow-y-auto"
    class:empty-hint={!editor.replayData.events.length}
  >
    {#each editor.replayData.events as event}
      <button
        type="button"
        class="mcr:flex mcr:w-full mcr:cursor-pointer mcr:items-baseline mcr:gap-2 mcr:border-b mcr:border-border/60 mcr:px-1 mcr:py-1 mcr:text-left mcr:text-[12px] mcr:transition-colors last:mcr:border-b-0 mcr:hover:bg-secondary/60"
        data-seek-replay={event.time_ms}
        onclick={() => editor.seekOutputForReplayTime(event.time_ms)}
      >
        <span class="mcr:shrink-0 mcr:font-mono mcr:text-[11px] mcr:tabular-nums mcr:text-muted-foreground">
          {clock(event.time_ms)}
        </span>
        <span class="mcr:min-w-0 mcr:flex-1 mcr:break-words mcr:text-[12px] mcr:leading-snug mcr:text-foreground">
          {describe(event)}
        </span>
      </button>
    {:else}
      <p class="mcr:py-1 mcr:text-[11px] mcr:text-muted-foreground">
        {editor.replayData.summary ? '此錄影無事件紀錄' : '開啟錄影後顯示事件'}
      </p>
    {/each}
  </div>
</InspectorSection>
