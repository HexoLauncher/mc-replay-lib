<script lang="ts" module>
  import { tv, type VariantProps } from 'tailwind-variants';

  export const badgeVariants = tv({
    base: 'mcr:inline-flex mcr:items-center mcr:gap-1 mcr:rounded-sm mcr:border mcr:px-2 mcr:py-0.5 mcr:text-[11px] mcr:font-medium mcr:leading-tight mcr:whitespace-nowrap mcr:select-none',
    variants: {
      variant: {
        default: 'mcr:border-transparent mcr:bg-primary mcr:text-primary-foreground',
        secondary: 'mcr:border-border mcr:bg-secondary mcr:text-secondary-foreground',
        outline: 'mcr:border-border-strong mcr:bg-transparent mcr:text-muted-foreground',
        online: 'mcr:border-[#366b47] mcr:bg-[#233d2c] mcr:text-[#a6e6b8]',
        busy: 'mcr:border-[#785c2d] mcr:bg-[#46361c] mcr:text-[#ffd98f]',
        danger: 'mcr:border-destructive/60 mcr:bg-destructive/15 mcr:text-destructive',
        offline: 'mcr:border-border mcr:bg-secondary mcr:text-muted-foreground',
        flashback: 'mcr:border-[#366b47] mcr:bg-[#223d2b] mcr:text-[#a6e6b8] mcr:font-semibold mcr:tracking-wide',
        replay: 'mcr:border-primary/40 mcr:bg-primary-soft mcr:text-primary-foreground mcr:font-semibold mcr:tracking-wide',
      },
    },
    defaultVariants: {
      variant: 'secondary',
    },
  });

  export type BadgeVariant = VariantProps<typeof badgeVariants>['variant'];
</script>

<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import { cn } from '../../../utils.js';

  let {
    class: className,
    variant = 'secondary',
    children,
    ...restProps
  }: HTMLAttributes<HTMLSpanElement> & {
    variant?: BadgeVariant;
    children?: Snippet;
  } = $props();
</script>

<span class={cn(badgeVariants({ variant }), className)} {...restProps}>
  {@render children?.()}
</span>
