<script lang="ts">
  import { ScrollArea as ScrollAreaPrimitive } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    viewportClass,
    children,
    ...restProps
  }: ScrollAreaPrimitive.RootProps & {
    viewportClass?: string;
    children?: Snippet;
  } = $props();
</script>

<ScrollAreaPrimitive.Root
  bind:ref
  class={cn('mcr:relative mcr:overflow-hidden', className)}
  {...restProps}
>
  <ScrollAreaPrimitive.Viewport class={cn('mcr:h-full mcr:w-full mcr:rounded-[inherit]', viewportClass)}>
    {@render children?.()}
  </ScrollAreaPrimitive.Viewport>
  <ScrollAreaPrimitive.Scrollbar
    orientation="vertical"
    class="mcr:flex mcr:w-2 mcr:touch-none mcr:select-none mcr:p-0.5 mcr:transition-colors"
  >
    <ScrollAreaPrimitive.Thumb class="mcr:relative mcr:flex-1 mcr:rounded-full mcr:bg-secondary-hover" />
  </ScrollAreaPrimitive.Scrollbar>
</ScrollAreaPrimitive.Root>
