<script lang="ts">
  import { splitters, type createLayout } from '../state/editor-layout.js';
  import { Tip } from './ui/tooltip/index.js';

  let { name, layout }: {
    name: keyof typeof splitters;
    layout: ReturnType<typeof createLayout>;
  } = $props();
  const horizontal = $derived(splitters[name].axis === 'x');
</script>

<Tip text={horizontal ? '拖曳調整寬度，雙擊重設' : '拖曳調整高度，雙擊重設'}>
  {#snippet children(props)}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      {...props}
      class="splitter"
      class:splitter-x={horizontal}
      class:splitter-y={!horizontal}
      data-split={name}
      onpointerdown={event => layout.start(name, event)}
      ondblclick={() => layout.reset(name)}
    ></div>
  {/snippet}
</Tip>
