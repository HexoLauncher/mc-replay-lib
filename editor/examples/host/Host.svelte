<script lang="ts">
  import { ReplayEditor, createHttpBackend, type CameraTrack } from 'mc-replay-editor';

  const backendUrl = 'http://127.0.0.1:7878';
  const backend = createHttpBackend(backendUrl);
  const slots = ['a', 'b'] as const;
  let count = $state<0 | 1 | 2>(1);
  let hostActions = $state(0);
  let customTheme = $state(false);
  let trackCommits = $state(0);
  const visibleSlots = $derived(slots.slice(0, count));

  function handleTrackChange(_track: CameraTrack) {
    trackCommits += 1;
  }
</script>

<div class="host-shell">
  <header class="host-toolbar">
    <div class="host-title">
      <strong>宿主工具列</strong>
      <small>{backendUrl}</small>
    </div>
    <div class="host-controls" aria-label="編輯器實例">
      <button type="button" onclick={() => (count = 1)} disabled={count === 1}>掛載</button>
      <button type="button" onclick={() => (count = 0)} disabled={count === 0}>卸載</button>
      <button type="button" onclick={() => (count = 2)} disabled={count === 2}>雙實例</button>
      <button
        type="button"
        class:active={customTheme}
        aria-pressed={customTheme}
        onclick={() => (customTheme = !customTheme)}
      >
        {customTheme ? '還原預設主題' : '覆寫 --mcr-* 主題'}
      </button>
    </div>
    <span class="host-meta" aria-live="polite">路徑提交：{trackCommits}</span>
    <button type="button" class="host-action" onclick={() => (hostActions += 1)}>
      宿主操作 <span>{hostActions}</span>
    </button>
  </header>

  {#if count}
    <main class="host-editors" class:split={count === 2} class:host-custom-theme={customTheme}>
      {#each visibleSlots as slot (slot)}
        <section class="editor-slot" aria-label={`編輯器 ${slot.toUpperCase()}`} data-slot={slot}>
          <ReplayEditor
            {backend}
            storageKey={`replay-host-${slot}`}
            autofocus={count === 1}
            onTrackChange={handleTrackChange}
          />
        </section>
      {/each}
    </main>
  {:else}
    <p class="host-empty">目前沒有掛載的編輯器。</p>
  {/if}
</div>
