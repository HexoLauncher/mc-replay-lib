<script lang="ts">
  import { DropdownMenu as DropdownMenuPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';
  import { getEditorOptional } from '../portal.js';

  let {
    ref = $bindable(null),
    sideOffset = 4,
    align = 'start',
    preventScroll = false,
    class: className,
    ...restProps
  }: DropdownMenuPrimitive.ContentProps = $props();

  const editor = getEditorOptional();
  const portalTarget = $derived(editor?.portalTarget);
</script>

<DropdownMenuPrimitive.Portal to={portalTarget} disabled={!portalTarget}>
  <DropdownMenuPrimitive.Content
    bind:ref
    {sideOffset}
    {align}
    {preventScroll}
    class={cn(
      'mcr:z-50 mcr:min-w-[196px] mcr:overflow-hidden mcr:rounded-md mcr:border mcr:border-border-strong mcr:bg-popover mcr:p-1 mcr:text-popover-foreground mcr:shadow-[0_6px_20px_#00000066] mcr:focus-visible:outline-none',
      className,
    )}
    {...restProps}
  />
</DropdownMenuPrimitive.Portal>
