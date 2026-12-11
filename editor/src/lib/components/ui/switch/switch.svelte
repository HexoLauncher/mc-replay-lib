<script lang="ts">
  import { Switch as SwitchPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    checked = $bindable(false),
    class: className,
    ...restProps
  }: SwitchPrimitive.RootProps = $props();
</script>

<SwitchPrimitive.Root
  bind:ref
  bind:checked
  class={cn(
    'mcr:peer mcr:inline-flex mcr:h-4 mcr:w-7 mcr:shrink-0 mcr:cursor-pointer mcr:items-center mcr:rounded-full mcr:border mcr:border-border-strong mcr:bg-input mcr:p-0.5 mcr:transition-colors mcr:focus-visible:outline-none mcr:focus-visible:ring-2 mcr:focus-visible:ring-ring mcr:disabled:cursor-not-allowed mcr:disabled:opacity-50 mcr:data-[state=checked]:border-primary mcr:data-[state=checked]:bg-primary',
    className,
  )}
  {...restProps}
>
  <SwitchPrimitive.Thumb
    class="mcr:pointer-events-none mcr:block mcr:h-2.5 mcr:w-2.5 mcr:rounded-full mcr:bg-foreground mcr:transition-transform mcr:data-[state=checked]:translate-x-3 mcr:data-[state=unchecked]:translate-x-0"
  />
</SwitchPrimitive.Root>
