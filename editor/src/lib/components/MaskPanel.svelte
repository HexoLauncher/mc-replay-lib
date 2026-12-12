<script lang="ts">
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import BoxSelect from '@lucide/svelte/icons/box-select';
  import Clock from '@lucide/svelte/icons/clock';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import { isBoxActiveAt, maskBoxDimensions } from '../core/mask.js';
  import { getEditor } from '../state/editor-view.svelte.js';
  import type { MaskBox, MaskMode } from '../types.js';
  import { Badge } from './ui/badge/index.js';
  import { Button } from './ui/button/index.js';
  import { Checkbox } from './ui/checkbox/index.js';
  import { Input } from './ui/input/index.js';
  import { Label } from './ui/label/index.js';
  import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
  const mask = $derived(editor.maskDocument);
  const selectedBox = $derived(mask.selectedBox);
  const replayMs = $derived(editor.currentReplayMs);

  const modes: { value: MaskMode; label: string; hint: string }[] = [
    { value: 'blacklist', label: '隱藏內部', hint: '黑名單：隱藏位於作用中遮罩盒內的方塊' },
    { value: 'whitelist', label: '僅顯示內部', hint: '白名單：僅顯示位於作用中遮罩盒內的方塊（無作用盒時不隱藏）' },
    { value: 'off', label: '停用', hint: '暫時停用所有方塊遮罩（保留已建立的遮罩盒）' },
  ];

  const axes = [
    { idx: 0 as const, label: 'X', color: '#ff3352' },
    { idx: 1 as const, label: 'Y', color: '#8bdc00' },
    { idx: 2 as const, label: 'Z', color: '#2890ff' },
  ];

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

<div class="mcr:flex mcr:h-8 mcr:shrink-0 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border mcr:bg-popover mcr:px-3">
  <BoxSelect class="mcr:h-3.5 mcr:w-3.5 mcr:text-[#ffaa40]" />
  <span class="mcr:text-xs mcr:font-semibold mcr:text-foreground">方塊遮罩</span>
  <span data-control="maskBoxCount" class="mcr:ml-auto mcr:font-mono mcr:text-[11px] mcr:text-muted-foreground">
    {mask.enabledCount} / {mask.schedule.boxes.length} 啟用
  </span>
</div>

