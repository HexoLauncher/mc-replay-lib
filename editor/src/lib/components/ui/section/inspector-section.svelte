<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import type { Snippet } from 'svelte';
  import { cn } from '../../../utils.js';

  let {
    title,
    value,
    open = true,
    class: className,
    bodyClass,
    headerRight,
    children,
    ...restProps
  }: {
    title: string;
    value?: string | number;
    open?: boolean;
    class?: string;
    bodyClass?: string;
    headerRight?: Snippet;
    children?: Snippet;
    [key: string]: unknown;
  } = $props();
</script>

<details class={cn('mcr:group mcr:border-b mcr:border-border', className)} {open} {...restProps}>
  <summary
    class="mcr:flex mcr:h-6 mcr:cursor-pointer mcr:list-none mcr:items-center mcr:gap-1.5 mcr:bg-popover mcr:px-2.5 mcr:text-[11px] mcr:font-medium mcr:text-foreground mcr:select-none mcr:hover:bg-secondary/70"
  >
    <ChevronDown class="mcr:h-3 mcr:w-3 mcr:shrink-0 mcr:text-muted-foreground mcr:transition-transform mcr:group-open:rotate-0 mcr:-rotate-90" />
    <span class="mcr:truncate">{title}</span>
    <span class="mcr:flex-1"></span>
    {#if headerRight}
      {@render headerRight()}
    {:else if value !== undefined && value !== ''}
      <span class="mcr:text-[11px] mcr:font-normal mcr:tabular-nums mcr:text-muted-foreground">{value}</span>
    {/if}
  </summary>
  <div class={cn('mcr:flex mcr:flex-col mcr:gap-1.5 mcr:px-2.5 mcr:py-2', bodyClass)}>
    {@render children?.()}
  </div>
</details>
