<script lang="ts">
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import {
    formatBlockDisplay,
    isBoxActiveAt,
    maskBoxDimensions,
    searchBlocks,
  } from '../core/mask.js';
  import { getEditor } from '../state/editor-view.svelte.js';
  import type { MaskBox, MaskMode } from '../types.js';
  import BlockIcon from './BlockIcon.svelte';
  import { Button } from './ui/button/index.js';
  import { Checkbox } from './ui/checkbox/index.js';
  import {
    Combobox,
    ComboboxContent,
    ComboboxInput,
    ComboboxItem,
  } from './ui/combobox/index.js';
  import { Input } from './ui/input/index.js';
  import { Label } from './ui/label/index.js';
  import { InspectorSection } from './ui/section/index.js';
  import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
  const mask = $derived(editor.maskDocument);
  const selectedBox = $derived(mask.selectedBox);
  const replayMs = $derived(editor.currentReplayMs);
  const blockCatalog = $derived(editor.replayData.blockCatalog);

  let blockSearchQuery = $state('');
  let blockComboOpen = $state(false);

  const blockSearchResults = $derived(searchBlocks(blockCatalog, blockSearchQuery, 100));
  const remainingMatches = $derived(Math.max(0, blockSearchResults.total - blockSearchResults.matches.length));

  const blockModes: { value: MaskMode; label: string; hint: string }[] = [
    { value: 'off', label: '停用', hint: '停用方塊名單過濾' },
    { value: 'blacklist', label: '黑名單', hint: '隱藏名單內的方塊' },
    { value: 'whitelist', label: '白名單', hint: '只顯示名單內的方塊' },
  ];

  const regionModes: { value: MaskMode; label: string; hint: string }[] = [
    { value: 'blacklist', label: '隱藏內部', hint: '黑名單：隱藏位於作用中遮罩盒內的方塊' },
    { value: 'whitelist', label: '僅顯示內部', hint: '白名單：僅顯示位於作用中遮罩盒內的方塊（無作用盒時不隱藏）' },
    { value: 'off', label: '不限範圍', hint: '名單套用到整個世界；沒有名單時不遮罩' },
  ];

  const axes = [
    { idx: 0 as const, label: 'X', color: '#ff3352' },
    { idx: 1 as const, label: 'Y', color: '#8bdc00' },
    { idx: 2 as const, label: 'Z', color: '#2890ff' },
  ];

  function handleBlockSelectionChange(nextIds: string[]) {
    const custom = blockSearchResults.customCandidate;
    const addedCustom = Boolean(custom && !mask.schedule.blocks.includes(custom) && nextIds.includes(custom));
    mask.setBlocks(nextIds);
    if (addedCustom) {
      blockSearchQuery = '';
    }
  }

  function fmtSec(ms: number | null): string {
    return ms === null ? '' : (ms / 1000).toFixed(2);
  }

  function fmtRangeBadge(box: MaskBox): string {
    if (box.from_ms === null && box.to_ms === null) return '全程';
    const a = box.from_ms === null ? '0s' : `${(box.from_ms / 1000).toFixed(1)}s`;
    const b = box.to_ms === null ? '∞' : `${(box.to_ms / 1000).toFixed(1)}s`;
    return `${a}–${b}`;
  }

  function commitRangeInput(box: MaskBox, bound: 'from_ms' | 'to_ms', raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) {
      mask.setBoxRange(
        box.id,
        bound === 'from_ms' ? null : box.from_ms,
        bound === 'to_ms' ? null : box.to_ms,
      );
      return;
    }
    const sec = Number(trimmed);
    if (!Number.isFinite(sec)) return;
    const ms = Math.max(0, Math.round(sec * 1000));
    mask.setBoxRange(
      box.id,
      bound === 'from_ms' ? ms : box.from_ms,
      bound === 'to_ms' ? ms : box.to_ms,
    );
  }

  function setBoundToPlayhead(box: MaskBox, bound: 'from_ms' | 'to_ms') {
    const ms = editor.snapTime(replayMs);
    mask.setBoxRange(
      box.id,
      bound === 'from_ms' ? ms : box.from_ms,
      bound === 'to_ms' ? ms : box.to_ms,
    );
  }

  function commitCoord(box: MaskBox, corner: 'min' | 'max', axis: 0 | 1 | 2, raw: string) {
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    mask.setBoxCoord(box.id, corner, axis, Math.round(n));
  }
</script>

