<script lang="ts">
  import { DropdownMenu as DropdownMenuPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    ...restProps
  }: DropdownMenuPrimitive.GroupHeadingProps = $props();
</script>

<DropdownMenuPrimitive.GroupHeading
  bind:ref
  class={cn('mcr:px-2.5 mcr:py-1 mcr:text-[11px] mcr:font-semibold mcr:text-muted-foreground', className)}
  {...restProps}
/>
