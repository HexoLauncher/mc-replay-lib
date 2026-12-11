<script lang="ts">
  import Activity from '@lucide/svelte/icons/activity';
  import Eye from '@lucide/svelte/icons/eye';
  import EyeOff from '@lucide/svelte/icons/eye-off';
  import Maximize2 from '@lucide/svelte/icons/maximize-2';
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Button } from './ui/button/index.js';
  import { Checkbox } from './ui/checkbox/index.js';
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
  } from './ui/dropdown-menu/index.js';
  import { Label } from './ui/label/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
</script>

<section class="area area-graph mcr:flex mcr:min-h-0 mcr:min-w-0 mcr:flex-col mcr:overflow-hidden mcr:rounded-sm mcr:border mcr:border-border mcr:bg-card">
  <div class="area-header mcr:flex mcr:h-8 mcr:shrink-0 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border mcr:bg-popover mcr:px-2">
    <Tip text="曲線編輯器">
      {#snippet children(props)}
        <span {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5 mcr:px-1 mcr:text-xs mcr:font-semibold mcr:text-foreground mcr:whitespace-nowrap">
          <Activity class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
          <span>曲線編輯器</span>
        </span>
      {/snippet}
    </Tip>

    <div class="mcr:inline-flex mcr:items-center mcr:gap-0.5 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row mcr:p-0.5">
      <Button
        variant="ghost"
        size="xs"
        data-ch-preset="pos"
        class="mcr:h-5 mcr:px-2 mcr:text-[11px]"
        onclick={() => editor.applyChannelPreset('pos')}
      >
        位置
      </Button>
      <Button
        variant="ghost"
        size="xs"
        data-ch-preset="rot"
        class="mcr:h-5 mcr:px-2 mcr:text-[11px]"
        onclick={() => editor.applyChannelPreset('rot')}
      >
        旋轉
      </Button>
      <Button
        variant="ghost"
        size="xs"
        data-ch-preset="replay"
        class="mcr:h-5 mcr:px-2 mcr:text-[11px]"
        onclick={() => editor.applyChannelPreset('replay')}
      >
        錄影時間
      </Button>
      <Button
        variant="ghost"
        size="xs"
        data-ch-preset="all"
        class="mcr:h-5 mcr:px-2 mcr:text-[11px]"
        onclick={() => editor.applyChannelPreset('all')}
      >
        全部
      </Button>
    </div>

    <Tip text="把可見曲線縮放到同一範圍，方便同時比較">
      {#snippet children(props)}
        <div {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5 mcr:px-1.5">
          <Checkbox
            id={editor.id('normalizeCurves')}
            data-control="normalizeCurves"
            checked={editor.normalizeCurves}
            onCheckedChange={checked => editor.setNormalizeCurves(Boolean(checked))}
          />
          <Label for={editor.id('normalizeCurves')} class="mcr:cursor-pointer mcr:text-xs mcr:text-foreground">正規化</Label>
        </div>
      {/snippet}
    </Tip>

    <span class="mcr:flex-1"></span>

    <DropdownMenu>
      <DropdownMenuTrigger class="mcr:h-6 mcr:px-2 mcr:text-xs">
        <SlidersHorizontal class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
        <span>手把</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem data-control="smoothAllBtn" onSelect={() => editor.setAllTangents('smooth')}>
          <span>全部設為自動平滑</span>
        </DropdownMenuItem>
        <DropdownMenuItem data-control="linearAllBtn" onSelect={() => editor.setAllTangents('linear')}>
          <span>全部設為直線</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>

    <Tip text="框選全部" shortcut="Home">
      {#snippet children(props)}
        <Button
          {...props}
          data-control="frameCurveBtn"
          variant="ghost"
          size="icon"
          aria-label="框選全部曲線"
          onclick={() => editor.frameCurves()}
        >
          <Maximize2 class="mcr:h-3.5 mcr:w-3.5" />
        </Button>
      {/snippet}
    </Tip>
  </div>

  <div class="area-body editor-split mcr:grid mcr:min-h-0 mcr:flex-1 mcr:grid-cols-[180px_minmax(0,1fr)]">
    <div class="channels mcr:flex mcr:min-h-0 mcr:flex-col mcr:border-r mcr:border-border mcr:bg-muted">
      <div class="channel-ruler mcr:h-6 mcr:shrink-0 mcr:border-b mcr:border-border mcr:bg-popover/60"></div>
      <div data-control="channelList" class="channel-list mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:overflow-y-auto mcr:py-1">
        {#each editor.channels as channel (channel.id)}
          <!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
          <div
            class={`channel-row mcr:flex mcr:h-6 mcr:shrink-0 mcr:cursor-pointer mcr:items-center mcr:gap-2 mcr:px-2 mcr:text-[12px] mcr:transition-colors ${
              channel.active
                ? 'active mcr:bg-primary-soft mcr:font-medium mcr:text-foreground'
                : 'mcr:text-muted-foreground mcr:hover:bg-secondary/50 mcr:hover:text-foreground'
            }`}
            data-ch={channel.id}
            onclick={event => editor.selectChannel(channel.id, event.shiftKey)}
          >
            <span class="channel-swatch mcr:h-2.5 mcr:w-2.5 mcr:shrink-0 mcr:rounded-[2px]" style:background={channel.color}></span>
            <span class="channel-name mcr:min-w-0 mcr:flex-1 mcr:truncate">{channel.label}</span>
            <Tip text="切換曲線疊加顯示" side="right">
              {#snippet children(props)}
                <button
                  {...props}
                  type="button"
                  class={`channel-eye mcr:inline-flex mcr:h-5 mcr:w-5 mcr:shrink-0 mcr:cursor-pointer mcr:items-center mcr:justify-center mcr:rounded-[4px] mcr:border-0 mcr:bg-transparent mcr:transition-colors mcr:hover:bg-secondary ${
                    channel.visible ? 'visible mcr:text-foreground' : 'mcr:text-faint'
                  }`}
                  data-eye={channel.id}
                  aria-label={`切換 ${channel.label} 顯示`}
                  onclick={event => {
                    event.stopPropagation();
                    editor.toggleChannel(channel.id);
                  }}
                >
                  {#if channel.visible}
                    <Eye class="mcr:h-3 mcr:w-3" />
                  {:else}
                    <EyeOff class="mcr:h-3 mcr:w-3" />
                  {/if}
                </button>
              {/snippet}
            </Tip>
          </div>
        {/each}
      </div>
    </div>
    <div class="canvas-wrap curve-wrap mcr:relative mcr:min-h-0 mcr:min-w-0 mcr:overflow-hidden mcr:bg-row">
      <canvas data-control="curveCanvas" tabindex="0" aria-label="曲線編輯器" bind:this={editor.refs.curveCanvas}></canvas>
    </div>
  </div>
</section>
