<script lang="ts">
  import { Combobox as ComboboxPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  let {
    ref = $bindable(null),
    class: className,
    searchValue,
    ...restProps
  }: ComboboxPrimitive.InputProps & {
    searchValue?: string;
  } = $props();
</script>

<ComboboxPrimitive.Input bind:ref {...restProps}>
  {#snippet child({ props })}
    <input
      {...props}
      value={searchValue !== undefined ? searchValue : props.value}
      class={cn(
        'mcr:flex mcr:h-6 mcr:w-full mcr:rounded-sm mcr:border mcr:border-border-strong/60 mcr:bg-input mcr:px-2 mcr:py-0.5 mcr:text-[12px] mcr:font-normal mcr:text-foreground mcr:placeholder:text-faint mcr:transition-[border-color] mcr:focus-visible:outline-none mcr:focus-visible:border-ring mcr:focus-visible:ring-1 mcr:focus-visible:ring-ring mcr:disabled:cursor-not-allowed mcr:disabled:opacity-50',
        className,
      )}
    />
  {/snippet}
</ComboboxPrimitive.Input>
