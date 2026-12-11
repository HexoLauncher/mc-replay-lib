<script lang="ts">
  import { ToggleGroup as ToggleGroupPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    ...restProps
  }: ToggleGroupPrimitive.ItemProps = $props();
</script>

<ToggleGroupPrimitive.Item
  bind:ref
  class={cn(
    'mcr:inline-flex mcr:h-5 mcr:items-center mcr:justify-center mcr:gap-1 mcr:rounded-[4px] mcr:px-2 mcr:text-[11px] mcr:font-medium mcr:text-muted-foreground mcr:transition-colors mcr:cursor-pointer mcr:hover:bg-secondary-hover mcr:hover:text-foreground mcr:focus-visible:outline-none mcr:focus-visible:ring-2 mcr:focus-visible:ring-ring mcr:disabled:pointer-events-none mcr:disabled:opacity-45 mcr:data-[state=on]:bg-primary-soft mcr:data-[state=on]:text-primary mcr:data-[state=on]:shadow-[inset_0_0_0_1px_rgb(229_52_63_/_0.42)]',
    className,
  )}
  {...restProps}
/>
