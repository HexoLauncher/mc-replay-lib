<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Clapperboard from '@lucide/svelte/icons/clapperboard';
  import Plus from '@lucide/svelte/icons/plus';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import X from '@lucide/svelte/icons/x';
  import { SHOTS } from '../core/follow.js';
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Button } from './ui/button/index.js';
  import { Checkbox } from './ui/checkbox/index.js';
  import { Input } from './ui/input/index.js';
  import { Label } from './ui/label/index.js';
  import { Select, SelectContent, SelectItem, SelectTrigger } from './ui/select/index.js';
  import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
  const automaticShots = ['close', 'side', 'lead', 'orbit'] as const;

  const currentTargetName = $derived(
    editor.follow.targets.find(t => t.key === editor.follow.target)?.name ?? '（錄影中沒有玩家）',
  );

  function shotHint(shot: string) {
    return Object.hasOwn(SHOTS, shot) ? SHOTS[shot as keyof typeof SHOTS].hint : '';
  }

  function shotLabel(shot: string) {
    return Object.hasOwn(SHOTS, shot) ? SHOTS[shot as keyof typeof SHOTS].label : shot;
  }

  function toggleAllowedShot(shot: string, checked: boolean) {
    const set = new Set(editor.follow.allowed);
    if (checked) set.add(shot);
    else set.delete(shot);
    editor.follow.allowed = [...set];
  }
</script>

