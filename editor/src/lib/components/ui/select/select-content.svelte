<script lang="ts">
  import { Select as SelectPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';
  import { getEditorOptional } from '../portal.js';

  let {
    ref = $bindable(null),
    sideOffset = 4,
    preventScroll = false,
    class: className,
    ...restProps
  }: SelectPrimitive.ContentProps = $props();

  const editor = getEditorOptional();
  const portalTarget = $derived(editor?.portalTarget);
</script>

<SelectPrimitive.Portal to={portalTarget} disabled={!portalTarget}>
  <SelectPrimitive.Content
    bind:ref
    {sideOffset}
    {preventScroll}
    class={cn(
      'mcr:z-50 mcr:max-h-64 mcr:min-w-[8rem] mcr:overflow-y-auto mcr:rounded-md mcr:border mcr:border-border-strong mcr:bg-popover mcr:p-1 mcr:text-popover-foreground mcr:shadow-[0_6px_20px_#00000066]',
      className,
    )}
    {...restProps}
  />
</SelectPrimitive.Portal>
