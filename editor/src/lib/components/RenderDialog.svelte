<script lang="ts">
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import CheckCircle2 from '@lucide/svelte/icons/check-circle-2';
  import Clapperboard from '@lucide/svelte/icons/clapperboard';
  import FolderOpen from '@lucide/svelte/icons/folder-open';
  import Info from '@lucide/svelte/icons/info';
  import LoaderCircle from '@lucide/svelte/icons/loader-circle';
  import XCircle from '@lucide/svelte/icons/x-circle';
  import { getEditor } from '../state/editor-view.svelte.js';
  import {
    formatDurationCompact,
    type ExportMaskMode,
    type ExportRangeMode,
    type ResolutionPreset,
  } from '../state/export-state.svelte.js';
  import { Badge } from './ui/badge/index.js';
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
  import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group/index.js';

  const editor = getEditor();
  const exp = $derived(editor.exportState);
  const showProgressView = $derived(
    exp.isRunning
    || exp.job.state === 'done'
    || exp.job.state === 'failed'
    || exp.job.state === 'cancelled',
  );
  const resolvedRange = $derived.by(() => {
    editor.cameraDocument.revision;
    return exp.resolveRangeMs(
      editor.cameraDocument.track,
      editor.cameraDocument.duration,
      editor.archive.trimStart,
      editor.archive.trimEnd,
    );
  });
  const estimatedOutputMs = $derived(
    exp.rangeMode === 'track' && editor.cameraDocument.duration > 0
      ? editor.cameraDocument.duration
      : Math.max(0, resolvedRange[1] - resolvedRange[0]),
  );
  const estimatedFrames = $derived(
    Math.max(1, Math.round((estimatedOutputMs / 1000) * exp.fps)),
  );
  const pct = $derived(Math.round(exp.progress * 100));
  const hasMaskBoxes = $derived.by(() => {
    editor.maskDocument.revision;
    return editor.maskDocument.schedule.boxes.length > 0;
  });
  const plannedOutputs = $derived(exp.resolvedOutputs(hasMaskBoxes));

  const resOptions: { value: ResolutionPreset; label: string }[] = [
    { value: '720p', label: '720p' },
    { value: '1080p', label: '1080p' },
    { value: '1440p', label: '1440p' },
    { value: '2160p', label: '4K' },
    { value: 'custom', label: '自訂' },
  ];

  const fpsOptions: (24 | 30 | 60)[] = [24, 30, 60];

  const rangeOptions: { value: ExportRangeMode; label: string }[] = [
    { value: 'track', label: '攝影機路徑' },
    { value: 'trim', label: '裁切區間' },
    { value: 'custom', label: '自訂區間' },
  ];

  const maskModeOptions: { value: ExportMaskMode; label: string }[] = [
    { value: 'masked', label: '只輸出套用遮罩' },
    { value: 'unmasked', label: '只輸出無遮罩' },
    { value: 'both', label: '兩者都輸出' },
  ];

  function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    void editor.startExport();
  }
</script>

