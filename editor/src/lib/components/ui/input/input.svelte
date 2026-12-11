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
    'mcr:flex mcr:h-7 mcr:w-full mcr:rounded-sm mcr:border mcr:border-border mcr:bg-input mcr:px-2 mcr:py-1 mcr:text-[12px] mcr:text-foreground mcr:placeholder:text-faint mcr:transition-[border-color,box-shadow] mcr:focus-visible:outline-none mcr:focus-visible:border-primary mcr:focus-visible:ring-2 mcr:focus-visible:ring-ring mcr:disabled:cursor-not-allowed mcr:disabled:opacity-50',
    className,
  )}
  {...restProps}
/>
