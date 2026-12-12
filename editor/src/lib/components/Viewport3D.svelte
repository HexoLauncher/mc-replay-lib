<script lang="ts">
  import Box from '@lucide/svelte/icons/box';
  import BoxSelect from '@lucide/svelte/icons/box-select';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Contrast from '@lucide/svelte/icons/contrast';
  import Crosshair from '@lucide/svelte/icons/crosshair';
  import Eye from '@lucide/svelte/icons/eye';
  import Layers from '@lucide/svelte/icons/layers';
  import Move from '@lucide/svelte/icons/move';
  import Navigation from '@lucide/svelte/icons/navigation';
  import Plus from '@lucide/svelte/icons/plus';
  import RotateCw from '@lucide/svelte/icons/rotate-cw';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import Video from '@lucide/svelte/icons/video';
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Button } from './ui/button/index.js';
  import { Checkbox } from './ui/checkbox/index.js';
  import Kbd from './ui/kbd.svelte';
  import { Label } from './ui/label/index.js';
  import { Select, SelectContent, SelectItem, SelectTrigger } from './ui/select/index.js';
  import { Separator } from './ui/separator/index.js';
  import { Slider } from './ui/slider/index.js';
  import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group/index.js';
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
  } from './ui/dropdown-menu/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
</script>

