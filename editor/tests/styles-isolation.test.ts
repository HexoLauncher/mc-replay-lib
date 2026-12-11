import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('packaged styles.css CSS isolation', () => {
  it('contains no :root, :host, html, body, or bare * selectors and scopes theme tokens to .mcr-editor', () => {
    const cssPath = resolve('dist-lib', 'styles.css');
    expect(existsSync(cssPath)).toBe(true);
    const css = readFileSync(cssPath, 'utf8');
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');

    expect(stripped).not.toMatch(/(^|[\s,}])(:root|:host)\b/);
    expect(stripped).not.toMatch(/(^|[\s,}])html\b/);
    expect(stripped).not.toMatch(/(^|[\s,}])body\b/);
    expect(stripped).not.toMatch(/(^|\n)\s*\*\s*[,{]/);

    // No circular custom property self-assignments
    expect(stripped).not.toMatch(/(--mcr-[\w-]+)\s*:\s*var\(\1\)/);

    // Scoped HexoLauncher defaults and mcr: prefixed utilities are present
    expect(css).toContain('--mcr-background: #251d20');
    expect(css).toContain('--mcr-primary: #e5343f');
    expect(css).toContain('.mcr\\:');
  });
});
