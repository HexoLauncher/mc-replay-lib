<script lang="ts">
  import { Tooltip as TooltipPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';
  import { getEditorOptional } from '../portal.js';

  let {
    ref = $bindable(null),
    sideOffset = 6,
    class: className,
    ...restProps
  }: TooltipPrimitive.ContentProps = $props();

  const editor = getEditorOptional();
  const portalTarget = $derived(editor?.portalTarget);
</script>

<TooltipPrimitive.Portal to={portalTarget} disabled={!portalTarget}>
  <TooltipPrimitive.Content
    bind:ref
    {sideOffset}
    class={cn(
      'mcr:z-50 mcr:max-w-[280px] mcr:rounded-sm mcr:border mcr:border-border-strong mcr:bg-popover mcr:px-2 mcr:py-1 mcr:text-[11px] mcr:leading-snug mcr:text-popover-foreground mcr:shadow-[0_6px_20px_#00000066]',
      className,
    )}
    {...restProps}
  />
</TooltipPrimitive.Portal>
