<script lang="ts">
  import { Combobox as ComboboxPrimitive } from 'bits-ui';
  import Check from '@lucide/svelte/icons/check';
  import type { Snippet } from 'svelte';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    label,
    children: customChildren,
    ...restProps
  }: Omit<ComboboxPrimitive.ItemProps, 'children'> & {
    children?: Snippet<[{ selected: boolean; highlighted: boolean }]>;
  } = $props();
</script>

<ComboboxPrimitive.Item
  bind:ref
  {label}
  class={cn(
    'mcr:relative mcr:flex mcr:min-h-[22px] mcr:w-full mcr:cursor-pointer mcr:select-none mcr:items-center mcr:rounded-sm mcr:py-0.5 mcr:pl-6 mcr:pr-2 mcr:text-[12px] mcr:font-normal mcr:text-popover-foreground mcr:outline-none mcr:data-[highlighted]:bg-accent mcr:data-[highlighted]:text-accent-foreground mcr:data-[disabled]:pointer-events-none mcr:data-[disabled]:opacity-40',
    className,
  )}
  {...restProps}
>
  {#snippet children({ selected, highlighted })}
    <span class="mcr:absolute mcr:left-1.5 mcr:flex mcr:h-3.5 mcr:w-3.5 mcr:items-center mcr:justify-center mcr:text-foreground">
      {#if selected}
        <Check class="mcr:h-3 mcr:w-3" />
      {/if}
    </span>
    {#if customChildren}
      {@render customChildren({ selected, highlighted })}
    {:else}
      <span class="mcr:truncate">{label}</span>
    {/if}
  {/snippet}
</ComboboxPrimitive.Item>
