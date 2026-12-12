<script lang="ts">
  import Download from '@lucide/svelte/icons/download';
  import Save from '@lucide/svelte/icons/save';
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Button } from './ui/button/index.js';
  import { Checkbox } from './ui/checkbox/index.js';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from './ui/dialog/index.js';
  import { Input } from './ui/input/index.js';
  import { Label } from './ui/label/index.js';
  import { Separator } from './ui/separator/index.js';

  const editor = getEditor();
</script>

<Dialog bind:open={editor.archiveDialogOpen}>
  <DialogContent data-control="archiveDialog" class="mcr:w-[min(92vw,480px)]">
    <form
      data-control="archiveForm"
      class="mcr:flex mcr:flex-col mcr:gap-3.5"
      onsubmit={event => editor.recordings?.submitArchiveForm(event)}
    >
      <DialogHeader>
        <DialogTitle class="mcr:flex mcr:items-center mcr:gap-2">
          <Save class="mcr:h-4 mcr:w-4 mcr:text-primary" />
          <span>寫回錄影檔</span>
        </DialogTitle>
        <DialogDescription>
          選擇要寫回錄影壓縮檔的內容，可覆寫原檔、另存路徑或直接下載。
        </DialogDescription>
      </DialogHeader>

      <div class="mcr:flex mcr:flex-col mcr:gap-2.5">
        <div class="mcr:flex mcr:flex-col mcr:gap-2 mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted mcr:p-2.5">
          <div class="mcr:flex mcr:items-start mcr:gap-2">
            <Checkbox
              id={editor.id('writeTrackCheck')}
              data-control="writeTrackCheck"
              bind:checked={editor.archive.writeTrack}
              class="mcr:mt-0.5"
            />
            <Label for={editor.id('writeTrackCheck')} class="mcr:cursor-pointer mcr:text-[12px] mcr:leading-snug mcr:text-foreground">
              攝影機路徑（ReplayMod <code class="mcr:rounded-[3px] mcr:bg-row mcr:px-1 mcr:font-mono mcr:text-[11px]">timelines.json</code> / Flashback
              <code class="mcr:rounded-[3px] mcr:bg-row mcr:px-1 mcr:font-mono mcr:text-[11px]">editor_state.json</code>）
            </Label>
          </div>

          <div class="mcr:flex mcr:items-start mcr:gap-2">
            <Checkbox
              id={editor.id('writeMarkersCheck')}
              data-control="writeMarkersCheck"
              bind:checked={editor.archive.writeMarkers}
              class="mcr:mt-0.5"
            />
            <Label for={editor.id('writeMarkersCheck')} class="mcr:cursor-pointer mcr:text-[12px] mcr:leading-snug mcr:text-foreground">
              標記點（ReplayMod <code class="mcr:rounded-[3px] mcr:bg-row mcr:px-1 mcr:font-mono mcr:text-[11px]">markers.json</code> / Flashback
              <code class="mcr:rounded-[3px] mcr:bg-row mcr:px-1 mcr:font-mono mcr:text-[11px]">metadata.json</code>）
            </Label>
          </div>

          <div class="mcr:flex mcr:items-start mcr:gap-2">
            <Checkbox
              id={editor.id('writeMaskCheck')}
              data-control="writeMaskCheck"
              bind:checked={editor.archive.writeMask}
              class="mcr:mt-0.5"
            />
            <Label for={editor.id('writeMaskCheck')} class="mcr:cursor-pointer mcr:text-[12px] mcr:leading-snug mcr:text-foreground">
              方塊遮罩（<code class="mcr:rounded-[3px] mcr:bg-row mcr:px-1 mcr:font-mono mcr:text-[11px]">mcreplay/mask.json</code>）
            </Label>
          </div>

          <Separator class="mcr:my-0.5" />

          <div class="mcr:flex mcr:items-center mcr:gap-2">
            <Checkbox
              id={editor.id('trimEnableCheck')}
              data-control="trimEnableCheck"
              bind:checked={editor.archive.trim}
            />
            <Label for={editor.id('trimEnableCheck')} class="mcr:cursor-pointer mcr:text-[12px] mcr:font-medium mcr:text-foreground">
              裁切錄影區間
            </Label>
          </div>

          <div
            data-control="trimFields"
            hidden={!editor.archive.trim}
            class="mcr:grid mcr:grid-cols-2 mcr:gap-2 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row mcr:p-2"
          >
            <div class="mcr:flex mcr:flex-col mcr:gap-1">
              <Label for={editor.id('trimStartSec')} class="mcr:text-[11px] mcr:text-muted-foreground">起點（秒）</Label>
              <Input
                id={editor.id('trimStartSec')}
                data-control="trimStartSec"
                type="number"
                step="any"
                min="0"
                disabled={!editor.archive.trim}
                bind:value={editor.archive.trimStart}
                class="mcr:h-7 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
              />
            </div>
            <div class="mcr:flex mcr:flex-col mcr:gap-1">
              <Label for={editor.id('trimEndSec')} class="mcr:text-[11px] mcr:text-muted-foreground">終點（秒）</Label>
              <Input
                id={editor.id('trimEndSec')}
                data-control="trimEndSec"
                type="number"
                step="any"
                min="0.05"
                disabled={!editor.archive.trim}
                bind:value={editor.archive.trimEnd}
                class="mcr:h-7 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
              />
            </div>
          </div>
        </div>

        <div class="mcr:flex mcr:flex-col mcr:gap-1.5">
          <Label for={editor.id('archiveRenameInput')} class="mcr:text-[12px] mcr:text-muted-foreground">顯示名稱（選填）</Label>
          <Input
            id={editor.id('archiveRenameInput')}
            data-control="archiveRenameInput"
            type="text"
            placeholder="留空保留原名稱"
            bind:value={editor.archive.rename}
          />
        </div>

        <div class="mcr:flex mcr:flex-col mcr:gap-1.5">
          <Label for={editor.id('archiveOutputPath')} class="mcr:text-[12px] mcr:text-muted-foreground">輸出路徑（留空則覆寫原檔）</Label>
          <Input
            id={editor.id('archiveOutputPath')}
            data-control="archiveOutputPath"
            type="text"
            placeholder="留空覆寫原檔，或填新路徑另存"
            bind:value={editor.archive.outputPath}
            class="mcr:font-mono mcr:text-[12px]"
          />
        </div>
      </div>

      <DialogFooter class="mcr:pt-1">
        <Button
          type="button"
          data-control="cancelArchiveBtn"
          variant="default"
          size="sm"
          onclick={() => editor.recordings?.closeArchiveDialog()}
        >
          關閉
        </Button>
        <Button
          type="button"
          data-control="downloadArchiveBtn"
          variant="secondary"
          size="sm"
          onclick={() => editor.recordings?.downloadArchive()}
        >
          <Download class="mcr:h-3.5 mcr:w-3.5" />
          <span>下載新錄影檔</span>
        </Button>
        <Button
          type="submit"
          data-control="saveArchiveDiskBtn"
          variant="primary"
          size="sm"
          disabled={editor.replayData.summary?.is_uploaded_temp && !editor.archive.outputPath.trim()}
        >
          <Save class="mcr:h-3.5 mcr:w-3.5" />
          <span>寫入硬碟</span>
        </Button>
      </DialogFooter>
    </form>
  </DialogContent>
</Dialog>
