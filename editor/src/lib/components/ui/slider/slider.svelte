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
  <span class="mcr:relative mcr:h-1.5 mcr:w-full mcr:grow mcr:overflow-hidden mcr:rounded-full mcr:bg-input">
    <SliderPrimitive.Range class="mcr:absolute mcr:h-full mcr:bg-primary" />
  </span>
  <SliderPrimitive.Thumb
    index={0}
    class="mcr:block mcr:h-3.5 mcr:w-3.5 mcr:rounded-full mcr:border mcr:border-primary mcr:bg-foreground mcr:shadow-sm mcr:transition-colors mcr:focus-visible:outline-none mcr:focus-visible:ring-2 mcr:focus-visible:ring-ring mcr:disabled:pointer-events-none mcr:disabled:opacity-50"
  />
</SliderPrimitive.Root>
