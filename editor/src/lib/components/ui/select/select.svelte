<script lang="ts">
  import { Select as SelectPrimitive } from 'bits-ui';

  type SingleSelectProps = Omit<Extract<SelectPrimitive.RootProps, { type: 'single' }>, 'type'>;

  let {
    open = $bindable(false),
    value = $bindable(''),
    ...restProps
  }: SingleSelectProps = $props();
</script>

<SelectPrimitive.Root type="single" bind:open bind:value {...restProps} />
