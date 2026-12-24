<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import { cn } from '../../utils.js';

  let {
    class: className,
    children,
    ...restProps
  }: HTMLAttributes<HTMLElement> & { children?: Snippet } = $props();
</script>

<kbd
  class={cn(
    'mcr:inline-flex mcr:items-center mcr:rounded-[2px] mcr:border mcr:border-border-strong/60 mcr:bg-input mcr:px-1 mcr:py-px mcr:font-mono mcr:text-[10px] mcr:leading-tight mcr:text-muted-foreground',
    className,
  )}
  {...restProps}
>
  {@render children?.()}
</kbd>
