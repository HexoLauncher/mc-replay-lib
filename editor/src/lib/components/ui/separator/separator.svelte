<script lang="ts">
  import { Separator as SeparatorPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    orientation = 'horizontal',
    ...restProps
  }: SeparatorPrimitive.RootProps = $props();
</script>

<SeparatorPrimitive.Root
  bind:ref
  {orientation}
  class={cn(
    'mcr:shrink-0 mcr:bg-border',
    orientation === 'horizontal' ? 'mcr:h-px mcr:w-full' : 'mcr:h-full mcr:w-px',
    className,
  )}
  {...restProps}
/>
