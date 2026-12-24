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
    'mcr:relative mcr:inline-flex mcr:h-7 mcr:items-center mcr:justify-center mcr:gap-1.5 mcr:px-2.5 mcr:text-[12px] mcr:font-normal mcr:text-muted-foreground mcr:transition-colors mcr:cursor-pointer mcr:select-none mcr:hover:text-foreground mcr:focus-visible:outline-none mcr:focus-visible:ring-1 mcr:focus-visible:ring-ring mcr:data-[state=active]:font-medium mcr:data-[state=active]:text-foreground mcr:data-[state=active]:shadow-[inset_0_-2px_0_var(--mcr-foreground)]',
    className,
  )}
  {...restProps}
/>