<div class="mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:overflow-y-auto">
  {#if mask.bridgeError}
    <div
      data-control="maskBridgeError"
      class="mcr:border-b mcr:border-border mcr:px-2.5 mcr:py-1.5 mcr:text-[11px] mcr:leading-snug mcr:text-warning"
    >
      {mask.bridgeError}
    </div>
  {/if}

  <!-- 1. Block List -->
  <InspectorSection title="方塊名單" open>
    {#snippet headerRight()}
      <span class="mcr:flex mcr:items-center mcr:gap-2 mcr:text-[11px] mcr:font-normal mcr:tabular-nums mcr:text-muted-foreground">
        {#if mask.schedule.blocks.length > 0}
          <span>{mask.schedule.blocks.length} 種</span>
        {/if}
        {#if editor.preview.online && mask.bridgeHidden && !mask.bridgeError && mask.isActive}
          <span data-control="maskHiddenBadge">預覽中已隱藏 {mask.bridgeHidden} 格</span>
        {/if}
      </span>
    {/snippet}
    <ToggleGroup
      data-control="maskBlockModeToggle"
      value={mask.schedule.block_mode}
      onValueChange={val => {
        if (val === 'off' || val === 'blacklist' || val === 'whitelist') {
          mask.setBlockMode(val);
        }
      }}
      class="mcr:grid mcr:w-full mcr:grid-cols-3"
    >
      {#each blockModes as mode (mode.value)}
        <Tip text={mode.hint}>
          {#snippet children(props)}
            <span {...props} class="mcr:flex mcr:w-full">
              <ToggleGroupItem
                value={mode.value}
                data-mask-block-mode={mode.value}
                class="mcr:w-full mcr:justify-center mcr:px-1 mcr:text-[11px]"
              >
                {mode.label}
              </ToggleGroupItem>
            </span>
          {/snippet}
        </Tip>
      {/each}
    </ToggleGroup>

    <Combobox
      value={mask.schedule.blocks}
      onValueChange={handleBlockSelectionChange}
      bind:open={blockComboOpen}
      inputValue={blockSearchQuery}
    >
      <ComboboxInput
        data-control="maskBlockSearch"
        searchValue={blockSearchQuery}
        placeholder="搜尋方塊 ID（如 stone、oak_planks）"
        aria-label="搜尋方塊"
        oninput={e => {
          blockSearchQuery = (e.currentTarget as HTMLInputElement).value;
          if (!blockComboOpen) blockComboOpen = true;
        }}
        onfocus={() => {
          blockComboOpen = true;
        }}
        onclick={() => {
          blockComboOpen = true;
        }}
      />
      <ComboboxContent>
        {#if blockSearchResults.matches.length > 0}
          {#each blockSearchResults.matches as blockId (blockId)}
            {@const display = formatBlockDisplay(blockId)}
            <ComboboxItem value={blockId} label={display} class="mcr:min-h-[24px] mcr:gap-1.5 mcr:font-mono mcr:text-[11px]">
              {#snippet children()}
                <BlockIcon src={editor.blockIconUrl(blockId)} />
                <span class="mcr:min-w-0 mcr:truncate">{display}</span>
              {/snippet}
            </ComboboxItem>
          {/each}
          {#if remainingMatches > 0}
            <div class="mcr:px-2 mcr:py-1 mcr:text-center mcr:text-[11px] mcr:text-muted-foreground">
              還有 {remainingMatches} 個
            </div>
          {/if}
        {:else if blockSearchResults.customCandidate}
          {@const customId = blockSearchResults.customCandidate}
          {@const customDisplay = formatBlockDisplay(customId)}
          <ComboboxItem
            value={customId}
            label={`加入「${customDisplay}」`}
            data-control="maskBlockCustomAdd"
            class="mcr:min-h-[24px] mcr:gap-1.5 mcr:text-[11px]"
          >
            {#snippet children()}
              <BlockIcon src={editor.blockIconUrl(customId)} />
              <span class="mcr:min-w-0 mcr:truncate">加入「<span class="mcr:font-mono">{customDisplay}</span>」</span>
            {/snippet}
          </ComboboxItem>
        {:else}
          <div class="mcr:px-2 mcr:py-1.5 mcr:text-[11px] mcr:text-muted-foreground">
            {blockSearchQuery.trim() ? '找不到符合的方塊' : '輸入方塊 ID（如 stone 或 mod:block）'}
          </div>
        {/if}
      </ComboboxContent>
    </Combobox>

    {#if mask.schedule.blocks.length > 0}
      <div class="mcr:flex mcr:flex-col mcr:gap-1">
        <div
          data-control="maskBlockList"
          class="mcr:flex mcr:max-h-[176px] mcr:flex-col mcr:overflow-y-auto mcr:border-t mcr:border-border"
        >
          {#each mask.schedule.blocks as blockId (blockId)}
            {@const display = formatBlockDisplay(blockId)}
            <div
              data-control="maskBlockRow"
              data-block-id={blockId}
              class="mcr:flex mcr:h-[24px] mcr:shrink-0 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border/60 mcr:px-1 mcr:text-[11px] last:mcr:border-b-0 mcr:hover:bg-secondary/40"
            >
              <BlockIcon src={editor.blockIconUrl(blockId)} />
              <span class="mcr:min-w-0 mcr:flex-1 mcr:truncate mcr:font-mono mcr:text-foreground">
                {display}
              </span>
              <Button
                data-control="maskBlockRemove"
                variant="ghost"
                size="icon"
                aria-label={`移除 ${display}`}
                class="mcr:h-4 mcr:w-4 mcr:shrink-0 mcr:text-muted-foreground mcr:hover:text-destructive"
                onclick={() => mask.removeBlock(blockId)}
              >
                <X class="mcr:h-3 mcr:w-3" />
              </Button>
            </div>
          {/each}
        </div>
        <div class="mcr:flex mcr:justify-end">
          <button
            type="button"
            data-control="maskBlockClear"
            class="mcr:cursor-pointer mcr:text-[11px] mcr:text-muted-foreground mcr:hover:text-foreground mcr:hover:underline"
            onclick={() => mask.clearBlocks()}
          >
            清空
          </button>
        </div>
      </div>
    {/if}
  </InspectorSection>

  <!-- 2. Region (Boxes) -->
  <InspectorSection title="範圍" open>
    <ToggleGroup
      data-control="maskModeToggle"
      value={mask.schedule.mode}
      onValueChange={val => {
        if (val === 'off' || val === 'blacklist' || val === 'whitelist') {
          mask.setMode(val);
        }
      }}
      class="mcr:grid mcr:w-full mcr:grid-cols-3"
    >
      {#each regionModes as mode (mode.value)}
        <Tip text={mode.hint}>
          {#snippet children(props)}
            <span {...props} class="mcr:flex mcr:w-full">
              <ToggleGroupItem
                value={mode.value}
                data-mask-mode={mode.value}
                class="mcr:w-full mcr:justify-center mcr:px-1 mcr:text-[11px]"
              >
                {mode.label}
              </ToggleGroupItem>
            </span>
          {/snippet}
        </Tip>
      {/each}
    </ToggleGroup>

    <div class="mcr:grid mcr:grid-cols-2 mcr:gap-1.5">
      <Tip text="在 3D 地形上拖曳繪製新遮罩盒">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="maskDrawBox"
            variant={editor.viewport.maskBox ? 'active' : 'default'}
            size="xs"
            onclick={() => editor.setViewportTransformMode(editor.viewport.maskBox ? 'move' : 'maskBox')}
          >
            繪製
          </Button>
        {/snippet}
      </Tip>
      <Tip text="於目前鏡頭附近快速新增遮罩盒">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="maskAddBox"
            variant="default"
            size="xs"
            onclick={() => editor.addMaskBoxNearCamera()}
          >
            新增
          </Button>
        {/snippet}
      </Tip>
    </div>

    {#if !mask.schedule.boxes.length}
      <p class="mcr:py-1 mcr:text-[11px] mcr:text-muted-foreground">尚無遮罩盒</p>
    {:else}
      <div data-control="maskBoxList" class="mcr:flex mcr:flex-col mcr:border-t mcr:border-border">
        {#each mask.schedule.boxes as box (box.id)}
          {@const selected = box.id === mask.selectedId}
          {@const active = mask.schedule.mode !== 'off' && isBoxActiveAt(box, replayMs)}
          <div
            data-mask-box-row={box.id}
            role="button"
            tabindex="0"
            class={`mcr:flex mcr:h-6 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border/60 mcr:px-1 mcr:transition-colors last:mcr:border-b-0 ${
              selected
                ? 'mcr:bg-accent mcr:text-foreground'
                : 'mcr:hover:bg-secondary/50'
            }`}
            onclick={() => editor.selectMaskBox(box.id, false)}
            onkeydown={event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                editor.selectMaskBox(box.id, false);
              }
            }}
          >
            <span
              class={`mcr:h-1.5 mcr:w-1.5 mcr:shrink-0 mcr:rounded-[1px] ${
                selected
                  ? (active ? 'mcr:bg-[#ffaa40]' : 'mcr:bg-[#f15800]')
                  : (active ? 'mcr:bg-[#b0b0b0]' : 'mcr:bg-[#606060]')
              }`}
            ></span>
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div onclick={e => e.stopPropagation()} onkeydown={e => e.stopPropagation()}>
              <Checkbox
                data-control="maskBoxEnabled"
                checked={box.enabled}
                aria-label={`啟用 ${box.name}`}
                onCheckedChange={() => mask.toggleBox(box.id)}
              />
            </div>
            <input
              type="text"
              data-control="maskBoxInlineName"
              value={box.name}
              aria-label="遮罩盒名稱"
              class="mcr:min-w-0 mcr:flex-1 mcr:truncate mcr:rounded-[2px] mcr:border mcr:border-transparent mcr:bg-transparent mcr:px-1 mcr:py-0 mcr:text-[12px] mcr:text-foreground mcr:outline-none mcr:focus:border-ring mcr:focus:bg-input"
              onclick={e => {
                e.stopPropagation();
                editor.selectMaskBox(box.id, false);
              }}
              onchange={e => mask.renameBox(box.id, (e.currentTarget as HTMLInputElement).value)}
              onkeydown={e => {
                if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur();
              }}
            />
            <span class="mcr:shrink-0 mcr:text-[10px] mcr:tabular-nums mcr:text-muted-foreground">
              {fmtRangeBadge(box)}
            </span>
            <Tip text="刪除遮罩盒">
              {#snippet children(props)}
                <Button
                  {...props}
                  data-control="maskBoxDelete"
                  variant="ghost"
                  size="icon"
                  aria-label={`刪除 ${box.name}`}
                  class="mcr:h-5 mcr:w-5 mcr:shrink-0 mcr:text-muted-foreground mcr:hover:text-destructive"
                  onclick={e => {
                    e.stopPropagation();
                    mask.deleteBox(box.id);
                  }}
                >
                  <Trash2 class="mcr:h-3 mcr:w-3" />
                </Button>
              {/snippet}
            </Tip>
          </div>
        {/each}
      </div>
    {/if}
  </InspectorSection>

  <!-- 3. Selected Box Details -->
  {#if selectedBox}
    {@const dims = maskBoxDimensions(selectedBox)}
    {@const activeNow = mask.schedule.mode !== 'off' && isBoxActiveAt(selectedBox, replayMs)}
    <InspectorSection
      title={selectedBox.name}
      value={`${dims[0]}×${dims[1]}×${dims[2]} 格`}
      data-control="maskSelectedEditor"
      open
      bodyClass="mcr:gap-2"
    >
      <div class="mcr:flex mcr:flex-col mcr:gap-1.5">
        <div class="mcr:flex mcr:flex-col mcr:gap-1">
          <Label class="mcr:text-[11px] mcr:text-muted-foreground">最小角 (Min)</Label>
          <div class="mcr:grid mcr:grid-cols-3 mcr:gap-1">
            {#each axes as ax (ax.idx)}
              <div class="mcr:flex mcr:h-6 mcr:items-center mcr:overflow-hidden mcr:rounded-sm mcr:border mcr:border-border-strong/60 mcr:bg-input">
                <span
                  class="mcr:flex mcr:h-full mcr:w-4 mcr:shrink-0 mcr:items-center mcr:justify-center mcr:font-mono mcr:text-[10px] mcr:text-muted-foreground"
                  style={`border-left: 2px solid ${ax.color}`}
                >
                  {ax.label}
                </span>
                <input
                  type="number"
                  step="1"
                  data-control={`maskMin${ax.label}`}
                  value={selectedBox.min[ax.idx]}
                  aria-label={`最小 ${ax.label}`}
                  class="mcr:h-full mcr:w-full mcr:min-w-0 mcr:border-0 mcr:bg-transparent mcr:px-1 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums mcr:text-foreground mcr:outline-none"
                  onchange={e => commitCoord(selectedBox, 'min', ax.idx, (e.currentTarget as HTMLInputElement).value)}
                />
              </div>
            {/each}
          </div>
        </div>

        <div class="mcr:flex mcr:flex-col mcr:gap-1">
          <Label class="mcr:text-[11px] mcr:text-muted-foreground">最大角 (Max)</Label>
          <div class="mcr:grid mcr:grid-cols-3 mcr:gap-1">
            {#each axes as ax (ax.idx)}
              <div class="mcr:flex mcr:h-6 mcr:items-center mcr:overflow-hidden mcr:rounded-sm mcr:border mcr:border-border-strong/60 mcr:bg-input">
                <span
                  class="mcr:flex mcr:h-full mcr:w-4 mcr:shrink-0 mcr:items-center mcr:justify-center mcr:font-mono mcr:text-[10px] mcr:text-muted-foreground"
                  style={`border-left: 2px solid ${ax.color}`}
                >
                  {ax.label}
                </span>
                <input
                  type="number"
                  step="1"
                  data-control={`maskMax${ax.label}`}
                  value={selectedBox.max[ax.idx]}
                  aria-label={`最大 ${ax.label}`}
                  class="mcr:h-full mcr:w-full mcr:min-w-0 mcr:border-0 mcr:bg-transparent mcr:px-1 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums mcr:text-foreground mcr:outline-none"
                  onchange={e => commitCoord(selectedBox, 'max', ax.idx, (e.currentTarget as HTMLInputElement).value)}
                />
              </div>
            {/each}
          </div>
        </div>
      </div>

      <div class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:border-t mcr:border-border mcr:pt-2">
        <div class="mcr:flex mcr:items-center mcr:justify-between">
          <span class="mcr:text-[11px] mcr:font-medium mcr:text-foreground">作用時間區間（錄影秒數）</span>
          <span
            data-control="maskBoxActiveBadge"
            class={`mcr:text-[11px] ${activeNow ? 'mcr:text-[#e09030]' : 'mcr:text-muted-foreground'}`}
          >
            {activeNow ? '目前作用中' : '目前未作用'}
          </span>
        </div>

        <div class="mcr:flex mcr:h-6 mcr:items-center mcr:gap-1">
          <Label for={editor.id('maskFromSec')} class="mcr:w-8 mcr:shrink-0 mcr:text-[11px] mcr:text-muted-foreground">起點</Label>
          <Input
            id={editor.id('maskFromSec')}
            data-control="maskFromSec"
            type="number"
            step="0.05"
            min="0"
            placeholder="開頭（不限）"
            value={fmtSec(selectedBox.from_ms)}
            class="mcr:h-6 mcr:flex-1 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
            onchange={e => commitRangeInput(selectedBox, 'from_ms', (e.currentTarget as HTMLInputElement).value)}
          />
          <Tip text="設為目前播放頭對應的錄影時間">
            {#snippet children(props)}
              <Button
                {...props}
                data-control="maskFromNow"
                variant="default"
                size="xs"
                onclick={() => setBoundToPlayhead(selectedBox, 'from_ms')}
              >
                播放頭
              </Button>
            {/snippet}
          </Tip>
          <Tip text="清除起點（從開頭作用）">
            {#snippet children(props)}
              <Button
                {...props}
                data-control="maskFromClear"
                variant="ghost"
                size="icon"
                aria-label="清除起點"
                disabled={selectedBox.from_ms === null}
                onclick={() => mask.setBoxRange(selectedBox.id, null, selectedBox.to_ms)}
              >
                <X class="mcr:h-3 mcr:w-3" />
              </Button>
            {/snippet}
          </Tip>
        </div>

        <div class="mcr:flex mcr:h-6 mcr:items-center mcr:gap-1">
          <Label for={editor.id('maskToSec')} class="mcr:w-8 mcr:shrink-0 mcr:text-[11px] mcr:text-muted-foreground">終點</Label>
          <Input
            id={editor.id('maskToSec')}
            data-control="maskToSec"
            type="number"
            step="0.05"
            min="0"
            placeholder="結尾（不限）"
            value={fmtSec(selectedBox.to_ms)}
            class="mcr:h-6 mcr:flex-1 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
            onchange={e => commitRangeInput(selectedBox, 'to_ms', (e.currentTarget as HTMLInputElement).value)}
          />
          <Tip text="設為目前播放頭對應的錄影時間">
            {#snippet children(props)}
              <Button
                {...props}
                data-control="maskToNow"
                variant="default"
                size="xs"
                onclick={() => setBoundToPlayhead(selectedBox, 'to_ms')}
              >
                播放頭
              </Button>
            {/snippet}
          </Tip>
          <Tip text="清除終點（持續到結尾）">
            {#snippet children(props)}
              <Button
                {...props}
                data-control="maskToClear"
                variant="ghost"
                size="icon"
                aria-label="清除終點"
                disabled={selectedBox.to_ms === null}
                onclick={() => mask.setBoxRange(selectedBox.id, selectedBox.from_ms, null)}
              >
                <X class="mcr:h-3 mcr:w-3" />
              </Button>
            {/snippet}
          </Tip>
        </div>
      </div>
    </InspectorSection>
  {/if}
</div>
