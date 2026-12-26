<script lang="ts">
  let {
    src,
  }: {
    src: string | null | undefined;
  } = $props();

  let failedSrc = $state<string | null>(null);

  $effect.pre(() => {
    if (failedSrc !== null && src !== failedSrc) {
      failedSrc = null;
    }
  });

  const visibleSrc = $derived(src && failedSrc !== src ? src : null);
</script>

<span
  data-control="maskBlockIcon"
  class="mcr:inline-flex mcr:h-[18px] mcr:w-[18px] mcr:shrink-0 mcr:items-center mcr:justify-center"
  aria-hidden="true"
>
  {#if visibleSrc}
    <img
      src={visibleSrc}
      alt=""
      width="18"
      height="18"
      loading="lazy"
      decoding="async"
      draggable="false"
      class="mcr:h-[18px] mcr:w-[18px] mcr:object-contain"
      style="image-rendering: pixelated;"
      onerror={() => {
        failedSrc = visibleSrc;
      }}
    />
  {/if}
</span>