<section class="area area-view mcr:flex mcr:min-h-0 mcr:min-w-0 mcr:flex-col mcr:overflow-hidden mcr:rounded-sm mcr:border mcr:border-border mcr:bg-card">
  <div class="area-header mcr:flex mcr:h-8 mcr:shrink-0 mcr:items-center mcr:gap-1.5 mcr:border-b mcr:border-border mcr:bg-popover mcr:px-2">
    <Tip text="3D 視埠">
      {#snippet children(props)}
        <span {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5 mcr:px-1 mcr:text-xs mcr:font-semibold mcr:text-foreground mcr:whitespace-nowrap">
          <Box class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
          <span>3D 視埠</span>
        </span>
      {/snippet}
    </Tip>

    <DropdownMenu>
      <DropdownMenuTrigger class="mcr:h-6 mcr:px-2 mcr:text-xs">
        <Eye class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
        <span>視圖</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem data-vp-axis="+Y" onSelect={() => editor.snapViewportAxis('+Y')}>
          <span>頂視圖</span>
          <Kbd>7</Kbd>
        </DropdownMenuItem>
        <DropdownMenuItem data-vp-axis="-Z" onSelect={() => editor.snapViewportAxis('-Z')}>
          <span>前視圖</span>
          <Kbd>1</Kbd>
        </DropdownMenuItem>
        <DropdownMenuItem data-vp-axis="+X" onSelect={() => editor.snapViewportAxis('+X')}>
          <span>右視圖</span>
          <Kbd>3</Kbd>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-control="vpOrthoBtn"
          class={editor.viewport.ortho && !editor.viewport.camera ? 'active-mode mcr:text-primary' : ''}
          onSelect={() => editor.toggleViewportOrtho()}
        >
          <span>{editor.viewport.shading ? (editor.viewport.ortho ? '切換為透視' : '切換為正交') : '透視 / 正交'}</span>
          <Kbd>5</Kbd>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem data-control="resetPathView" onSelect={() => editor.frameViewportPath()}>
          <span>框選全部路徑</span>
          <Kbd>Home</Kbd>
        </DropdownMenuItem>
        <DropdownMenuItem data-control="reloadTerrain" onSelect={() => editor.reloadTerrain()}>
          <span>重新載入地形</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>

    <DropdownMenu>
      <DropdownMenuTrigger data-control="vpAddMenu" class="mcr:h-6 mcr:px-2 mcr:text-xs">
        <Plus class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
        <span>新增</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem data-control="addMaskBoxDraw" onSelect={() => editor.setViewportTransformMode('maskBox')}>
          <BoxSelect class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
          <span>繪製遮罩盒（在地形上拖曳）</span>
        </DropdownMenuItem>
        <DropdownMenuItem data-control="addMaskBoxQuick" onSelect={() => editor.addMaskBoxNearCamera()}>
          <Plus class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
          <span>於鏡頭旁新增遮罩盒</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>

    <Tip text="在鏡頭視角下環繞／平移／飛行時直接移動攝影機（Lock Camera to View）">
      {#snippet children(props)}
        <div {...props} class="mcr:inline-flex mcr:items-center mcr:gap-1.5 mcr:px-1.5">
          <Checkbox
            id={editor.id('vpLockCam')}
            data-control="vpLockCam"
            checked={editor.viewport.locked}
            onCheckedChange={checked => editor.setViewportLockCamera(Boolean(checked))}
          />
          <Label for={editor.id('vpLockCam')} class="mcr:cursor-pointer mcr:text-xs mcr:text-foreground">鎖定鏡頭</Label>
        </div>
      {/snippet}
    </Tip>

    <span class="mcr:flex-1"></span>

    <DropdownMenu>
      <DropdownMenuTrigger class="mcr:h-6 mcr:px-2 mcr:text-xs">
        <Layers class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
        <span>疊加</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" class="mcr:flex mcr:min-w-[168px] mcr:flex-col mcr:gap-2 mcr:p-2.5">
        <div class="mcr:flex mcr:items-center mcr:gap-2">
          <Checkbox
            id={editor.id('showTerrain')}
            data-control="showTerrain"
            checked={editor.viewport.showTerrain}
            onCheckedChange={checked => editor.setShowTerrain(Boolean(checked))}
          />
          <Label for={editor.id('showTerrain')} class="mcr:cursor-pointer mcr:text-xs mcr:text-foreground">地形</Label>
        </div>
        <div class="mcr:flex mcr:items-center mcr:gap-2">
          <Checkbox
            id={editor.id('showEntities')}
            data-control="showEntities"
            checked={editor.viewport.showEntities}
            onCheckedChange={checked => editor.setShowEntities(Boolean(checked))}
          />
          <Label for={editor.id('showEntities')} class="mcr:cursor-pointer mcr:text-xs mcr:text-foreground">玩家 / 實體</Label>
        </div>
        <div class="mcr:flex mcr:items-center mcr:gap-2">
          <Checkbox
            id={editor.id('showGizmo')}
            data-control="showGizmo"
            checked={editor.viewport.showGizmo}
            onCheckedChange={checked => editor.setShowGizmo(Boolean(checked))}
          />
          <Label for={editor.id('showGizmo')} class="mcr:cursor-pointer mcr:text-xs mcr:text-foreground">變形控制柄</Label>
        </div>
        <div class="mcr:flex mcr:items-center mcr:gap-2">
          <Checkbox
            id={editor.id('showMasks')}
            data-control="showMasks"
            checked={editor.viewport.showMasks}
            onCheckedChange={checked => editor.setShowMasks(Boolean(checked))}
          />
          <Label for={editor.id('showMasks')} class="mcr:cursor-pointer mcr:text-xs mcr:text-foreground">方塊遮罩盒</Label>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>

    <ToggleGroup
      data-control="vpShadingBtns"
      value={editor.viewport.shading}
      onValueChange={val => {
        if (val) editor.setViewportShading(val);
      }}
      aria-label="視埠著色"
    >
      <Tip text="實體：錄影中的方塊地表（原版地圖色），隨播放頭即時更新" shortcut="Z">
        {#snippet children(props)}
          <span {...props} class="mcr:inline-flex">
            <ToggleGroupItem
              value="solid"
              data-shade="solid"
              aria-label="實體著色"
              class={editor.viewport.shading === 'solid' ? 'active-mode mcr:w-6 mcr:px-0' : 'mcr:w-6 mcr:px-0'}
            >
              <Contrast class="mcr:h-3.5 mcr:w-3.5" />
            </ToggleGroupItem>
          </span>
        {/snippet}
      </Tip>
      <Tip text="算繪：由 Minecraft 客戶端即時產生畫面" shortcut="Z">
        {#snippet children(props)}
          <span {...props} class="mcr:inline-flex">
            <ToggleGroupItem
              value="rendered"
              data-shade="rendered"
              aria-label="算繪著色"
              class={editor.viewport.shading === 'rendered' ? 'active-mode mcr:w-6 mcr:px-0' : 'mcr:w-6 mcr:px-0'}
            >
              <Sparkles class="mcr:h-3.5 mcr:w-3.5" />
            </ToggleGroupItem>
          </span>
        {/snippet}
      </Tip>
    </ToggleGroup>

    <DropdownMenu>
      <Tip text="視埠著色選項">
        {#snippet children(props)}
          <span {...props} class="mcr:inline-flex">
            <DropdownMenuTrigger aria-label="視埠著色選項" class="mcr:h-6 mcr:w-6 mcr:justify-center mcr:px-0">
              <ChevronDown class="mcr:h-3.5 mcr:w-3.5" />
            </DropdownMenuTrigger>
          </span>
        {/snippet}
      </Tip>
      <DropdownMenuContent
        align="end"
        class="mcr:flex mcr:w-[272px] mcr:flex-col mcr:gap-2.5 mcr:p-3"
      >
        <div class="mcr:text-[11px] mcr:font-semibold mcr:tracking-wide mcr:text-muted-foreground">視野</div>
        <div class="mcr:flex mcr:flex-col mcr:gap-1.5">
          <div class="mcr:flex mcr:items-center mcr:justify-between mcr:text-xs">
            <Label for={editor.id('viewDistance')} class="mcr:text-foreground">視野距離（區塊）</Label>
            <output data-control="viewDistanceOut" for={editor.id('viewDistance')} class="mcr:font-mono mcr:text-xs mcr:text-muted-foreground">
              {editor.viewport.distance}
            </output>
          </div>
          <Slider
            id={editor.id('viewDistance')}
            data-control="viewDistance"
            min={2}
            max={32}
            step={1}
            value={editor.viewport.distance}
            onValueChange={val => editor.setViewDistance(val, false)}
            onValueCommit={val => editor.setViewDistance(val, true)}
          />
        </div>
        <div class="mcr:flex mcr:items-center mcr:gap-2">
          <Checkbox
            id={editor.id('viewFog')}
            data-control="viewFog"
            checked={editor.viewport.fog}
            onCheckedChange={checked => editor.setViewFog(Boolean(checked))}
          />
          <Label for={editor.id('viewFog')} class="mcr:cursor-pointer mcr:text-xs mcr:text-foreground">迷霧</Label>
        </div>
        <div data-control="terrainInfo" class="mcr:rounded-sm mcr:bg-row mcr:px-2 mcr:py-1.5 mcr:text-[11px] mcr:leading-snug mcr:text-muted-foreground">
          {editor.viewport.terrainInfo}
        </div>
        <Separator />
        <div class="mcr:text-[11px] mcr:font-semibold mcr:tracking-wide mcr:text-muted-foreground">算繪</div>
        <Tip text={editor.viewport.shadersDisabledReason || '開啟或關閉 Minecraft 光影包'} side="left">
          {#snippet children(props)}
            <div {...props} class={`mcr:flex mcr:items-center mcr:gap-2 ${editor.viewport.shadersDisabled ? 'mcr:opacity-60' : ''}`}>
              <Checkbox
                id={editor.id('viewShaders')}
                data-control="viewShaders"
                checked={editor.viewport.shaders}
                disabled={editor.viewport.shadersDisabled}
                onCheckedChange={checked => editor.setViewShaders(Boolean(checked))}
              />
              <Label for={editor.id('viewShaders')} class="mcr:cursor-pointer mcr:text-xs mcr:text-foreground">光影</Label>
            </div>
          {/snippet}
        </Tip>
        {#if editor.viewport.shaderClientOnline && !editor.viewport.irisAvailable}
          {#if editor.canInstallShaderSupport}
            <div class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:rounded-sm mcr:bg-row mcr:p-2">
              <div data-control="shaderInfo" class="mcr:text-[11px] mcr:leading-snug mcr:text-muted-foreground">
                預覽客戶端尚未安裝 Iris 光影模組
              </div>
              <Button
                data-control="installIrisBtn"
                type="button"
                variant="primary"
                size="xs"
                class="mcr:w-full"
                disabled={editor.viewport.shaderActionBusy !== null}
                onclick={() => void editor.installShaderSupport()}
              >
                <Sparkles class="mcr:h-3 mcr:w-3" />
                <span>{editor.viewport.shaderActionBusy === 'install' ? '正在安裝 Iris…' : '安裝 Iris'}</span>
              </Button>
            </div>
          {:else if editor.viewport.shaderInfo}
            <div data-control="shaderInfo" class="mcr:rounded-sm mcr:bg-row mcr:px-2 mcr:py-1.5 mcr:text-[11px] mcr:leading-snug mcr:text-muted-foreground">
              {editor.viewport.shaderInfo}
            </div>
          {/if}
        {:else if editor.viewport.shaderClientOnline && editor.viewport.irisAvailable}
          {#if editor.viewport.shaderInfo}
            <div data-control="shaderInfo" class="mcr:rounded-sm mcr:bg-row mcr:px-2 mcr:py-1.5 mcr:text-[11px] mcr:leading-snug mcr:text-muted-foreground">
              {editor.viewport.shaderInfo}
            </div>
          {/if}
          {#if editor.viewport.shaderPacks.length > 1}
            <Select
              value={editor.viewport.selectedShaderPack}
              onValueChange={(name) => editor.viewport.setShaderPack(name)}
              disabled={!editor.viewport.shaderPackSelection || editor.exportState.isRunning}
            >
              <SelectTrigger data-control="shaderPackList" aria-label="光影包" class="mcr:w-full">
                {editor.viewport.selectedShaderPack.replace(/\.zip$/i, '') || '選擇光影包'}
              </SelectTrigger>
              <SelectContent>
                {#each editor.viewport.shaderPacks as pack (pack)}
                  <SelectItem value={pack} label={pack.replace(/\.zip$/i, '')} />
                {/each}
              </SelectContent>
            </Select>
          {/if}
          {#if editor.canImportShaderPacks}
            <Button
              data-control="importShaderPacksBtn"
              type="button"
              variant="default"
              size="xs"
              class="mcr:w-full"
              disabled={editor.viewport.shaderActionBusy !== null}
              onclick={() => void editor.importShaderPacks()}
            >
              <Plus class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
              <span>{editor.viewport.shaderActionBusy === 'import' ? '正在匯入光影包…' : '匯入光影包…'}</span>
            </Button>
          {/if}
        {:else if editor.viewport.shaderInfo}
          <div data-control="shaderInfo" class="mcr:rounded-sm mcr:bg-row mcr:px-2 mcr:py-1.5 mcr:text-[11px] mcr:leading-snug mcr:text-muted-foreground">
            {editor.viewport.shaderInfo}
          </div>
        {/if}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>

  <div class="area-body viewport-wrap canvas-wrap mcr:relative mcr:min-h-0 mcr:flex-1 mcr:overflow-hidden">
    <img data-control="viewportRenderedBg" alt="" aria-hidden="true" hidden bind:this={editor.refs.viewportRenderedBg}>
    <canvas data-control="viewport3d" data-terrain-info={editor.viewport.terrainInfo} tabindex="0" aria-label="3D 攝影機與場景視埠" bind:this={editor.refs.viewport3d}></canvas>
    <canvas data-control="viewportHud" aria-hidden="true" bind:this={editor.refs.viewportHud}></canvas>
    <div
      class="toolshelf mcr:absolute mcr:left-2 mcr:top-2 mcr:z-10 mcr:flex mcr:flex-col mcr:gap-1 mcr:rounded-md mcr:border mcr:border-border-strong mcr:bg-popover/90 mcr:p-1 mcr:shadow-[0_6px_20px_#00000066] mcr:backdrop-blur-sm"
      role="toolbar"
      aria-label="工具"
    >
      <Tip text="移動（X/Y/Z 鎖軸）" shortcut="G" side="right">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="vpMoveTool"
            variant={editor.viewport.move ? 'primary' : 'ghost'}
            size="icon"
            aria-label="移動工具"
            class={editor.viewport.move ? 'active-mode mcr:h-7 mcr:w-7' : 'mcr:h-7 mcr:w-7'}
            onclick={() => editor.setViewportTransformMode('move')}
          >
            <Move class="mcr:h-3.5 mcr:w-3.5" />
          </Button>
        {/snippet}
      </Tip>
      <Tip text="旋轉" shortcut="R" side="right">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="vpRotateTool"
            variant={editor.viewport.rotate ? 'primary' : 'ghost'}
            size="icon"
            aria-label="旋轉工具"
            class={editor.viewport.rotate ? 'active-mode mcr:h-7 mcr:w-7' : 'mcr:h-7 mcr:w-7'}
            onclick={() => editor.setViewportTransformMode('rotate')}
          >
            <RotateCw class="mcr:h-3.5 mcr:w-3.5" />
          </Button>
        {/snippet}
      </Tip>
      <Tip text="新增遮罩盒：在 3D 地形上拖曳繪製區域" side="right">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="vpMaskBoxTool"
            variant={editor.viewport.maskBox ? 'primary' : 'ghost'}
            size="icon"
            aria-label="繪製遮罩盒工具"
            class={editor.viewport.maskBox ? 'active-mode mcr:h-7 mcr:w-7' : 'mcr:h-7 mcr:w-7'}
            onclick={() => editor.setViewportTransformMode(editor.viewport.maskBox ? 'move' : 'maskBox')}
          >
            <BoxSelect class="mcr:h-3.5 mcr:w-3.5" />
          </Button>
        {/snippet}
      </Tip>
      <Separator class="mcr:my-0.5" />
      <Tip text="鏡頭視角" shortcut="Numpad 0" side="right">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="vpCamBtn"
            variant={editor.viewport.camera ? 'primary' : 'ghost'}
            size="icon"
            aria-label="鏡頭視角"
            class={editor.viewport.camera ? 'active-mode mcr:h-7 mcr:w-7' : 'mcr:h-7 mcr:w-7'}
            onclick={() => editor.setViewportCameraView()}
          >
            <Video class="mcr:h-3.5 mcr:w-3.5" />
          </Button>
        {/snippet}
      </Tip>
      <Tip text="鏡頭對齊目前視角" shortcut="Ctrl Alt 0" side="right">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="vpAlignCamBtn"
            variant="ghost"
            size="icon"
            aria-label="鏡頭對齊目前視角"
            class="mcr:h-7 mcr:w-7"
            onclick={() => editor.alignCameraToViewport()}
          >
            <Crosshair class="mcr:h-3.5 mcr:w-3.5" />
          </Button>
        {/snippet}
      </Tip>
      <Tip text="飛行導覽：WASD 移動、E/Q 升降" shortcut="Shift `" side="right">
        {#snippet children(props)}
          <Button
            {...props}
            data-control="vpFlyBtn"
            variant="ghost"
            size="icon"
            aria-label="飛行導覽"
            class="mcr:h-7 mcr:w-7"
            onclick={() => editor.startViewportFly()}
          >
            <Navigation class="mcr:h-3.5 mcr:w-3.5" />
          </Button>
        {/snippet}
      </Tip>
    </div>
  </div>
</section>
