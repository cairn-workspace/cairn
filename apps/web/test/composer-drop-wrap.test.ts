import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const tokens = readFileSync(new URL('../src/styles/shadcn.css', import.meta.url), 'utf8');
const themes = {
  dark: tokens.slice(tokens.indexOf(':root {'), tokens.indexOf('\n.light {')),
  light: tokens.slice(tokens.indexOf('\n.light {')),
};

function layers(shadow: string): { x: number; y: number; blur: number; spread: number }[] {
  return shadow.split(/,(?![^(]*\))/).map((layer) => {
    const [x = 0, y = 0, blur = 0, spread = 0] = layer
      .trim()
      .split(/\s+/)
      .filter((part) => !part.startsWith('inset'))
      .slice(0, 4)
      .map((value) => Number.parseFloat(value));
    return { x, y, blur, spread };
  });
}

it('C-composer: the composer takes the popover edge', () => {
  expect(/--shadow-composer:\s*([^;]+);/.exec(tokens)?.[1]?.trim()).toBe('var(--popover-edge)');
});

for (const [theme, block] of Object.entries(themes)) {
  it(`C-composer: the composer edge wraps all four sides in ${theme}`, () => {
    const edge = /--popover-edge:\s*([^;]+);/.exec(block)?.[1];
    expect(edge, `--popover-edge missing in ${theme}`).toBeDefined();
    const ring = layers(edge ?? '').filter(
      (layer) => layer.x === 0 && layer.y === 0 && layer.blur === 0 && layer.spread > 0,
    );
    expect(ring, `--popover-edge in ${theme} only falls below the card`).not.toHaveLength(0);
  });
}
