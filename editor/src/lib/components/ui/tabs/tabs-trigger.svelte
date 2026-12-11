<script lang="ts">
  import { Tabs as TabsPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    ...restProps
  }: TabsPrimitive.TriggerProps = $props();
</script>

<TabsPrimitive.Trigger
  bind:ref
  class={cn(
    'mcr:inline-flex mcr:items-center mcr:justify-center mcr:rounded-sm mcr:px-2 mcr:py-1.5 mcr:text-[12px] mcr:font-medium mcr:text-muted-foreground mcr:transition-colors mcr:cursor-pointer mcr:hover:bg-secondary/70 mcr:hover:text-foreground mcr:focus-visible:outline-none mcr:focus-visible:ring-2 mcr:focus-visible:ring-ring mcr:data-[state=active]:bg-card mcr:data-[state=active]:text-foreground',
    className,
  )}
  {...restProps}
/>
