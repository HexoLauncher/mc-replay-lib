<script lang="ts">
  import { Dialog as DialogPrimitive } from 'bits-ui';
  import type { Snippet } from 'svelte';
  import { cn } from '../../../utils.js';
  import { getEditorOptional } from '../portal.js';

  let {
    ref = $bindable(null),
    class: className,
    preventScroll = false,
    preventBodyPointerEvents = false,
    children,
    ...restProps
  }: DialogPrimitive.ContentProps & { children?: Snippet } = $props();

  const editor = getEditorOptional();
  const portalTarget = $derived(editor?.portalTarget);
</script>

<DialogPrimitive.Portal to={portalTarget} disabled={!portalTarget}>
  <DialogPrimitive.Overlay class="mcr:fixed mcr:inset-0 mcr:z-50 mcr:bg-[#0c080a]/65 mcr:backdrop-blur-[1px] mcr:data-[state=closed]:hidden" />
  <DialogPrimitive.Content
    bind:ref
    {preventScroll}
    {preventBodyPointerEvents}
    class={cn(
      'mcr:fixed mcr:left-1/2 mcr:top-1/2 mcr:z-50 mcr:w-[min(92vw,460px)] mcr:-translate-x-1/2 mcr:-translate-y-1/2 mcr:rounded-lg mcr:border mcr:border-border-strong mcr:bg-popover mcr:p-4 mcr:text-popover-foreground mcr:shadow-[0_24px_64px_#000000a6] mcr:focus-visible:outline-none mcr:data-[state=closed]:hidden',
      className,
    )}
    {...restProps}
  >
    {@render children?.()}
  </DialogPrimitive.Content>
</DialogPrimitive.Portal>
