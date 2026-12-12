<script lang="ts">
  import type { Snippet } from 'svelte';
  import Tooltip from './tooltip.svelte';
  import TooltipContent from './tooltip-content.svelte';
  import TooltipTrigger from './tooltip-trigger.svelte';
  import Kbd from '../kbd.svelte';

  let {
    text,
    shortcut,
    side = 'bottom',
    children,
  }: {
    text: string;
    shortcut?: string;
    side?: 'top' | 'bottom' | 'left' | 'right';
    children: Snippet<[Record<string, unknown>]>;
  } = $props();
</script>

{#if text}
  <Tooltip>
    <TooltipTrigger>
      {#snippet child({ props })}
        {@render children(props)}
      {/snippet}
    </TooltipTrigger>
    <TooltipContent {side} class="mcr:flex mcr:items-center mcr:gap-1.5">
      <span class="mcr:whitespace-pre-line">{text}</span>
      {#if shortcut}
        <Kbd class="mcr:bg-background mcr:text-foreground">{shortcut}</Kbd>
      {/if}
    </TooltipContent>
  </Tooltip>
{:else}
  {@render children({})}
{/if}
