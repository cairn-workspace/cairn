import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const tokens = readFileSync(new URL('../src/styles/shadcn.css', import.meta.url), 'utf8');
const themes = {
  dark: tokens.slice(tokens.indexOf(':root {'), tokens.indexOf('\n.light {')),
  light: tokens.slice(tokens.indexOf('\n.light {')),
};

function token(block: string, name: string): string | undefined {
  return new RegExp(`(?<![\\w-])--${name}:\\s*([^;]+);`).exec(block)?.[1]?.trim();
}

// Expands var() references with the theme's own value first and the shared :root value after it.
function resolve(block: string, value: string): string {
  return value.replace(/var\(--([\w-]+)\)/g, (_, name: string) => {
    const own = token(block, name) ?? token(themes.dark, name);
    return own === undefined ? '' : resolve(block, own);
  });
}

function layers(shadow: string): { inset: boolean; x: number; y: number; blur: number; spread: number }[] {
  return shadow
    .split(/,(?![^(]*\))/)
    .map((layer) => layer.trim())
    .filter((layer) => layer !== '')
    .map((layer) => {
      const [x = 0, y = 0, blur = 0, spread = 0] = layer
        .split(/\s+/)
        .filter((part) => part !== 'inset')
        .slice(0, 4)
        .map((value) => Number.parseFloat(value));
      return { inset: layer.startsWith('inset'), x, y, blur, spread };
    });
}

for (const [theme, block] of Object.entries(themes)) {
  it(`C-composer: the composer rests on the sheet with a hairline on every side and no floating blur in ${theme}`, () => {
    const composer = token(tokens, 'shadow-composer');
    expect(composer, '--shadow-composer missing').toBeDefined();
    const edge = layers(resolve(block, composer ?? ''));
    const ring = edge.filter(
      (layer) => !layer.inset && layer.x === 0 && layer.y === 0 && layer.blur === 0 && layer.spread > 0,
    );
    expect(ring, `the composer edge in ${theme} only falls below the card`).not.toHaveLength(0);
    const blur = Math.max(...edge.map((layer) => layer.blur).filter(Number.isFinite));
    expect(blur, `the composer casts a floating (popover) shadow in ${theme}`).toBeLessThanOrEqual(4);
  });
}