<div class="mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:gap-2.5 mcr:overflow-y-auto mcr:p-2.5">
  <!-- Mode Toggle -->
  <div class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted mcr:p-2">
    <div class="mcr:flex mcr:items-center mcr:justify-between">
      <span class="mcr:text-[11px] mcr:font-semibold mcr:text-foreground">遮罩模式</span>
      {#if editor.preview.online && mask.bridgeHidden && !mask.bridgeError && mask.schedule.mode !== 'off'}
        <Badge variant="outline" data-control="maskHiddenBadge" class="mcr:h-4 mcr:px-1.5 mcr:text-[10px]">
          預覽中已隱藏 {mask.bridgeHidden} 格
        </Badge>
      {/if}
    </div>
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
      {#each modes as mode (mode.value)}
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
  </div>

  {#if mask.bridgeError}
    <div
      data-control="maskBridgeError"
      class="mcr:flex mcr:items-start mcr:gap-2 mcr:rounded-md mcr:border mcr:border-warning/60 mcr:bg-warning/15 mcr:p-2 mcr:text-[11px] mcr:leading-snug mcr:text-warning"
    >
      <AlertTriangle class="mcr:mt-0.5 mcr:h-3.5 mcr:w-3.5 mcr:shrink-0" />
      <span>{mask.bridgeError}</span>
    </div>
  {/if}

  <!-- Box List -->
  <div class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted mcr:p-2">
    <div class="mcr:flex mcr:items-center mcr:gap-1.5">
      <span class="mcr:text-[11px] mcr:font-semibold mcr:text-foreground">遮罩盒清單</span>
      <span class="mcr:flex-1"></span>
      <Tip text="在 3D 地形上拖曳繪製新遮罩盒">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="maskDrawBox"
            variant={editor.viewport.maskBox ? 'primary' : 'default'}
            size="xs"
            class="mcr:h-6 mcr:px-2"
            onclick={() => editor.setViewportTransformMode(editor.viewport.maskBox ? 'move' : 'maskBox')}
          >
            <BoxSelect class="mcr:h-3 mcr:w-3" />
            <span>繪製</span>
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
            class="mcr:h-6 mcr:px-2"
            onclick={() => editor.addMaskBoxNearCamera()}
          >
            <Plus class="mcr:h-3 mcr:w-3" />
            <span>新增</span>
          </Button>
        {/snippet}
      </Tip>
    </div>

    {#if !mask.schedule.boxes.length}
      <p class="mcr:rounded-sm mcr:border mcr:border-dashed mcr:border-border mcr:bg-row/60 mcr:px-2.5 mcr:py-3 mcr:text-center mcr:text-[11px] mcr:leading-relaxed mcr:text-muted-foreground">
        尚未建立遮罩盒。點上方「繪製」在 3D 地形拖曳，或點「新增」快速建立。
      </p>
    {:else}
      <div data-control="maskBoxList" class="mcr:flex mcr:flex-col mcr:gap-1">
        {#each mask.schedule.boxes as box (box.id)}
          {@const selected = box.id === mask.selectedId}
          {@const active = mask.schedule.mode !== 'off' && isBoxActiveAt(box, replayMs)}
          <div
            data-mask-box-row={box.id}
            role="button"
            tabindex="0"
            class={`mcr:flex mcr:items-center mcr:gap-1.5 mcr:rounded-sm mcr:border mcr:px-1.5 mcr:py-1 mcr:transition-colors ${
              selected
                ? 'mcr:border-[#ffaa40]/80 mcr:bg-row'
                : 'mcr:border-border/70 mcr:bg-row/50 mcr:hover:border-border-strong'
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
              class={`mcr:h-2 mcr:w-2 mcr:shrink-0 mcr:rounded-[2px] ${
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
              class="mcr:min-w-0 mcr:flex-1 mcr:truncate mcr:rounded-[3px] mcr:border mcr:border-transparent mcr:bg-transparent mcr:px-1 mcr:py-0.5 mcr:text-[12px] mcr:text-foreground mcr:outline-none mcr:focus:border-border-strong mcr:focus:bg-popover"
              onclick={e => {
                e.stopPropagation();
                editor.selectMaskBox(box.id, false);
              }}
              onchange={e => mask.renameBox(box.id, (e.currentTarget as HTMLInputElement).value)}
              onkeydown={e => {
                if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur();
              }}
            />
            <span class="mcr:shrink-0 mcr:font-mono mcr:text-[10px] mcr:text-muted-foreground">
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
  </div>

  <!-- Selected Box Details -->
  {#if selectedBox}
    {@const dims = maskBoxDimensions(selectedBox)}
    {@const activeNow = mask.schedule.mode !== 'off' && isBoxActiveAt(selectedBox, replayMs)}
    <div data-control="maskSelectedEditor" class="mcr:flex mcr:flex-col mcr:gap-2.5 mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted mcr:p-2">
      <div class="mcr:flex mcr:items-center mcr:gap-1.5">
        <span class="mcr:text-[11px] mcr:font-semibold mcr:text-foreground">範圍座標（含端點）</span>
        <span class="mcr:ml-auto mcr:font-mono mcr:text-[10px] mcr:text-muted-foreground">
          {dims[0]}×{dims[1]}×{dims[2]} 格
        </span>
      </div>

      <!-- Min / Max joined XYZ fields -->
      <div class="mcr:flex mcr:flex-col mcr:gap-1.5">
        <div class="mcr:flex mcr:flex-col mcr:gap-1">
          <Label class="mcr:text-[11px] mcr:text-muted-foreground">最小角 (Min)</Label>
          <div class="mcr:grid mcr:grid-cols-3 mcr:gap-1">
            {#each axes as ax (ax.idx)}
              <div class="mcr:flex mcr:h-[26px] mcr:items-center mcr:overflow-hidden mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row">
                <span
                  class="mcr:flex mcr:h-full mcr:w-5 mcr:shrink-0 mcr:items-center mcr:justify-center mcr:font-mono mcr:text-[10px] mcr:font-semibold mcr:text-muted-foreground"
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
                  class="mcr:h-full mcr:w-full mcr:min-w-0 mcr:border-0 mcr:bg-transparent mcr:px-1.5 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums mcr:text-foreground mcr:outline-none"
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
              <div class="mcr:flex mcr:h-[26px] mcr:items-center mcr:overflow-hidden mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row">
                <span
                  class="mcr:flex mcr:h-full mcr:w-5 mcr:shrink-0 mcr:items-center mcr:justify-center mcr:font-mono mcr:text-[10px] mcr:font-semibold mcr:text-muted-foreground"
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
                  class="mcr:h-full mcr:w-full mcr:min-w-0 mcr:border-0 mcr:bg-transparent mcr:px-1.5 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums mcr:text-foreground mcr:outline-none"
                  onchange={e => commitCoord(selectedBox, 'max', ax.idx, (e.currentTarget as HTMLInputElement).value)}
                />
              </div>
            {/each}
          </div>
        </div>
      </div>

      <!-- Time Range -->
      <div class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:border-t mcr:border-border mcr:pt-2">
        <div class="mcr:flex mcr:items-center mcr:justify-between">
          <span class="mcr:text-[11px] mcr:font-semibold mcr:text-foreground">作用時間區間（錄影秒數）</span>
          <Badge
            data-control="maskBoxActiveBadge"
            variant="outline"
            class={`mcr:h-4 mcr:px-1.5 mcr:text-[10px] ${
              activeNow
                ? 'mcr:border-[#ffaa40]/70 mcr:bg-[#ffaa40]/15 mcr:text-[#ffaa40]'
                : 'mcr:text-muted-foreground'
            }`}
          >
            {activeNow ? '目前作用中' : '目前未作用'}
          </Badge>
        </div>

        <div class="mcr:flex mcr:items-center mcr:gap-1">
          <Label for={editor.id('maskFromSec')} class="mcr:w-10 mcr:shrink-0 mcr:text-[11px] mcr:text-muted-foreground">起點</Label>
          <Input
            id={editor.id('maskFromSec')}
            data-control="maskFromSec"
            type="number"
            step="0.05"
            min="0"
            placeholder="開頭（不限）"
            value={fmtSec(selectedBox.from_ms)}
            class="mcr:h-[26px] mcr:flex-1 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
            onchange={e => commitRangeInput(selectedBox, 'from_ms', (e.currentTarget as HTMLInputElement).value)}
          />
          <Tip text="設為目前播放頭對應的錄影時間">
            {#snippet children(props)}
              <Button
                {...props}
                data-control="maskFromNow"
                variant="default"
                size="xs"
                class="mcr:h-[26px] mcr:px-1.5"
                onclick={() => setBoundToPlayhead(selectedBox, 'from_ms')}
              >
                <Clock class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
                <span>播放頭</span>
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
                class="mcr:h-[26px] mcr:w-[26px]"
                onclick={() => mask.setBoxRange(selectedBox.id, null, selectedBox.to_ms)}
              >
                <X class="mcr:h-3 w-3" />
              </Button>
            {/snippet}
          </Tip>
        </div>

        <div class="mcr:flex mcr:items-center mcr:gap-1">
          <Label for={editor.id('maskToSec')} class="mcr:w-10 mcr:shrink-0 mcr:text-[11px] mcr:text-muted-foreground">終點</Label>
          <Input
            id={editor.id('maskToSec')}
            data-control="maskToSec"
            type="number"
            step="0.05"
            min="0"
            placeholder="結尾（不限）"
            value={fmtSec(selectedBox.to_ms)}
            class="mcr:h-[26px] mcr:flex-1 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
            onchange={e => commitRangeInput(selectedBox, 'to_ms', (e.currentTarget as HTMLInputElement).value)}
          />
          <Tip text="設為目前播放頭對應的錄影時間">
            {#snippet children(props)}
              <Button
                {...props}
                data-control="maskToNow"
                variant="default"
                size="xs"
                class="mcr:h-[26px] mcr:px-1.5"
                onclick={() => setBoundToPlayhead(selectedBox, 'to_ms')}
              >
                <Clock class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
                <span>播放頭</span>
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
                class="mcr:h-[26px] mcr:w-[26px]"
                onclick={() => mask.setBoxRange(selectedBox.id, selectedBox.from_ms, null)}
              >
                <X class="mcr:h-3 w-3" />
              </Button>
            {/snippet}
          </Tip>
        </div>

        <p class="mcr:text-[10px] mcr:leading-relaxed mcr:text-muted-foreground">
          在 3D 視埠拖曳橘色面控制點調整尺寸，拖曳盒體移動（按住 Shift 調整 Y 軸），或在時間軸遮罩列拖曳區間條。
        </p>
      </div>
    </div>
  {/if}
</div>
