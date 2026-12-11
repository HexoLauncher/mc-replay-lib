<script lang="ts" module>
  import { tv, type VariantProps } from 'tailwind-variants';

  export const buttonVariants = tv({
    base: 'mcr:inline-flex mcr:items-center mcr:justify-center mcr:gap-1.5 mcr:whitespace-nowrap mcr:rounded-sm mcr:text-[12px] mcr:font-medium mcr:transition-[background-color,color,border-color,box-shadow] mcr:duration-150 mcr:cursor-pointer mcr:select-none mcr:focus-visible:outline-none mcr:focus-visible:ring-2 mcr:focus-visible:ring-ring mcr:disabled:pointer-events-none mcr:disabled:opacity-45 mcr:disabled:cursor-default',
    variants: {
      variant: {
        default: 'mcr:bg-secondary mcr:text-secondary-foreground mcr:border mcr:border-border mcr:hover:bg-secondary-hover mcr:active:bg-secondary-active',
        primary: 'mcr:bg-primary mcr:text-primary-foreground mcr:font-semibold mcr:border mcr:border-transparent mcr:hover:bg-primary-hover mcr:hover:shadow-[0_0_0_3px_var(--mcr-primary-soft)] mcr:active:bg-primary-active',
        secondary: 'mcr:bg-card mcr:text-card-foreground mcr:border mcr:border-border mcr:hover:bg-secondary-hover',
        outline: 'mcr:bg-transparent mcr:text-foreground mcr:border mcr:border-border-strong mcr:hover:bg-secondary-hover',
        ghost: 'mcr:bg-transparent mcr:text-foreground mcr:border mcr:border-transparent mcr:hover:bg-secondary/70 mcr:active:bg-secondary',
        destructive: 'mcr:bg-destructive mcr:text-destructive-foreground mcr:font-semibold mcr:border mcr:border-transparent mcr:hover:opacity-90',
      },
      size: {
        xs: 'mcr:h-6 mcr:px-2 mcr:text-[11px]',
        sm: 'mcr:h-7 mcr:px-2.5 mcr:text-[12px]',
        default: 'mcr:h-8 mcr:px-3 mcr:text-[12px]',
        icon: 'mcr:h-6 mcr:w-6 mcr:p-0',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'xs',
    },
  });

  export type ButtonVariant = VariantProps<typeof buttonVariants>['variant'];
  export type ButtonSize = VariantProps<typeof buttonVariants>['size'];
</script>

<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { cn } from '../../../utils.js';

  let {
    class: className,
    variant = 'default',
    size = 'xs',
    type = 'button',
    ref = $bindable(null),
    children,
    ...restProps
  }: HTMLButtonAttributes & {
    variant?: ButtonVariant;
    size?: ButtonSize;
    ref?: HTMLButtonElement | null;
    children?: Snippet;
  } = $props();
</script>

<button
  bind:this={ref}
  {type}
  class={cn(buttonVariants({ variant, size }), className)}
  {...restProps}
>
  {@render children?.()}
</button>
