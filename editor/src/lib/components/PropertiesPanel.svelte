<script lang="ts">
  import { getEditor } from '../state/editor-view.svelte.js';
  import FollowPanel from './FollowPanel.svelte';
  import MaskPanel from './MaskPanel.svelte';
  import ReplayContext from './ReplayContext.svelte';
  import { Button } from './ui/button/index.js';
  import { Input } from './ui/input/index.js';
  import Kbd from './ui/kbd.svelte';
  import { Label } from './ui/label/index.js';
  import { InspectorSection } from './ui/section/index.js';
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

  const maskTabHint = $derived.by(() => {
    editor.maskDocument.revision;
    const s = editor.maskDocument.schedule;
    const parts: string[] = [];
    if (s.block_mode !== 'off' && s.blocks.length > 0) {
      parts.push(`${s.block_mode === 'blacklist' ? '黑名單' : '白名單'} ${s.blocks.length} 種方塊`);
    }
    if (editor.maskDocument.enabledCount > 0) {
      parts.push(`已啟用 ${editor.maskDocument.enabledCount} 個遮罩盒`);
    }
    return parts.length ? `方塊遮罩（${parts.join('、')}）` : '方塊遮罩';
  });
</script>

<Tabs
  value={editor.panel.tab}
  onValueChange={val => {
    if (val) editor.selectPropertyTab(val);
  }}
  orientation="horizontal"
  class="area area-props mcr:flex mcr:min-h-0 mcr:min-w-0 mcr:flex-col mcr:overflow-hidden mcr:border mcr:border-border mcr:bg-card"
>
  <TabsList aria-label="屬性分頁" class="prop-tabs mcr:w-full mcr:justify-start">
    <TabsTrigger
      data-control="tabKey"
      data-prop-tab="viewKeyPane"
      value="viewKeyPane"
    >
      關鍵影格
    </TabsTrigger>

    <TabsTrigger
      data-control="tabContext"
      data-prop-tab="viewContextPane"
      value="viewContextPane"
    >
      錄影
    </TabsTrigger>

    <Tip text={maskTabHint} side="bottom">
      {#snippet children(props)}
        <span {...props} class="mcr:inline-flex">
          <TabsTrigger
            data-control="tabMask"
            data-prop-tab="viewMaskPane"
            value="viewMaskPane"
          >
            <span>遮罩</span>
            {#if editor.maskDocument.isActive}
              <span
                data-control="maskTabDot"
                class="mcr:h-1.5 mcr:w-1.5 mcr:rounded-full mcr:bg-[#e09030]"
              ></span>
            {/if}
          </TabsTrigger>
        </span>
      {/snippet}
    </Tip>

    <span class="mcr:flex-1"></span>
    <span
      data-control="keyCount"
      hidden={editor.panel.tab !== 'viewKeyPane'}
      class="mcr:shrink-0 mcr:text-[11px] mcr:tabular-nums mcr:text-muted-foreground"
    >
      {editor.keyLabel}
    </span>
    <span
      data-control="maskBoxCount"
      hidden={editor.panel.tab !== 'viewMaskPane'}
      class="mcr:shrink-0 mcr:text-[11px] mcr:tabular-nums mcr:text-muted-foreground"
    >
      {editor.maskDocument.enabledCount} / {editor.maskDocument.schedule.boxes.length} 啟用
    </span>
  </TabsList>

  <div class="prop-body mcr:flex mcr:min-h-0 mcr:min-w-0 mcr:flex-1 mcr:flex-col mcr:overflow-hidden">
    <TabsContent
      value="viewKeyPane"
      data-control="viewKeyPane"
      class="prop-pane mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:overflow-hidden mcr:data-[state=inactive]:hidden"
    >
      <div class="mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:overflow-y-auto">
        <div class="mcr:grid mcr:grid-cols-3 mcr:gap-1.5 mcr:border-b mcr:border-border mcr:px-2.5 mcr:py-1.5">
          <Tip text="播放頭移到此影格">
            {#snippet children(props)}
              <Button {...props} data-control="jumpKey" variant="default" size="xs" onclick={() => editor.jumpToSelectedKey()}>
                跳至影格
              </Button>
            {/snippet}
          </Tip>
          <Tip text="複製選取影格" shortcut="Shift D">
            {#snippet children(props)}
              <Button {...props} data-control="dupKey" variant="default" size="xs" onclick={() => editor.duplicateSelectedKey()}>
                複製
              </Button>
            {/snippet}
          </Tip>
          <Tip text="讓此影格對準最近的玩家">
            {#snippet children(props)}
              <Button {...props} data-control="aimNearestPlayer" variant="default" size="xs" onclick={() => editor.aimNearestPlayer()}>
                看向玩家
              </Button>
            {/snippet}
          </Tip>
        </div>

        <InspectorSection title="插值手把" open>
          {#snippet headerRight()}
            <Kbd>V</Kbd>
          {/snippet}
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
                      class={editor.tangent === mode.value ? 'active mcr:h-5 mcr:w-full' : 'mcr:h-5 mcr:w-full'}
                    >
                      {mode.label}
                    </ToggleGroupItem>
                  </span>
                {/snippet}
              </Tip>
            {/each}
          </ToggleGroup>
        </InspectorSection>

        <FollowPanel />

        <div data-control="fields" class="mcr:flex mcr:flex-col">
          {#key editor.fields}
            {#each editor.fields as group (group.label)}
              <InspectorSection title={group.label} value={group.detail} open>
                {#each group.fields as field (field.name)}
                  <div class="mcr:grid mcr:h-6 mcr:grid-cols-[80px_minmax(0,1fr)] mcr:items-center mcr:gap-2">
                    <Label
                      for={editor.id('field-' + field.name)}
                      class="mcr:flex mcr:items-center mcr:gap-1.5 mcr:truncate mcr:text-[12px] mcr:text-muted-foreground"
                    >
                      {#if field.color}
                        <span class="mcr:h-2.5 mcr:w-0.5 mcr:shrink-0" style:background={field.color}></span>
                      {/if}
                      <span class="mcr:truncate">{field.label}</span>
                    </Label>
                    <Input
                      id={editor.id('field-' + field.name)}
                      data-field={field.name}
                      type="number"
                      step={field.step}
                      value={field.value}
                      class="mcr:h-6 mcr:px-2 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
                      onchange={event => {
                        editor.editField(field.name, event.currentTarget.value);
                        const current = editor.fields.flatMap(g => g.fields).find(f => f.name === field.name);
                        if (current) event.currentTarget.value = String(current.value);
                      }}
                    />
                  </div>
                {/each}
              </InspectorSection>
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
      <div class="mcr:flex mcr:min-h-0 mcr:flex-1 mcr:flex-col mcr:overflow-y-auto">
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
  </div>
</Tabs>
