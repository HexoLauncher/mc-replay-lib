<script lang="ts">
  import { Combobox as ComboboxPrimitive } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { cn } from '../../../utils.js';
  import { getEditorOptional } from '../portal.js';

  let {
    ref = $bindable(null),
    sideOffset = 2,
    align = 'start',
    preventScroll = false,
    class: className,
    children,
    ...restProps
  }: ComboboxPrimitive.ContentProps & { children?: Snippet } = $props();

  const editor = getEditorOptional();
  const portalTarget = $derived(editor?.portalTarget);
</script>

<ComboboxPrimitive.Portal to={portalTarget} disabled={!portalTarget}>
  <ComboboxPrimitive.Content
    bind:ref
    {sideOffset}
    {align}
    {preventScroll}
    class={cn(
      'mcr:z-50 mcr:w-[var(--bits-combobox-anchor-width)] mcr:min-w-[10rem] mcr:overflow-hidden mcr:rounded-md mcr:border mcr:border-border-strong mcr:bg-popover mcr:p-1 mcr:text-popover-foreground mcr:shadow-[0_6px_18px_#00000080]',
      className,
    )}
    {...restProps}
  >
    <ComboboxPrimitive.Viewport class="mcr:max-h-56 mcr:overflow-y-auto">
      {@render children?.()}
    </ComboboxPrimitive.Viewport>
  </ComboboxPrimitive.Content>
</ComboboxPrimitive.Portal>
