<script lang="ts">
  import { Slider as SliderPrimitive } from 'bits-ui';
  import { cn } from '../../../utils.js';

  type SingleSliderProps = Omit<Extract<SliderPrimitive.RootProps, { type: 'single' }>, 'type'>;

  let {
    ref = $bindable(null),
    value = $bindable(0),
    class: className,
    min = 0,
    max = 100,
    step = 1,
    ...restProps
  }: SingleSliderProps = $props();
</script>

<SliderPrimitive.Root
  bind:ref
  type="single"
  bind:value
  {min}
  {max}
  {step}
  class={cn('mcr:relative mcr:flex mcr:w-full mcr:touch-none mcr:select-none mcr:items-center', className)}
  {...restProps}
>
  <span class="mcr:relative mcr:h-1 mcr:w-full mcr:grow mcr:overflow-hidden mcr:rounded-sm mcr:bg-input">
    <SliderPrimitive.Range class="mcr:absolute mcr:h-full mcr:bg-muted-foreground" />
  </span>
  <SliderPrimitive.Thumb
    index={0}
    class="mcr:block mcr:h-3 mcr:w-3 mcr:rounded-sm mcr:border mcr:border-border-strong mcr:bg-foreground mcr:transition-colors mcr:focus-visible:outline-none mcr:focus-visible:ring-1 mcr:focus-visible:ring-ring mcr:disabled:pointer-events-none mcr:disabled:opacity-50"
  />
</SliderPrimitive.Root>