<Dialog bind:open={editor.exportState.dialogOpen}>
  <DialogContent data-control="renderDialog" class="mcr:w-[min(92vw,520px)]">
    <DialogHeader>
      <DialogTitle class="mcr:flex mcr:items-center mcr:gap-2">
        <Clapperboard class="mcr:h-4 mcr:w-4 mcr:text-primary" />
        <span>算繪動畫（輸出影片）</span>
      </DialogTitle>
      <DialogDescription>
        透過預覽客戶端將攝影機路徑與方塊遮罩算繪成影片檔。
      </DialogDescription>
    </DialogHeader>

    {#if showProgressView}
      <div data-control="exportProgressView" class="mcr:flex mcr:flex-col mcr:gap-3">
        <div class="mcr:flex mcr:items-center mcr:gap-2 mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted mcr:p-3">
          {#if exp.isRunning}
            <LoaderCircle class="mcr:h-4 mcr:w-4 mcr:shrink-0 mcr:animate-spin mcr:text-primary" />
          {:else if exp.job.state === 'done'}
            <CheckCircle2 class="mcr:h-4 mcr:w-4 mcr:shrink-0 mcr:text-success" />
          {:else if exp.job.state === 'cancelled'}
            <XCircle class="mcr:h-4 mcr:w-4 mcr:shrink-0 mcr:text-muted-foreground" />
          {:else}
            <AlertTriangle class="mcr:h-4 mcr:w-4 mcr:shrink-0 mcr:text-destructive" />
          {/if}
          <span data-control="exportPhaseLabel" class="mcr:text-xs mcr:font-semibold mcr:text-foreground">
            {exp.phaseLabel}
          </span>
          {#if exp.stepTotal > 1}
            <Badge data-control="exportStepBadge" variant="secondary" class="mcr:font-mono mcr:text-[10px]">
              {Math.max(1, exp.stepIndex)}/{exp.stepTotal}
            </Badge>
          {/if}
          <Badge
            data-control="exportStateBadge"
            variant={exp.job.state === 'done' ? 'online' : exp.job.state === 'failed' ? 'offline' : 'busy'}
            class="mcr:ml-auto mcr:text-[10px]"
          >
            {exp.isRunning ? `${pct}%` : exp.job.state === 'done' ? '完成' : exp.job.state === 'cancelled' ? '已取消' : '失敗'}
          </Badge>
        </div>

        <!-- Progress bar -->
        <div class="mcr:flex mcr:flex-col mcr:gap-1.5">
          <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={exp.job.state === 'done' ? 100 : pct}
            data-control="exportProgressBar"
            class="mcr:h-2 mcr:w-full mcr:overflow-hidden mcr:rounded-full mcr:border mcr:border-border mcr:bg-row"
          >
            <div
              class={`mcr:h-full mcr:transition-all mcr:duration-300 ${
                exp.job.state === 'done'
                  ? 'mcr:bg-success'
                  : exp.job.state === 'failed'
                    ? 'mcr:bg-destructive'
                    : 'mcr:bg-primary'
              }`}
              style={`width: ${exp.job.state === 'done' ? 100 : Math.max(exp.isRunning ? 4 : 0, pct)}%`}
            ></div>
          </div>

          <div class="mcr:grid mcr:grid-cols-3 mcr:gap-2 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row mcr:p-2 mcr:text-[11px]">
            <div>
              <div class="mcr:text-[10px] mcr:text-muted-foreground">影格</div>
              <div data-control="exportFrameCount" class="mcr:font-mono mcr:font-semibold mcr:tabular-nums mcr:text-foreground">
                {exp.job.frame} / {exp.job.frames || '—'}
              </div>
            </div>
            <div>
              <div class="mcr:text-[10px] mcr:text-muted-foreground">已耗時</div>
              <div data-control="exportElapsed" class="mcr:font-mono mcr:font-semibold mcr:tabular-nums mcr:text-foreground">
                {formatDurationCompact(exp.job.elapsed_ms)}
              </div>
            </div>
            <div>
              <div class="mcr:text-[10px] mcr:text-muted-foreground">預估剩餘</div>
              <div data-control="exportEta" class="mcr:font-mono mcr:font-semibold mcr:tabular-nums mcr:text-foreground">
                {exp.job.state === 'done' ? '0:00' : formatDurationCompact(exp.etaMs)}
              </div>
            </div>
          </div>
        </div>

        <div class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-muted mcr:px-2.5 mcr:py-2 mcr:text-[11px]">
          <div class="mcr:text-[10px] mcr:text-muted-foreground">
            {exp.job.state === 'done' && exp.completedOutputs.length > 1 ? '已完成輸出檔案' : '輸出檔案'}
          </div>
          {#if exp.job.state === 'done' && exp.completedOutputs.length > 0}
            <div class="mcr:flex mcr:flex-col mcr:gap-1.5">
              {#each exp.completedOutputs as item, idx (item.path + idx)}
                <div class="mcr:flex mcr:items-center mcr:gap-2 mcr:rounded-sm mcr:border mcr:border-border/70 mcr:bg-row mcr:px-2 mcr:py-1.5">
                  <div class="mcr:min-w-0 mcr:flex-1">
                    {#if item.label}
                      <div class="mcr:text-[10px] mcr:font-medium mcr:text-muted-foreground">{item.label}</div>
                    {/if}
                    <div data-control="exportResultPath" class="mcr:break-all mcr:font-mono mcr:text-[11px] mcr:text-foreground">
                      {item.path}
                    </div>
                  </div>
                  {#if editor.canRevealPath}
                    <Button
                      data-control="exportRevealBtn"
                      data-reveal-index={idx}
                      type="button"
                      variant="default"
                      size="xs"
                      class="mcr:shrink-0"
                      onclick={() => void editor.revealPath(item.path)}
                    >
                      <FolderOpen class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
                      <span>開啟資料夾</span>
                    </Button>
                  {/if}
                </div>
              {/each}
            </div>
          {:else}
            <div class="mcr:flex mcr:items-center mcr:gap-2">
              <div data-control="exportResultPath" class="mcr:min-w-0 mcr:flex-1 mcr:break-all mcr:font-mono mcr:text-[11px] mcr:text-foreground">
                {exp.job.output || exp.outputPath}
              </div>
              {#if exp.job.state === 'done' && editor.canRevealPath && (exp.job.output || exp.outputPath)}
                <Button
                  data-control="exportRevealBtn"
                  type="button"
                  variant="default"
                  size="xs"
                  class="mcr:shrink-0"
                  onclick={() => void editor.revealPath(exp.job.output || exp.outputPath)}
                >
                  <FolderOpen class="mcr:h-3 mcr:w-3 mcr:text-muted-foreground" />
                  <span>開啟資料夾</span>
                </Button>
              {/if}
            </div>
          {/if}
        </div>

        {#if exp.job.state === 'failed' && (exp.job.error || exp.localError)}
          <div
            data-control="exportError"
            class="mcr:rounded-sm mcr:border mcr:border-destructive/60 mcr:bg-destructive/15 mcr:px-2.5 mcr:py-2 mcr:text-[11px] mcr:text-destructive"
          >
            {exp.job.error || exp.localError}
          </div>
        {/if}

        <DialogFooter>
          {#if exp.isRunning}
            <Button
              data-control="exportBackgroundBtn"
              variant="default"
              size="sm"
              onclick={() => exp.closeDialog()}
            >
              背景繼續
            </Button>
            <Button
              data-control="exportCancelBtn"
              variant="destructive"
              size="sm"
              disabled={exp.cancelling}
              onclick={() => void editor.cancelExport()}
            >
              {exp.cancelling ? '正在取消…' : '取消輸出'}
            </Button>
          {:else}
            <Button
              data-control="exportResetBtn"
              variant="default"
              size="sm"
              onclick={() => exp.resetResult()}
            >
              重新設定
            </Button>
            <Button
              data-control="exportCloseBtn"
              variant="primary"
              size="sm"
              onclick={() => exp.closeDialog()}
            >
              完成
            </Button>
          {/if}
        </DialogFooter>
      </div>
    {:else}
      <form data-control="renderForm" class="mcr:flex mcr:flex-col mcr:gap-3" onsubmit={handleSubmit}>
        <!-- Output folder & filename -->
        <div class="mcr:flex mcr:flex-col mcr:gap-2">
          <div class="mcr:flex mcr:flex-col mcr:gap-1">
            <Label for={editor.id('exportOutputDir')} class="mcr:text-[12px] mcr:text-muted-foreground">輸出資料夾</Label>
            <div class="mcr:flex mcr:items-center mcr:gap-1.5">
              <Input
                id={editor.id('exportOutputDir')}
                data-control="exportOutputDir"
                type="text"
                placeholder="C:\Videos"
                value={exp.outputDir}
                oninput={e => exp.setOutputDir((e.currentTarget as HTMLInputElement).value)}
                class="mcr:flex-1 mcr:font-mono mcr:text-[12px]"
              />
              {#if editor.canPickDirectory}
                <Button
                  data-control="exportPickDirBtn"
                  type="button"
                  variant="default"
                  size="sm"
                  onclick={() => void editor.pickExportDirectory()}
                >
                  <FolderOpen class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
                  <span>選擇資料夾…</span>
                </Button>
              {/if}
            </div>
          </div>

          <div class="mcr:flex mcr:flex-col mcr:gap-1">
            <Label for={editor.id('exportOutputName')} class="mcr:text-[12px] mcr:text-muted-foreground">檔名 (.mp4)</Label>
            <div class="mcr:flex mcr:items-center mcr:gap-1.5">
              <Input
                id={editor.id('exportOutputName')}
                data-control="exportOutputName"
                type="text"
                required
                placeholder="replay.mp4"
                bind:value={editor.exportState.outputName}
                class="mcr:flex-1 mcr:font-mono mcr:text-[12px]"
              />
              {#if editor.canPickSavePath}
                <Button
                  data-control="exportBrowseBtn"
                  type="button"
                  variant="default"
                  size="sm"
                  onclick={() => void editor.pickExportPath()}
                >
                  <FolderOpen class="mcr:h-3.5 mcr:w-3.5 mcr:text-muted-foreground" />
                  <span>瀏覽…</span>
                </Button>
              {/if}
            </div>
          </div>
        </div>

        {#if hasMaskBoxes}
          <div class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted mcr:p-2.5">
            <Label class="mcr:text-[11px] mcr:font-semibold mcr:text-foreground">遮罩輸出</Label>
            <ToggleGroup
              data-control="exportMaskMode"
              value={exp.maskMode}
              onValueChange={val => {
                if (val === 'masked' || val === 'unmasked' || val === 'both') exp.maskMode = val;
              }}
              class="mcr:grid mcr:w-full mcr:grid-cols-3"
            >
              {#each maskModeOptions as opt (opt.value)}
                <ToggleGroupItem value={opt.value} data-mask-mode={opt.value} class="mcr:justify-center mcr:px-1 mcr:text-[11px]">
                  {opt.label}
                </ToggleGroupItem>
              {/each}
            </ToggleGroup>
            {#if plannedOutputs.length > 0}
              <div data-control="exportResolvedOutputs" class="mcr:flex mcr:flex-col mcr:gap-0.5 mcr:rounded-sm mcr:bg-row mcr:px-2 mcr:py-1.5 mcr:font-mono mcr:text-[10px] mcr:text-muted-foreground">
                {#each plannedOutputs as item (item.path)}
                  <div class="mcr:break-all">
                    {#if item.label}<span class="mcr:mr-1.5 mcr:font-sans mcr:text-foreground">{item.label}：</span>{/if}{item.path}
                  </div>
                {/each}
              </div>
            {/if}
          </div>
        {/if}

        <!-- Resolution -->
        <div class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted mcr:p-2.5">
          <Label class="mcr:text-[11px] mcr:font-semibold mcr:text-foreground">解析度</Label>
          <ToggleGroup
            data-control="exportResPreset"
            value={exp.resolutionPreset}
            onValueChange={val => {
              if (val) exp.applyResolutionPreset(val as ResolutionPreset);
            }}
            class="mcr:grid mcr:w-full mcr:grid-cols-5"
          >
            {#each resOptions as opt (opt.value)}
              <ToggleGroupItem value={opt.value} data-res-preset={opt.value} class="mcr:justify-center mcr:text-[11px]">
                {opt.label}
              </ToggleGroupItem>
            {/each}
          </ToggleGroup>
          <div class="mcr:grid mcr:grid-cols-2 mcr:gap-2">
            <div class="mcr:flex mcr:items-center mcr:gap-1.5">
              <Label for={editor.id('exportWidth')} class="mcr:w-10 mcr:text-[11px] mcr:text-muted-foreground">寬度</Label>
              <Input
                id={editor.id('exportWidth')}
                data-control="exportWidth"
                type="number"
                min="16"
                max="7680"
                step="2"
                value={exp.width}
                class="mcr:h-7 mcr:flex-1 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
                onchange={e => exp.setCustomDimension('width', Number((e.currentTarget as HTMLInputElement).value))}
              />
            </div>
            <div class="mcr:flex mcr:items-center mcr:gap-1.5">
              <Label for={editor.id('exportHeight')} class="mcr:w-10 mcr:text-[11px] mcr:text-muted-foreground">高度</Label>
              <Input
                id={editor.id('exportHeight')}
                data-control="exportHeight"
                type="number"
                min="16"
                max="4320"
                step="2"
                value={exp.height}
                class="mcr:h-7 mcr:flex-1 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
                onchange={e => exp.setCustomDimension('height', Number((e.currentTarget as HTMLInputElement).value))}
              />
            </div>
          </div>
        </div>

        <!-- FPS & Range -->
        <div class="mcr:grid mcr:grid-cols-2 mcr:gap-2.5">
          <div class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted mcr:p-2.5">
            <Label class="mcr:text-[11px] mcr:font-semibold mcr:text-foreground">影格率 (FPS)</Label>
            <ToggleGroup
              data-control="exportFps"
              value={String(exp.fps)}
              onValueChange={val => {
                const n = Number(val);
                if (n === 24 || n === 30 || n === 60) exp.fps = n;
              }}
              class="mcr:grid mcr:w-full mcr:grid-cols-3"
            >
              {#each fpsOptions as rate (rate)}
                <ToggleGroupItem value={String(rate)} data-fps={rate} class="mcr:justify-center mcr:font-mono mcr:text-[11px]">
                  {rate}
                </ToggleGroupItem>
              {/each}
            </ToggleGroup>
          </div>

          <div class="mcr:flex mcr:flex-col mcr:gap-1.5 mcr:rounded-md mcr:border mcr:border-border mcr:bg-muted mcr:p-2.5">
            <Label class="mcr:text-[11px] mcr:font-semibold mcr:text-foreground">輸出區間</Label>
            <ToggleGroup
              data-control="exportRangeMode"
              value={exp.rangeMode}
              onValueChange={val => {
                if (val === 'track' || val === 'trim' || val === 'custom') exp.rangeMode = val;
              }}
              class="mcr:grid mcr:w-full mcr:grid-cols-3"
            >
              {#each rangeOptions as opt (opt.value)}
                <ToggleGroupItem value={opt.value} data-range-mode={opt.value} class="mcr:justify-center mcr:px-1 mcr:text-[11px]">
                  {opt.label}
                </ToggleGroupItem>
              {/each}
            </ToggleGroup>
          </div>
        </div>

        {#if exp.rangeMode === 'custom'}
          <div class="mcr:grid mcr:grid-cols-2 mcr:gap-2 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row mcr:p-2">
            <div class="mcr:flex mcr:flex-col mcr:gap-1">
              <Label for={editor.id('exportCustomStart')} class="mcr:text-[11px] mcr:text-muted-foreground">起始（秒）</Label>
              <Input
                id={editor.id('exportCustomStart')}
                data-control="exportCustomStart"
                type="number"
                min="0"
                step="any"
                bind:value={editor.exportState.customStartSec}
                class="mcr:h-7 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
              />
            </div>
            <div class="mcr:flex mcr:flex-col mcr:gap-1">
              <Label for={editor.id('exportCustomEnd')} class="mcr:text-[11px] mcr:text-muted-foreground">結束（秒）</Label>
              <Input
                id={editor.id('exportCustomEnd')}
                data-control="exportCustomEnd"
                type="number"
                min="0.05"
                step="any"
                bind:value={editor.exportState.customEndSec}
                class="mcr:h-7 mcr:text-right mcr:font-mono mcr:text-[12px] mcr:tabular-nums"
              />
            </div>
          </div>
        {:else}
          <div class="mcr:flex mcr:items-center mcr:justify-between mcr:gap-2 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-row mcr:px-2.5 mcr:py-1.5 mcr:text-[11px] mcr:text-muted-foreground">
            <span>實際輸出範圍</span>
            <span data-control="exportResolvedRange" class="mcr:font-mono mcr:text-foreground">
              錄影 {(resolvedRange[0] / 1000).toFixed(2)}s – {(resolvedRange[1] / 1000).toFixed(2)}s
              {#if exp.rangeMode === 'track' && Math.abs((resolvedRange[1] - resolvedRange[0]) - estimatedOutputMs) >= 50}
                · 輸出 {(estimatedOutputMs / 1000).toFixed(2)}s
              {/if}
              （約 {estimatedFrames} 格）
            </span>
          </div>
        {/if}

        {#if editor.preview.quickModePending}
          <div
            data-control="exportQuickIndexBanner"
            class="mcr:flex mcr:items-start mcr:gap-2 mcr:rounded-sm mcr:border mcr:border-warning/50 mcr:bg-warning/10 mcr:px-2.5 mcr:py-2 mcr:text-[11px] mcr:leading-snug mcr:text-foreground"
          >
            <Info class="mcr:mt-0.5 mcr:h-3.5 mcr:w-3.5 mcr:shrink-0 mcr:text-warning" />
            <span>Replay Mod 正在建立快速跳轉索引：可以直接輸出；即時預覽在索引完成後才會更新。</span>
          </div>
        {:else if exp.quickIndexing && exp.quickIndexingDetail}
          <div
            data-control="exportQuickIndexDetail"
            class="mcr:rounded-sm mcr:border mcr:border-warning/50 mcr:bg-warning/10 mcr:px-2.5 mcr:py-2 mcr:text-[11px] mcr:leading-snug mcr:text-foreground"
          >
            {exp.quickIndexingDetail}
          </div>
        {/if}

        <div class="mcr:flex mcr:items-start mcr:gap-2 mcr:rounded-sm mcr:border mcr:border-border mcr:bg-muted/70 mcr:px-2.5 mcr:py-2 mcr:text-[11px] mcr:leading-snug mcr:text-muted-foreground">
          <Info class="mcr:mt-0.5 mcr:h-3.5 mcr:w-3.5 mcr:shrink-0 mcr:text-primary" />
          <span>開始輸出前會自動將攝影機路徑與方塊遮罩寫回錄影檔，並指示預覽客戶端重新載入錄影。</span>
        </div>

        {#if exp.localError}
          <div
            data-control="exportLocalError"
            class="mcr:rounded-sm mcr:border mcr:border-destructive/60 mcr:bg-destructive/15 mcr:px-2.5 mcr:py-2 mcr:text-[11px] mcr:text-destructive"
          >
            {exp.localError}
          </div>
        {/if}

        <DialogFooter>
          <Button type="button" variant="default" size="sm" onclick={() => exp.closeDialog()}>
            取消
          </Button>
          <Button data-control="exportStartBtn" type="submit" variant="primary" size="sm">
            <Clapperboard class="mcr:h-3.5 mcr:w-3.5" />
            <span>開始輸出</span>
          </Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>
