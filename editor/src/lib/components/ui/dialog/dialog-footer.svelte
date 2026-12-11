<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import { cn } from '../../../utils.js';

  let { class: className, children, ...restProps }: HTMLAttributes<HTMLDivElement> & { children?: Snippet } = $props();
</script>

<div class={cn('mcr:mt-3 mcr:flex mcr:items-center mcr:justify-end mcr:gap-2', className)} {...restProps}>
  {@render children?.()}
</div>
