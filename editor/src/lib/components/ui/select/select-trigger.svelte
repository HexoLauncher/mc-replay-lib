<script lang="ts">
  import { Select as SelectPrimitive } from 'bits-ui';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import type { Snippet } from 'svelte';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    children,
    ...restProps
  }: SelectPrimitive.TriggerProps & { children?: Snippet } = $props();
</script>

<SelectPrimitive.Trigger
  bind:ref
  class={cn(
    'mcr:flex mcr:h-6 mcr:w-full mcr:items-center mcr:justify-between mcr:gap-2 mcr:rounded-sm mcr:border mcr:border-border-strong/60 mcr:bg-input mcr:px-2 mcr:text-[12px] mcr:font-normal mcr:text-foreground mcr:cursor-pointer mcr:hover:bg-secondary mcr:focus-visible:outline-none mcr:focus-visible:border-ring mcr:focus-visible:ring-1 mcr:focus-visible:ring-ring mcr:disabled:cursor-not-allowed mcr:disabled:opacity-50',
    className,
  )}
  {...restProps}
>
  <span class="mcr:truncate">{@render children?.()}</span>
  <ChevronDown class="mcr:h-3 mcr:w-3 mcr:shrink-0 mcr:text-muted-foreground" />
</SelectPrimitive.Trigger>
