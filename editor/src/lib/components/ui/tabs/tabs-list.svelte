<script lang="ts">
  import { Tabs as TabsPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    ...restProps
  }: TabsPrimitive.ListProps = $props();
</script>

<TabsPrimitive.List
  bind:ref
  class={cn('mcr:inline-flex mcr:h-7 mcr:shrink-0 mcr:items-center mcr:gap-0 mcr:border-b mcr:border-border mcr:bg-popover mcr:px-2', className)}
  {...restProps}
/>
