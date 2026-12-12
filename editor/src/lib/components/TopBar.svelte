<script lang="ts">
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Badge } from './ui/badge/index.js';
  import { Button } from './ui/button/index.js';
  import Kbd from './ui/kbd.svelte';
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
  } from './ui/dropdown-menu/index.js';
  import { Select, SelectContent, SelectItem, SelectTrigger } from './ui/select/index.js';
  import { Tip } from './ui/tooltip/index.js';

  const editor = getEditor();
  const replay = $derived(editor.replayData.summary);
  const flashback = $derived(replay?.format === 'flashback');
  /** Everything that is not in the visible meta pills: protocol, ticks, dimensions, players, markers. */
  const metaTip = $derived.by(() => {
    if (!replay) return '';
    const dims = replay.dimensions.length ? replay.dimensions.join('、') : (replay.world_name || 'overworld');
    return [
      replay.file_name,
      `協定 P${replay.protocol ?? '?'} · ${Math.round(replay.duration_ms / 50)} ticks`,
      `維度：${dims}`,
      `玩家 ${replay.players.length} · 標記 ${editor.replayData.initialMarkerCount}`,
    ].join('\n');
  });

  const exportFormats = [
    { value: 'free_camera', label: 'FreeCamera JSON' },
    { value: 'replaymod_timelines', label: 'ReplayMod timelines.json' },
    { value: 'replaymod_markers', label: 'ReplayMod markers.json' },
    { value: 'flashback_editor', label: 'Flashback EditorState' },
  ] as const;

  const currentExportLabel = $derived(
    exportFormats.find(item => item.value === editor.exportFormat)?.label ?? 'FreeCamera JSON',
  );

  /** Why recording-dependent menu items are disabled ('' when they are available). */
  const archiveReason = $derived(
    editor.availability.archive
      ? ''
      : editor.replayData.backendOnline ? '請先開啟錄影' : '本機服務未連線，請先啟動 mc-replay-editor 並開啟錄影',
  );

  let exportOpen = $state(false);
</script>

