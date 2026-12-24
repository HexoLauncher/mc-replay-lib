<script lang="ts">
  import { Combobox as ComboboxPrimitive } from 'bits-ui';

  type MultiComboboxProps = Omit<Extract<ComboboxPrimitive.RootProps, { type: 'multiple' }>, 'type'>;

  let {
    value = $bindable<string[]>([]),
    open = $bindable(false),
    ...restProps
  }: MultiComboboxProps = $props();
</script>

<ComboboxPrimitive.Root type="multiple" bind:value bind:open {...restProps} />
