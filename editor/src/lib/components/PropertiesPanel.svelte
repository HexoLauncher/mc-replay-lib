<script lang="ts">
  import BoxSelect from '@lucide/svelte/icons/box-select';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Copy from '@lucide/svelte/icons/copy';
  import Crosshair from '@lucide/svelte/icons/crosshair';
  import Diamond from '@lucide/svelte/icons/diamond';
  import Film from '@lucide/svelte/icons/film';
  import List from '@lucide/svelte/icons/list';
  import LocateFixed from '@lucide/svelte/icons/locate-fixed';
  import Upload from '@lucide/svelte/icons/upload';
  import { getEditor } from '../state/editor-view.svelte.js';
  import FollowPanel from './FollowPanel.svelte';
  import MaskPanel from './MaskPanel.svelte';
  import ReplayContext from './ReplayContext.svelte';
  import { Badge } from './ui/badge/index.js';
  import { Button } from './ui/button/index.js';
  import { Input } from './ui/input/index.js';
  import Kbd from './ui/kbd.svelte';
  import { Label } from './ui/label/index.js';
  import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs/index.js';
  import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();

  const tangentModes = [
    { value: 'smooth', label: '自動', hint: 'Auto Clamped：自動平滑且不超調' },
    { value: 'aligned', label: '對齊', hint: 'Aligned：左右手把對齊' },
    { value: 'free', label: '自由', hint: 'Free：左右手把獨立' },
    { value: 'linear', label: '向量', hint: 'Vector：直線插值' },
  ] as const;
</script>

<Tabs
  value={editor.panel.tab}
  onValueChange={val => {
    if (val) editor.selectPropertyTab(val);
  }}
  orientation="vertical"
  class="area area-props mcr:flex mcr:min-h-0 mcr:min-w-0 mcr:flex-row mcr:overflow-hidden mcr:rounded-sm mcr:border mcr:border-border mcr:bg-card"
