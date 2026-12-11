<script lang="ts">
  import { Checkbox as CheckboxPrimitive } from 'bits-ui';
  import Check from '@lucide/svelte/icons/check';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    checked = $bindable(false),
    indeterminate = $bindable(false),
    class: className,
    ...restProps
  }: CheckboxPrimitive.RootProps = $props();
</script>

<CheckboxPrimitive.Root
  bind:ref
  bind:checked
  bind:indeterminate
  class={cn(
    'mcr:peer mcr:inline-flex mcr:h-3.5 mcr:w-3.5 mcr:shrink-0 mcr:items-center mcr:justify-center mcr:rounded-[4px] mcr:border mcr:border-border-strong mcr:bg-input mcr:text-foreground mcr:transition-colors mcr:cursor-pointer mcr:hover:border-muted-foreground mcr:focus-visible:outline-none mcr:focus-visible:ring-2 mcr:focus-visible:ring-ring mcr:disabled:cursor-not-allowed mcr:disabled:opacity-50 mcr:data-[state=checked]:border-muted-foreground mcr:data-[state=checked]:bg-secondary-hover',
    className,
  )}
  {...restProps}
>
  {#snippet children({ checked: isChecked })}
    {#if isChecked}
      <Check class="mcr:h-2.5 mcr:w-2.5 mcr:stroke-[3]" />
    {/if}
  {/snippet}
</CheckboxPrimitive.Root>
