import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const SHADCN_CSS = resolve(import.meta.dirname, '../src/styles/shadcn.css');

describe('elevation, Rex edge and crisp hairline tokens', () => {
  test('enables non-zero top edge highlight in light theme and binds the L1 rest --e1 to --top', () => {
    const css = readFileSync(SHADCN_CSS, 'utf8');
    expect(css).toMatch(/\.light\s*\{[\s\S]*--top:\s*inset 0 1px 0 rgb\(255 255 255 \/ 0\.78\);/);
    expect(css).toContain('--e1: var(--top),');
  });

  test('draws Rex edges: the sheet a 5% outside hairline, a 0 4 12 shadow and a white rim top and bottom; dark a darker outline with a lighter inner rim', () => {
    const css = readFileSync(SHADCN_CSS, 'utf8');
    const dark = css.slice(css.indexOf(':root {'), css.indexOf('\n.light {'));
    const light = css.slice(css.indexOf('\n.light {'));
    const value = (block: string, name: string) =>
      new RegExp(`${name}:\\s*([^;]+);`).exec(block)?.[1]?.replace(/\s+/g, ' ').trim();
    expect(value(light, '--sheet-drop')).toBe('0 4px 12px rgb(0 0 0 / 0.1), 0 0 0 1px rgb(0 0 0 / 0.05)');
    expect(value(light, '--sheet-rim')).toBe(
      'inset 0 1px 0 #ffffff, inset 0 -1px 0 #ffffff, inset 0 6px 3px -4px #ffffff, inset 0 -6px 3px -4px #ffffff',
    );
    expect(value(dark, '--top')).toBe('inset 0 1px 0 rgb(255 255 255 / 0.05)');
    expect(value(dark, '--sheet-drop')).toBe('0 2px 10px rgb(0 0 0 / 0.28), 0 0 0 1px rgb(255 255 255 / 0.07)');
    expect(value(dark, '--sheet-rim')).toBe('inset 0 1px 0 rgb(255 255 255 / 0.05)');
    for (const block of [light, dark]) {
      expect(value(block, '--sheet-edge')).toBe('var(--sheet-drop), var(--sheet-rim)');
    }
    expect(value(light, '--select-edge')).toMatch(/^0 0 0 1px rgb\(0 0 0 \/ 0\.1\), 0 1px 3\.5px /);
    expect(value(dark, '--select-edge')).toBe(
      '0 0 0 1px rgb(255 255 255 / 0.1), inset 0 1px 0 rgb(255 255 255 / 0.07)',
    );
    expect(value(light, '--popover-edge')).toMatch(/^0 0 0 0\.5px rgb\(0 0 0 \/ 0\.34\)/);
    expect(value(dark, '--popover-edge')).toMatch(/^0 0 0 1px rgb\(255 255 255 \/ 0\.1\)/);
  });

  test('every menu, popover, select, toast and dialog draws the Rex popover edge by its one name; the composer rests at L1', () => {
    const css = readFileSync(SHADCN_CSS, 'utf8');
    expect(css).not.toMatch(/--(?:shadow-popover|dialog-shadow|shadow-composer):/);
    expect(css).toContain('--composer-fill: var(--popover);');
  });

  test('keeps --hairline at 1px without retina half-pixel downscaling', () => {
    const css = readFileSync(SHADCN_CSS, 'utf8');
    expect(css).toContain('--hairline: 1px;');
    expect(css).not.toContain('min-resolution: 2dppx');
    expect(css).not.toContain('min-resolution: 3dppx');
  });
});
