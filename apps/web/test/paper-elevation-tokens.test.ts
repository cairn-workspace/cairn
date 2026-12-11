import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

const SHADCN_CSS = resolve(import.meta.dirname, '../src/styles/shadcn.css');

describe('elevation, Rex edge and crisp hairline tokens', () => {
  test('enables non-zero top edge highlight in light theme and binds e1/e2/e3 to --top', () => {
    const css = readFileSync(SHADCN_CSS, 'utf8');
    expect(css).toMatch(/\.light\s*\{[\s\S]*--top:\s*inset 0 1px 0 rgb\(255 255 255 \/ 0\.78\);/);
    expect(css).toContain('--e1: var(--top),');
    expect(css).toContain('--e2: var(--top),');
    expect(css).toContain('--e3: var(--top),');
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
    expect(value(dark, '--sheet-drop')).toBe('0 4px 4px rgb(0 0 0 / 0.3), 0 0 0 1px #1a1d20');
    expect(value(dark, '--sheet-rim')).toBe(
      'inset 0 1px 0 #353b44, inset 0 -1px 0 #353b44, inset 1px 0 0 #1d2127, inset -1px 0 0 #1d2127, inset 0 7px 6px -6px rgb(53 59 68 / 0.8), inset 0 -7px 6px -6px rgb(53 59 68 / 0.8)',
    );
    for (const block of [light, dark]) {
      expect(value(block, '--sheet-edge')).toBe('var(--sheet-drop), var(--sheet-rim)');
    }
    expect(value(light, '--select-edge')).toMatch(/^0 0 0 1px rgb\(0 0 0 \/ 0\.1\), 0 1px 3\.5px /);
    expect(value(dark, '--select-edge')).toBe('inset 0 1px 0 #74797d, inset 0 -1px 0 #74797d');
    expect(value(light, '--popover-edge')).toMatch(/^0 0 0 0\.5px rgb\(0 0 0 \/ 0\.34\)/);
    expect(value(dark, '--popover-edge')).toMatch(/^0 0 0 0\.5px #050607/);
  });

  test('every menu, popover, select, toast and dialog draws the Rex popover edge through the two aliases', () => {
    const css = readFileSync(SHADCN_CSS, 'utf8');
    expect(css).toContain('--shadow-popover: var(--popover-edge);');
    expect(css).toContain('--dialog-shadow: var(--popover-edge);');
    // The composer and its stand-ins keep the popover fill but rest on the sheet at e1, below the floating edge.
    expect(css).toContain('--composer-fill: var(--popover);');
    expect(css).toContain('--shadow-composer: var(--e1);');
  });

  test('keeps --hairline at 1px without retina half-pixel downscaling', () => {
    const css = readFileSync(SHADCN_CSS, 'utf8');
    expect(css).toContain('--hairline: 1px;');
    expect(css).not.toContain('min-resolution: 2dppx');
    expect(css).not.toContain('min-resolution: 3dppx');
  });
});
