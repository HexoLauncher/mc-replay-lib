<script lang="ts">
  import { ToggleGroup as ToggleGroupPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  type SingleToggleGroupProps = Omit<Extract<ToggleGroupPrimitive.RootProps, { type: 'single' }>, 'type'>;

  let {
    ref = $bindable(null),
    value = $bindable(''),
    class: className,
    ...restProps
  }: SingleToggleGroupProps = $props();
</script>

<ToggleGroupPrimitive.Root
  bind:ref
  type="single"
  bind:value
  class={cn(
    'mcr:inline-flex mcr:items-center mcr:rounded-sm mcr:border mcr:border-border-strong/50 mcr:bg-input mcr:p-[2px] mcr:gap-[2px]',
    className,
  )}
  {...restProps}
/>
