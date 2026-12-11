<script lang="ts">
  import { DropdownMenu as DropdownMenuPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    ...restProps
  }: DropdownMenuPrimitive.TriggerProps = $props();
</script>

<DropdownMenuPrimitive.Trigger
  bind:ref
  class={cn(
    'mcr:inline-flex mcr:h-6 mcr:items-center mcr:gap-1 mcr:rounded-sm mcr:border mcr:border-transparent mcr:bg-transparent mcr:px-2 mcr:text-[12px] mcr:font-medium mcr:text-foreground mcr:transition-colors mcr:cursor-pointer mcr:select-none mcr:hover:bg-secondary-hover mcr:focus-visible:outline-none mcr:focus-visible:ring-2 mcr:focus-visible:ring-ring mcr:data-[state=open]:bg-secondary-hover',
    className,
  )}
  {...restProps}
/>