>
  <TabsList
    aria-label="屬性分頁"
    class="prop-tabs mcr:flex mcr:h-full mcr:w-10 mcr:shrink-0 mcr:flex-col mcr:items-center mcr:justify-start mcr:gap-1 mcr:rounded-none mcr:border-r mcr:border-border mcr:bg-popover mcr:px-1 mcr:py-1.5"
  >
    <Tip text="關鍵影格" side="left">
      {#snippet children(props)}
        <span {...props} class="mcr:inline-flex">
          <TabsTrigger
            data-control="tabKey"
            data-prop-tab="viewKeyPane"
            value="viewKeyPane"
            aria-label="關鍵影格"
            class="mcr:relative mcr:h-8 mcr:w-8 mcr:p-0 mcr:data-[state=active]:bg-primary-soft mcr:data-[state=active]:text-primary mcr:data-[state=active]:shadow-[inset_2px_0_0_var(--mcr-primary)]"
          >
            <Diamond class="mcr:h-4 mcr:w-4" />
          </TabsTrigger>
        </span>
      {/snippet}
    </Tip>

    <Tip text="錄影：標記、玩家與事件" side="left">
      {#snippet children(props)}
        <span {...props} class="mcr:inline-flex">
          <TabsTrigger
            data-control="tabContext"
            data-prop-tab="viewContextPane"
            value="viewContextPane"
            aria-label="錄影：標記、玩家與事件"
            class="mcr:relative mcr:h-8 mcr:w-8 mcr:p-0 mcr:data-[state=active]:bg-primary-soft mcr:data-[state=active]:text-primary mcr:data-[state=active]:shadow-[inset_2px_0_0_var(--mcr-primary)]"
          >
            <List class="mcr:h-4 mcr:w-4" />
            <span
              data-control="contextCount"
              hidden={!editor.replayData.contextCount}
              class="mcr:absolute mcr:-right-0.5 mcr:-top-0.5 mcr:min-w-[14px] mcr:rounded-full mcr:bg-primary mcr:px-1 mcr:text-center mcr:font-mono mcr:text-[9px] mcr:font-bold mcr:leading-[14px] mcr:text-primary-foreground"
            >
              {editor.replayData.contextCount}
            </span>
          </TabsTrigger>
        </span>
      {/snippet}
    </Tip>

    <Tip text="方塊遮罩" side="left">
      {#snippet children(props)}
        <span {...props} class="mcr:inline-flex">
          <TabsTrigger
            data-control="tabMask"
            data-prop-tab="viewMaskPane"
            value="viewMaskPane"
            aria-label="方塊遮罩"
            class="mcr:relative mcr:h-8 mcr:w-8 mcr:p-0 mcr:data-[state=active]:bg-primary-soft mcr:data-[state=active]:text-primary mcr:data-[state=active]:shadow-[inset_2px_0_0_var(--mcr-primary)]"
          >
            <BoxSelect class="mcr:h-4 mcr:w-4" />
            <span
              data-control="maskTabCount"
              hidden={!editor.maskDocument.schedule.boxes.length}
              class="mcr:absolute mcr:-right-0.5 mcr:-top-0.5 mcr:min-w-[14px] mcr:rounded-full mcr:bg-[#f15800] mcr:px-1 mcr:text-center mcr:font-mono mcr:text-[9px] mcr:font-bold mcr:leading-[14px] mcr:text-white"
            >
              {editor.maskDocument.schedule.boxes.length}
            </span>
          </TabsTrigger>
        </span>
      {/snippet}
    </Tip>

    <Tip text="參考影片" side="left">
      {#snippet children(props)}
        <span {...props} class="mcr:inline-flex">
          <TabsTrigger
            data-control="tabVideo"
            data-prop-tab="viewVideoPane"
            value="viewVideoPane"
            aria-label="參考影片"
            class="mcr:relative mcr:h-8 mcr:w-8 mcr:p-0 mcr:data-[state=active]:bg-primary-soft mcr:data-[state=active]:text-primary mcr:data-[state=active]:shadow-[inset_2px_0_0_var(--mcr-primary)]"
          >
            <Film class="mcr:h-4 mcr:w-4" />
          </TabsTrigger>
        </span>
      {/snippet}
    </Tip>
  </TabsList>

  <div class="prop-body mcr:flex mcr:min-h-0 mcr:min-w-0 mcr:flex-1 mcr:flex-col mcr:overflow-hidden">
    <TabsContent
      value="viewKeyPane"
      data-control="viewKeyPane"
      class="prop-pane mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:overflow-hidden mcr:data-[state=inactive]:hidden"
    >
      <div class="mcr:flex mcr:h-8 mcr:shrink-0 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border mcr:bg-popover mcr:px-3">
        <Diamond class="mcr:h-3.5 mcr:w-3.5 mcr:text-primary" />
        <span class="mcr:text-xs mcr:font-semibold mcr:text-foreground">關鍵影格</span>
        <span data-control="keyCount" class="mcr:ml-auto mcr:font-mono mcr:text-[11px] mcr:text-muted-foreground">
          {editor.keyLabel}
        </span>
      </div>

      <div class="mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:gap-2.5 mcr:overflow-y-auto mcr:p-2.5">
        <div class="mcr:grid mcr:grid-cols-3 mcr:gap-1.5">
          <Tip text="播放頭移到此影格">
            {#snippet children(props)}
              <Button {...props} data-control="jumpKey" variant="default" size="xs" class="mcr:h-[26px]" onclick={() => editor.jumpToSelectedKey()}>
                <LocateFixed class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
                <span>跳至影格</span>
              </Button>
            {/snippet}
          </Tip>
          <Tip text="複製選取影格" shortcut="Shift D">
            {#snippet children(props)}
              <Button {...props} data-control="dupKey" variant="default" size="xs" class="mcr:h-[26px]" onclick={() => editor.duplicateSelectedKey()}>
                <Copy class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
                <span>複製</span>
              </Button>
            {/snippet}
          </Tip>
          <Tip text="讓此影格對準最近的玩家">
            {#snippet children(props)}
              <Button {...props} data-control="aimNearestPlayer" variant="default" size="xs" class="mcr:h-[26px]" onclick={() => editor.aimNearestPlayer()}>
                <Crosshair class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
                <span>看向玩家</span>
              </Button>
            {/snippet}
          </Tip>
        </div>

        <details class="mcr:group mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted" open>
          <summary class="mcr:flex mcr:cursor-pointer mcr:list-none mcr:items-center mcr:gap-1.5 mcr:px-2.5 mcr:py-1.5 mcr:text-[11px] mcr:font-semibold mcr:text-foreground mcr:select-none">
            <ChevronDown class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground mcr:transition-transform mcr:group-open:rotate-0 mcr:-rotate-90" />
            <span>插值手把</span>
            <Kbd class="mcr:ml-auto">V</Kbd>
          </summary>
          <div class="mcr:border-t mcr:border-border mcr:p-2">
            <ToggleGroup
              data-control="tangentModes"
              value={editor.tangent}
              onValueChange={val => {
                if (val) editor.applyTangentMode(val);
              }}
              class="mcr:grid mcr:w-full mcr:grid-cols-4"
            >
              {#each tangentModes as mode (mode.value)}
                <Tip text={mode.hint}>
                  {#snippet children(props)}
                    <span {...props} class="mcr:flex mcr:w-full">
                      <ToggleGroupItem
                        value={mode.value}
                        data-mode={mode.value}
                        class={editor.tangent === mode.value ? 'active mcr:h-6 mcr:w-full' : 'mcr:h-6 mcr:w-full'}
                      >
                        {mode.label}
                      </ToggleGroupItem>
                    </span>
                  {/snippet}
                </Tip>
              {/each}
            </ToggleGroup>
          </div>
        </details>

        <FollowPanel />

        <div data-control="fields" class="mcr:flex mcr:flex-col mcr:gap-2">
          {#key editor.fields}
            {#each editor.fields as group (group.label)}
              <div class="mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted mcr:p-2">
                <div class="mcr:mb-1.5 mcr:flex mcr:items-center mcr:justify-between mcr:gap-2">
                  <span class="mcr:text-[11px] mcr:font-semibold mcr:text-foreground">{group.label}</span>
                  {#if group.detail}
                    <span class="mcr:font-mono mcr:text-[10px] mcr:text-faint">{group.detail}</span>
                  {/if}
                </div>
                <div class="mcr:flex mcr:flex-col mcr:gap-1">
                  {#each group.fields as field (field.name)}
                    <div class="mcr:grid mcr:grid-cols-[88px_minmax(0,1fr)] mcr:items-center mcr:gap-2">
                      <Label
                        for={editor.id('field-' + field.name)}
                        class="mcr:flex mcr:items-center mcr:gap-1.5 mcr:truncate mcr:text-[12px] mcr:text-muted-foreground"
                      >
                        {#if field.color}
                          <span class="mcr:h-2.5 mcr:w-1 mcr:shrink-0 mcr:rounded-full" style:background={field.color}></span>
                        {/if}
                        <span class="mcr:truncate">{field.label}</span>
                      </Label>
                      <Input
                        id={editor.id('field-' + field.name)}
                        data-field={field.name}
                        type="number"
                        step={field.step}
                        value={field.value}
                        class="mcr:h-[26px] mcr:px-2 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
                        onchange={event => {
                          editor.editField(field.name, event.currentTarget.value);
                          const current = editor.fields.flatMap(g => g.fields).find(f => f.name === field.name);
                          if (current) event.currentTarget.value = String(current.value);
                        }}
                      />
                    </div>
                  {/each}
                </div>
              </div>
            {/each}
          {/key}
        </div>
      </div>
    </TabsContent>

    <TabsContent
      value="viewContextPane"
      data-control="viewContextPane"
      class="prop-pane mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:overflow-hidden mcr:data-[state=inactive]:hidden"
    >
      <div class="mcr:flex mcr:h-8 mcr:shrink-0 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border mcr:bg-popover mcr:px-3">
        <List class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
        <span class="mcr:text-xs mcr:font-semibold mcr:text-foreground">錄影</span>
      </div>
      <div class="mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:gap-2.5 mcr:overflow-y-auto mcr:p-2.5">
        <ReplayContext />
      </div>
    </TabsContent>

    <TabsContent
      value="viewMaskPane"
      data-control="viewMaskPane"
      class="prop-pane mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:overflow-hidden mcr:data-[state=inactive]:hidden"
    >
      <MaskPanel />
    </TabsContent>

    <TabsContent
      value="viewVideoPane"
      data-control="viewVideoPane"
      class="prop-pane mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:overflow-hidden mcr:data-[state=inactive]:hidden"
    >
      <div class="mcr:flex mcr:h-8 mcr:shrink-0 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border mcr:bg-popover mcr:px-3">
        <Film class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
        <span class="mcr:text-xs mcr:font-semibold mcr:text-foreground">參考影片</span>
      </div>
      <div class="mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:gap-2.5 mcr:overflow-y-auto mcr:p-2.5">
        <Button
          data-control="attachVideo"
          variant="default"
          size="sm"
          class="mcr:w-full"
          onclick={() => editor.refs.videoFile?.click()}
        >
          <Upload class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
          <span>載入影片檔…</span>
        </Button>
        <input
          data-control="videoFile"
          type="file"
          accept="video/*"
          hidden
          bind:this={editor.refs.videoFile}
          onchange={event => editor.attachVideoFile(event)}
        >
        <div class="mcr:relative mcr:aspect-video mcr:w-full mcr:overflow-hidden mcr:rounded-md mcr:border mcr:border-border mcr:bg-row">
          <video
            data-control="referenceVideo"
            preload="metadata"
            playsinline
            class="mcr:h-full mcr:w-full mcr:object-contain"
            bind:this={editor.refs.referenceVideo}
            onloadedmetadata={() => editor.syncVideo()}
          ></video>
          <div class="mcr:pointer-events-none mcr:absolute mcr:inset-x-2 mcr:bottom-2 mcr:flex mcr:flex-col mcr:items-start mcr:gap-1">
            <Badge data-control="videoLabel" variant="outline" class="mcr:bg-popover/85 mcr:text-[10px]">
              {editor.panel.videoLabel}
            </Badge>
            <Badge
              data-control="videoStale"
              variant="outline"
              hidden={!editor.panel.videoStale}
              class="mcr:border-warning/60 mcr:bg-warning/15 mcr:text-[10px] mcr:text-warning"
            >
              路徑已修改 · 影片需重新輸出
            </Badge>
          </div>
        </div>
        <p class="mcr:text-[11px] mcr:leading-relaxed mcr:text-muted-foreground">
          參考影片會跟著輸出時間同步播放，方便對照成品。
        </p>
      </div>
    </TabsContent>
  </div>
</Tabs>
