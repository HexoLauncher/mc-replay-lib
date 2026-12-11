import { describe, expect, it } from 'vitest';
import { cn } from '../src/lib/utils.js';

describe('cn with mcr prefix', () => {
  it('merges conflicting mcr-prefixed utility classes', () => {
    expect(cn('mcr:px-2 mcr:bg-card', 'mcr:px-4')).toBe('mcr:bg-card mcr:px-4');
    expect(cn('mcr:bg-secondary mcr:text-foreground', false && 'mcr:hidden', 'mcr:bg-primary')).toBe(
      'mcr:text-foreground mcr:bg-primary',
    );
  });

  it('preserves non-prefixed custom hook classes alongside mcr utilities', () => {
    expect(cn('topbar mcr:flex mcr:h-7', 'mcr:h-8')).toBe('topbar mcr:flex mcr:h-8');
  });
});
