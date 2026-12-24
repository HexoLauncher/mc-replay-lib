<script lang="ts">
  import { Select as SelectPrimitive } from 'bits-ui';
  import Check from '@lucide/svelte/icons/check';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    label,
    ...restProps
  }: SelectPrimitive.ItemProps = $props();
</script>

<SelectPrimitive.Item
  bind:ref
  {label}
  class={cn(
    'mcr:relative mcr:flex mcr:w-full mcr:cursor-pointer mcr:select-none mcr:items-center mcr:rounded-sm mcr:py-1 mcr:pl-6 mcr:pr-2 mcr:text-[12px] mcr:font-normal mcr:outline-none mcr:data-[highlighted]:bg-accent mcr:data-[highlighted]:text-accent-foreground mcr:data-[disabled]:pointer-events-none mcr:data-[disabled]:opacity-40',
    className,
  )}
  {...restProps}
>
  {#snippet children({ selected })}
    {#if selected}
      <span class="mcr:absolute mcr:left-1.5 mcr:flex mcr:h-3.5 mcr:w-3.5 mcr:items-center mcr:justify-center">
        <Check class="mcr:h-3 mcr:w-3" />
      </span>
    {/if}
    {label}
  {/snippet}
</SelectPrimitive.Item>