<details class="mcr:group mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted" open>
  <summary class="mcr:flex mcr:cursor-pointer mcr:list-none mcr:items-center mcr:gap-1.5 mcr:px-2.5 mcr:py-1.5 mcr:text-[11px] mcr:font-semibold mcr:text-foreground mcr:select-none">
    <ChevronDown class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground mcr:transition-transform mcr:group-open:rotate-0 mcr:-rotate-90" />
    <span>跟隨玩家</span>
  </summary>

  <div class="mcr:flex mcr:flex-col mcr:gap-2 mcr:border-t mcr:border-border mcr:p-2">
    <div class="mcr:flex mcr:flex-col mcr:gap-1">
      <div class="mcr:grid mcr:grid-cols-[64px_minmax(0,1fr)] mcr:items-center mcr:gap-2">
        <Label for={editor.id('followTarget')} class="mcr:text-[12px] mcr:text-muted-foreground">目標</Label>
        <Tip text="要跟隨的玩家">
          {#snippet children(props)}
            <span {...props} class="mcr:flex mcr:min-w-0 mcr:w-full">
              <Select
                value={editor.follow.target}
                disabled={!editor.follow.targets.length}
                onValueChange={val => {
                  if (val) editor.follow.target = val;
                }}
              >
                <SelectTrigger
                  id={editor.id('followTarget')}
                  data-control="followTarget"
                  class="mcr:h-[26px] mcr:text-[12px]"
                >
                  {currentTargetName}
                </SelectTrigger>
                <SelectContent>
                  {#each editor.follow.targets as target (target.key)}
                    <SelectItem value={target.key} label={target.name} />
                  {/each}
                </SelectContent>
              </Select>
            </span>
          {/snippet}
        </Tip>
      </div>

      <div class="mcr:grid mcr:grid-cols-[64px_minmax(0,1fr)] mcr:items-center mcr:gap-2">
        <Label for={editor.id('followDistance')} class="mcr:text-[12px] mcr:text-muted-foreground">距離</Label>
        <Tip text="空拍機和玩家的基本距離（格）；各鏡頭會以它為基準拉近或拉遠">
          {#snippet children(props)}
            <Input
              {...props}
              id={editor.id('followDistance')}
              data-control="followDistance"
              type="number"
              step="0.5"
              min="1.5"
              bind:value={editor.follow.distance}
              class="mcr:h-[26px] mcr:px-2 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
            />
          {/snippet}
        </Tip>
      </div>

      <div class="mcr:grid mcr:grid-cols-[64px_minmax(0,1fr)] mcr:items-center mcr:gap-2">
        <Label for={editor.id('followElevation')} class="mcr:text-[12px] mcr:text-muted-foreground">高度角</Label>
        <Tip text="從玩家看向空拍機的仰角（度）：0 = 平視，越大越像俯拍">
          {#snippet children(props)}
            <Input
              {...props}
              id={editor.id('followElevation')}
              data-control="followElevation"
              type="number"
              step="1"
              min="-10"
              max="80"
              bind:value={editor.follow.elevation}
              class="mcr:h-[26px] mcr:px-2 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
            />
          {/snippet}
        </Tip>
      </div>

      <div class="mcr:grid mcr:grid-cols-[64px_minmax(0,1fr)] mcr:items-center mcr:gap-2">
        <Label for={editor.id('followSmooth')} class="mcr:text-[12px] mcr:text-muted-foreground">柔和度</Label>
        <Tip text="0–100：越高，空拍機轉向和移動越平順，但反應越慢">
          {#snippet children(props)}
            <Input
              {...props}
              id={editor.id('followSmooth')}
              data-control="followSmooth"
              type="number"
              step="1"
              min="0"
              max="100"
              bind:value={editor.follow.softness}
              class="mcr:h-[26px] mcr:px-2 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
            />
          {/snippet}
        </Tip>
      </div>
    </div>

    <div class="mcr:flex mcr:items-center mcr:justify-between mcr:gap-2">
      <div class="mcr:flex mcr:items-center mcr:gap-2">
        <span class="mcr:text-[12px] mcr:text-muted-foreground">側邊</span>
        <ToggleGroup
          data-control="followSide"
          value={editor.follow.side}
          onValueChange={val => {
            if (val === 'right' || val === 'left') editor.follow.setSide(val);
          }}
        >
          <Tip text="側拍、環繞與拉近時，空拍機在玩家右側">
            {#snippet children(props)}
              <span {...props} class="mcr:inline-flex">
                <ToggleGroupItem
                  value="right"
                  data-side="right"
                  class={editor.follow.side === 'right' ? 'active mcr:h-5 mcr:px-2.5' : 'mcr:h-5 mcr:px-2.5'}
                >
                  右
                </ToggleGroupItem>
              </span>
            {/snippet}
          </Tip>
          <Tip text="側拍、環繞與拉近時，空拍機在玩家左側">
            {#snippet children(props)}
              <span {...props} class="mcr:inline-flex">
                <ToggleGroupItem
                  value="left"
                  data-side="left"
                  class={editor.follow.side === 'left' ? 'active mcr:h-5 mcr:px-2.5' : 'mcr:h-5 mcr:px-2.5'}
                >
                  左
                </ToggleGroupItem>
              </span>
            {/snippet}
          </Tip>
        </ToggleGroup>
      </div>

      <Tip text="依錄影中的方塊避開牆壁、樹葉與地形，並確保看得到玩家">
        {#snippet children(props)}
          <div {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5">
            <Checkbox id={editor.id('followAvoid')} data-control="followAvoid" bind:checked={editor.follow.avoid} />
            <Label for={editor.id('followAvoid')} class="mcr:cursor-pointer mcr:text-[12px] mcr:text-foreground">避開障礙</Label>
          </div>
        {/snippet}
      </Tip>
    </div>

    <ToggleGroup
      data-control="followPlanMode"
      value={editor.follow.planMode}
      onValueChange={val => {
        if (val === 'auto' || val === 'manual') editor.follow.setPlanMode(val);
      }}
      class="mcr:grid mcr:w-full mcr:grid-cols-2"
    >
      <Tip text="依玩家的移動自動安排鏡頭：移動時跟拍、停下時拉近或環繞、長段移動穿插側拍與迎面">
        {#snippet children(props)}
          <span {...props} class="mcr:flex mcr:w-full">
            <ToggleGroupItem
              value="auto"
              data-plan="auto"
              class={editor.follow.planMode === 'auto' ? 'active mcr:h-6 mcr:w-full' : 'mcr:h-6 mcr:w-full'}
            >
              自動規劃
            </ToggleGroupItem>
          </span>
        {/snippet}
      </Tip>
      <Tip text="自己決定每一段用哪種鏡頭">
        {#snippet children(props)}
          <span {...props} class="mcr:flex mcr:w-full">
            <ToggleGroupItem
              value="manual"
              data-plan="manual"
              class={editor.follow.planMode === 'manual' ? 'active mcr:h-6 mcr:w-full' : 'mcr:h-6 mcr:w-full'}
            >
              手動規劃
            </ToggleGroupItem>
          </span>
        {/snippet}
      </Tip>
    </ToggleGroup>

    <div
      data-control="followAutoOptions"
      hidden={editor.follow.planMode !== 'auto'}
      class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row mcr:p-2"
    >
      <Tip text="開頭 3.5 秒從遠處高空飛向玩家（範圍至少 15 秒時）">
        {#snippet children(props)}
          <div {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5">
            <Checkbox id={editor.id('followOpening')} data-control="followOpening" bind:checked={editor.follow.opening} />
            <Label for={editor.id('followOpening')} class="mcr:cursor-pointer mcr:text-[12px] mcr:text-foreground">開場飛入</Label>
          </div>
        {/snippet}
      </Tip>

      <Tip text="最後約 6 秒一邊拍著玩家一邊後退升高，帶出全景（範圍至少 15 秒時）">
        {#snippet children(props)}
          <div {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5">
            <Checkbox id={editor.id('followEnding')} data-control="followEnding" bind:checked={editor.follow.ending} />
            <Label for={editor.id('followEnding')} class="mcr:cursor-pointer mcr:text-[12px] mcr:text-foreground">結尾飛離全景</Label>
          </div>
        {/snippet}
      </Tip>

      <div
        data-control="followAllowed"
        class="mcr:mt-0.5 mcr:grid mcr:grid-cols-2 mcr:gap-1.5 mcr:border-t mcr:border-border/70 mcr:pt-1.5"
      >
        {#each automaticShots as shot (shot)}
          <Tip text={SHOTS[shot].hint}>
            {#snippet children(props)}
              <div {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5">
                <Checkbox
                  id={editor.id('followAllowed-' + shot)}
                  data-shot={shot}
                  checked={editor.follow.allowed.includes(shot)}
                  onCheckedChange={checked => toggleAllowedShot(shot, Boolean(checked))}
                />
                <Label for={editor.id('followAllowed-' + shot)} class="mcr:cursor-pointer mcr:text-[12px] mcr:text-foreground">
                  {SHOTS[shot].label}
                </Label>
              </div>
            {/snippet}
          </Tip>
        {/each}
      </div>
    </div>

    <div
      data-control="followManual"
      hidden={editor.follow.planMode !== 'manual'}
      class="mcr:flex mcr:flex-col mcr:gap-2 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row mcr:p-2"
    >
      <div data-control="followShots" class="follow-shots mcr:flex mcr:flex-col mcr:gap-1">
        {#each editor.follow.shots as shot, index}
          <div class="follow-shot mcr:grid mcr:grid-cols-[58px_minmax(0,1fr)_24px] mcr:items-center mcr:gap-1" data-index={index}>
            <Tip text="這段鏡頭從範圍開始後第幾秒開始（輸出時間）">
              {#snippet children(props)}
                <Input
                  {...props}
                  type="number"
                  step="0.5"
                  min="0"
                  value={Number(shot.at.toFixed(2))}
                  data-field="at"
                  disabled={index === 0}
                  class="mcr:h-6 mcr:px-1.5 mcr:text-right mcr:font-mono mcr:text-[11px] mcr:tabular-nums"
                  onchange={event => editor.follow.updateShot(index, 'at', event.currentTarget.value)}
                />
              {/snippet}
            </Tip>

            <Tip text={shotHint(shot.shot)}>
              {#snippet children(props)}
                <span {...props} class="mcr:flex mcr:min-w-0 mcr:w-full">
                  <Select
                    value={shot.shot}
                    onValueChange={val => {
                      if (val) editor.follow.updateShot(index, 'shot', val);
                    }}
                  >
                    <SelectTrigger data-field="shot" class="mcr:h-6 mcr:px-2 mcr:text-[11px]">
                      {shotLabel(shot.shot)}
                    </SelectTrigger>
                    <SelectContent>
                      {#each Object.entries(SHOTS) as [key, option] (key)}
                        <SelectItem value={key} label={option.label} />
                      {/each}
                    </SelectContent>
                  </Select>
                </span>
              {/snippet}
            </Tip>

            <Tip text="刪除這段鏡頭">
              {#snippet children(props)}
                <Button
                  {...props}
                  variant="ghost"
                  size="icon"
                  data-remove
                  aria-label="刪除這段鏡頭"
                  disabled={editor.follow.shots.length < 2}
                  class="mcr:h-6 mcr:w-6 mcr:text-muted-foreground mcr:hover:text-destructive"
                  onclick={() => editor.follow.removeShot(index)}
                >
                  <X class="mcr:h-3.5 mcr:w-3.5" />
                </Button>
              {/snippet}
            </Tip>
          </div>
        {/each}
      </div>

      <div class="mcr:grid mcr:grid-cols-2 mcr:gap-1.5">
        <Tip text="在最後加入一段鏡頭">
          {#snippet children(props)}
            <Button {...props} data-control="followAddShot" variant="default" size="xs" class="mcr:h-[26px]" onclick={() => editor.follow.addShot()}>
              <Plus class="mcr:h-3 mcr:w-3" />
              <span>新增鏡頭</span>
            </Button>
          {/snippet}
        </Tip>
        <Tip text="用自動規劃的結果當作起點，再自己修改">
          {#snippet children(props)}
            <Button {...props} data-control="followFromAuto" variant="default" size="xs" class="mcr:h-[26px]" onclick={() => editor.generateFollowFromAuto()}>
              <Sparkles class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
              <span>從自動規劃產生</span>
            </Button>
          {/snippet}
        </Tip>
      </div>
    </div>

    <p data-control="followRangeLabel" class="mcr:text-[11px] mcr:leading-snug mcr:text-muted-foreground">
      {editor.follow.rangeLabel}
    </p>

    <Tip text="把範圍內的鏡頭換成空拍機跟拍玩家的關鍵影格（每 0.1 秒一個）；錄影時間與 FOV 不變">
      {#snippet children(props)}
        <Button
          {...props}
          data-control="followBake"
          variant="primary"
          size="sm"
          class="mcr:w-full"
          disabled={!editor.follow.targets.length}
          onclick={() => editor.bakeFollow()}
        >
          <Clapperboard class="mcr:h-3.5 mcr:w-3.5" />
          <span>烘焙跟隨鏡頭</span>
        </Button>
      {/snippet}
    </Tip>
  </div>
</details>
