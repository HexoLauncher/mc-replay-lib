<script lang="ts">
  import { DropdownMenu as DropdownMenuPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    ...restProps
  }: DropdownMenuPrimitive.ItemProps = $props();
</script>

<DropdownMenuPrimitive.Item
  bind:ref
  class={cn(
    'mcr:relative mcr:flex mcr:w-full mcr:cursor-pointer mcr:select-none mcr:items-center mcr:justify-between mcr:gap-4 mcr:rounded-sm mcr:px-2 mcr:py-1 mcr:text-[12px] mcr:font-normal mcr:text-popover-foreground mcr:outline-none mcr:transition-colors mcr:data-[highlighted]:bg-accent mcr:data-[highlighted]:text-accent-foreground mcr:data-[disabled]:pointer-events-none mcr:data-[disabled]:opacity-40',
    className,
  )}
  {...restProps}
/>
