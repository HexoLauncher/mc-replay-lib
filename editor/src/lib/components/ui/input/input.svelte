<script lang="ts">
  import type { HTMLInputAttributes } from 'svelte/elements';
  import { cn } from '../../../utils.js';

  let {
    class: className,
    value = $bindable(),
    ref = $bindable(null),
    ...restProps
  }: HTMLInputAttributes & {
    ref?: HTMLInputElement | null;
  } = $props();
</script>

<input
  bind:this={ref}
  bind:value
  class={cn(
    'mcr:flex mcr:h-6 mcr:w-full mcr:rounded-sm mcr:border mcr:border-border-strong/60 mcr:bg-input mcr:px-2 mcr:py-0.5 mcr:text-[12px] mcr:font-normal mcr:text-foreground mcr:placeholder:text-faint mcr:transition-[border-color] mcr:focus-visible:outline-none mcr:focus-visible:border-ring mcr:focus-visible:ring-1 mcr:focus-visible:ring-ring mcr:disabled:cursor-not-allowed mcr:disabled:opacity-50',
    className,
  )}
  {...restProps}
/>
