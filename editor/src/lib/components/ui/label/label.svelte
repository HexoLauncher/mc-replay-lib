<script lang="ts">
  import { Label as LabelPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    ...restProps
  }: LabelPrimitive.RootProps = $props();
</script>

<LabelPrimitive.Root
  bind:ref
  class={cn('mcr:text-[12px] mcr:font-medium mcr:leading-none mcr:text-muted-foreground mcr:select-none', className)}
  {...restProps}
/>