<header class="topbar mcr:flex mcr:h-8 mcr:items-center mcr:gap-2 mcr:border-b mcr:border-border mcr:bg-background mcr:px-2.5 mcr:text-xs mcr:text-foreground">
  <Tip text="MC Replay · 攝影機編輯器">
    {#snippet children(props)}
      <span {...props} class="mcr:text-sm mcr:font-semibold mcr:text-primary mcr:select-none">◈</span>
    {/snippet}
  </Tip>

  <div class="menubar mcr:flex mcr:items-center mcr:gap-0.5" role="menubar" aria-label="主選單">
    <DropdownMenu>
      <DropdownMenuTrigger role="menuitem">檔案</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem data-control="openReplay" onSelect={() => editor.recordings?.openReplay()}>
          <span>開啟錄影檔…</span>
          <span class="mcr:text-[10px] mcr:text-muted-foreground">.mcpr / .zip</span>
        </DropdownMenuItem>
        <DropdownMenuItem data-control="openReplayPath" onSelect={() => editor.recordings?.openReplayPath()}>
          <span>從本機路徑開啟…</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem data-control="openTrack" onSelect={() => editor.recordings?.openTrack()}>
          <span>匯入攝影機路徑…</span>
          <span class="mcr:text-[10px] mcr:text-muted-foreground">JSON</span>
        </DropdownMenuItem>
        <DropdownMenuItem data-control="loadDemo" onSelect={() => editor.recordings?.loadDemo()}>
          <span>載入示範路徑</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <Tip text={archiveReason} side="right">
          {#snippet children(props)}
            <div {...props}>
              <DropdownMenuItem
                data-control="writeArchiveBtn"
                disabled={!editor.availability.archive}
                onSelect={() => editor.recordings?.openArchiveDialog()}
              >
                <span>寫回錄影檔…</span>
              </DropdownMenuItem>
            </div>
          {/snippet}
        </Tip>
      </DropdownMenuContent>
    </DropdownMenu>

    <DropdownMenu>
      <DropdownMenuTrigger role="menuitem">編輯</DropdownMenuTrigger>
      <DropdownMenuContent>
        <Tip text={editor.availability.undo ? '' : '目前沒有可復原的動作'} side="right">
          {#snippet children(props)}
            <div {...props}>
              <DropdownMenuItem
                data-control="undo"
                disabled={!editor.availability.undo}
                onSelect={() => editor.undo()}
              >
                <span>復原</span>
                <Kbd>Ctrl Z</Kbd>
              </DropdownMenuItem>
            </div>
          {/snippet}
        </Tip>
        <Tip text={editor.availability.redo ? '' : '目前沒有可重做的動作'} side="right">
          {#snippet children(props)}
            <div {...props}>
              <DropdownMenuItem
                data-control="redo"
                disabled={!editor.availability.redo}
                onSelect={() => editor.redo()}
              >
                <span>重做</span>
                <Kbd>Ctrl Y</Kbd>
              </DropdownMenuItem>
            </div>
          {/snippet}
        </Tip>
        <DropdownMenuSeparator />
        <Tip text={editor.availability.markersToTrack ? '' : '這個錄影沒有標記可以轉換'} side="right">
          {#snippet children(props)}
            <div {...props}>
              <DropdownMenuItem
                data-control="markersToTrackBtn"
                disabled={!editor.availability.markersToTrack}
                onSelect={() => editor.markersToTrack()}
              >
                <span>標記轉為鏡頭路徑</span>
              </DropdownMenuItem>
            </div>
          {/snippet}
        </Tip>
      </DropdownMenuContent>
    </DropdownMenu>

    <DropdownMenu>
      <DropdownMenuTrigger role="menuitem">算繪</DropdownMenuTrigger>
      <DropdownMenuContent>
        <Tip text={archiveReason} side="right">
          {#snippet children(props)}
            <div {...props}>
              <DropdownMenuItem
                data-control="renderAnimation"
                disabled={!editor.availability.archive}
                onSelect={() => editor.openRenderDialog()}
              >
                <span>算繪動畫…</span>
                <span class="mcr:text-[10px] mcr:text-muted-foreground">MP4</span>
              </DropdownMenuItem>
            </div>
          {/snippet}
        </Tip>
      </DropdownMenuContent>
    </DropdownMenu>

    <DropdownMenu bind:open={exportOpen}>
      <DropdownMenuTrigger role="menuitem">匯出</DropdownMenuTrigger>
      <DropdownMenuContent class="mcr:flex mcr:min-w-[260px] mcr:flex-col mcr:gap-2 mcr:p-2.5">
        <div class="mcr:flex mcr:items-center mcr:gap-2 mcr:text-xs mcr:text-muted-foreground">
          <span class="mcr:shrink-0">格式</span>
          <Select
            value={editor.exportFormat}
            onValueChange={val => {
              if (val) editor.exportFormat = val as typeof editor.exportFormat;
            }}
          >
            <SelectTrigger data-control="exportFormat" aria-label="匯出格式" class="mcr:flex-1">
              {currentExportLabel}
            </SelectTrigger>
            <SelectContent>
              {#each exportFormats as fmt (fmt.value)}
                <SelectItem value={fmt.value} label={fmt.label} />
              {/each}
            </SelectContent>
          </Select>
        </div>
        <Button
          data-control="saveTrack"
          variant="primary"
          size="sm"
          class="mcr:w-full mcr:justify-between"
          onclick={() => {
            exportOpen = false;
            void editor.recordings?.saveTrack();
          }}
        >
          <span>匯出</span>
          <Kbd class="mcr:border-transparent mcr:bg-black/20 mcr:text-primary-foreground">Ctrl S</Kbd>
        </Button>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>

  <input data-control="replayFile" type="file" accept=".mcpr,.zip,application/zip" hidden bind:this={editor.refs.replayFile} onchange={event => editor.recordings?.handleReplayFile(event)}>
  <input data-control="trackFile" type="file" accept=".json,application/json" hidden bind:this={editor.refs.trackFile} onchange={event => editor.recordings?.handleTrackFile(event)}>

  <div class="workspace-tabs mcr:ml-1 mcr:flex mcr:items-center" aria-hidden="true">
    <span class="mcr:rounded-sm mcr:border mcr:border-border mcr:bg-card mcr:px-2.5 mcr:py-0.5 mcr:text-[11px] mcr:font-medium mcr:text-foreground">攝影機</span>
  </div>

  <div data-control="replayMetaBar" class="scene-info mcr:ml-auto mcr:flex mcr:min-w-0 mcr:items-center mcr:gap-1.5 mcr:overflow-hidden" hidden={!replay}>
    <img data-control="replayThumb" class="mcr:h-5 mcr:w-9 mcr:shrink-0 mcr:rounded-[4px] mcr:border mcr:border-border mcr:object-cover" alt="" hidden={!replay?.thumbnail_data_url} src={replay?.thumbnail_data_url}>
    <Badge data-control="metaFormat" variant={flashback ? 'flashback' : 'replay'} class={flashback ? 'flashback' : ''}>
      {replay ? (flashback ? 'Flashback' : 'Replay Mod') : '錄影'}
    </Badge>
    <Tip text={metaTip} side="bottom">
      {#snippet children(props)}
        <strong {...props} data-control="metaName" class="mcr:truncate mcr:text-xs mcr:font-semibold mcr:text-foreground">
          {replay ? (replay.server_name || replay.world_name || replay.file_name) : '-'}
        </strong>
      {/snippet}
    </Tip>
    <span data-control="metaVersion" class="mcr:shrink-0 mcr:rounded-sm mcr:bg-muted mcr:px-1.5 mcr:py-0.5 mcr:text-[11px] mcr:text-muted-foreground">
      {replay ? `MC ${replay.mc_version ?? '未知版本'}` : ''}
    </span>
    <span data-control="metaDuration" class="mcr:shrink-0 mcr:rounded-sm mcr:bg-muted mcr:px-1.5 mcr:py-0.5 mcr:font-mono mcr:text-[11px] mcr:text-muted-foreground">
      {replay ? `${(replay.duration_ms / 1000).toFixed(1)} 秒` : ''}
    </span>
  </div>
</header>
