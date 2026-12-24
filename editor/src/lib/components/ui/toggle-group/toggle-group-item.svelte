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
    'mcr:inline-flex mcr:h-5 mcr:items-center mcr:justify-center mcr:gap-1 mcr:rounded-[2px] mcr:px-2 mcr:text-[11px] mcr:font-normal mcr:text-muted-foreground mcr:transition-colors mcr:cursor-pointer mcr:hover:bg-secondary mcr:hover:text-foreground mcr:focus-visible:outline-none mcr:focus-visible:ring-1 mcr:focus-visible:ring-ring mcr:disabled:pointer-events-none mcr:disabled:opacity-45 mcr:data-[state=on]:bg-accent mcr:data-[state=on]:text-foreground',
    className,
  )}
  {...restProps}
/>
