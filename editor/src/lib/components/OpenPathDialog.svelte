<script lang="ts">
  import { getEditor } from '../state/editor-view.svelte.js';
  import { Button } from './ui/button/index.js';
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

  const editor = getEditor();
</script>

<Dialog bind:open={editor.pathDialogOpen}>
  <DialogContent data-control="pathDialog" class="mcr:w-[min(92vw,460px)]">
    <form
      data-control="pathForm"
      class="mcr:flex mcr:flex-col mcr:gap-3"
      onsubmit={event => editor.recordings?.submitPathForm(event)}
    >
      <DialogHeader>
        <DialogTitle>從本機路徑開啟錄影檔</DialogTitle>
        <DialogDescription>
          輸入 <code class="mcr:rounded-sm mcr:bg-input mcr:px-1 mcr:font-mono mcr:text-[11px] mcr:text-foreground">.mcpr</code>、Flashback
          <code class="mcr:rounded-sm mcr:bg-input mcr:px-1 mcr:font-mono mcr:text-[11px] mcr:text-foreground">.zip</code>
          或已解壓錄影資料夾的完整路徑。
        </DialogDescription>
      </DialogHeader>

      <div class="mcr:flex mcr:flex-col mcr:gap-1 mcr:border-t mcr:border-border mcr:pt-3">
        <Label for={editor.id('localPathInput')} class="mcr:text-[12px] mcr:text-muted-foreground">檔案或資料夾路徑</Label>
        <Input
          id={editor.id('localPathInput')}
          data-control="localPathInput"
          type="text"
          placeholder="C:\Minecraft\replay_recordings\sample.mcpr"
          required
          bind:value={editor.localPath}
          class="mcr:h-7 mcr:font-mono mcr:text-[12px]"
        />
      </div>

      <DialogFooter>
        <Button
          type="button"
          data-control="cancelPathBtn"
          variant="default"
          size="sm"
          onclick={() => editor.recordings?.closePathDialog()}
        >
          取消
        </Button>
        <Button type="submit" variant="primary" size="sm">開啟</Button>
      </DialogFooter>
    </form>
  </DialogContent>
</Dialog>
