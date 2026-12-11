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
    'mcr:inline-flex mcr:items-center mcr:rounded-sm mcr:border mcr:border-border mcr:bg-muted mcr:p-0.5 mcr:gap-0.5',
    className,
  )}
  {...restProps}
/>
