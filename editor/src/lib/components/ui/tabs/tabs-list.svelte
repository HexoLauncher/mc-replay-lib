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
  class={cn('mcr:inline-flex mcr:items-center mcr:gap-1 mcr:bg-muted mcr:p-1', className)}
  {...restProps}
/>
