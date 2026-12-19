import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const SRC = join(import.meta.dirname, '../src');

describe('placeholder caret clearance', () => {
  test('native placeholders do not shift 2px on first keystroke', () => {
    const css = readFileSync(join(SRC, 'styles/app.css'), 'utf8');
    expect(css).not.toMatch(/::placeholder\s*\{[^}]*text-indent:\s*2px/);
  });

  test('the composer placeholder layer aligns at 0px with the caret', () => {
    const source = readFileSync(join(SRC, 'coordinator/composer-surface.tsx'), 'utf8');
    const layer = source.match(/data-testid=\{active \? 'chief-composer-placeholder'[^>]*className=\{`([^`]*)`\}/s)?.[1];
    expect(layer?.split(/\s+/)).not.toContain('indent-0.5');
  });
});
