#!/usr/bin/env node
// GitHub renders SVGs as independent documents. Resolve their site tokens at build time.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BRAND_GLYPH } from '../../packages/shared/src/ui-tokens/brand-mark.ts';
import { INK } from '../../site/src/lib/ink.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const template = readFileSync(resolve(ROOT, 'site/src/components/home-template.html'), 'utf8');
const signature = template.match(
  /<svg class="letters signature"[^>]*>\s*(<g[^>]*>.*?<\/g>)\s*<path [^>]* d="([^"]+)"/,
);
if (!signature) throw new Error('Missing the homepage signature and underline');

function wordmark({ pen, foreground }) {
  const { d, band } = BRAND_GLYPH.large;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 340 100" width="340" height="100" role="img" aria-label="Cairn">
  <g fill="none" stroke-linecap="round" stroke-linejoin="round">
    <path d="${d}" stroke="${pen}" stroke-width="${band}"/>
    <g transform="translate(107 14)" stroke="${foreground}" stroke-width="4.8">
      ${signature[1]}
      <path d="${signature[2]}" stroke="${pen}" stroke-width="2.6"/>
    </g>
  </g>
</svg>
`;
}

function diagram(theme, svg) {
  const colors = {
    bg: theme.card,
    fg: theme.foreground,
    muted: theme['muted-foreground'],
    line: theme.pen,
    surface: theme.background,
    'surface-alt': theme.secondary,
    border: theme.border,
    accent: theme.pen,
  };
  for (const [name, value] of Object.entries(colors)) {
    const field = new RegExp(`--pele-${name}: [^;]+;`, 'g');
    if (svg.match(field)?.length !== 1) throw new Error(`Expected one --pele-${name} slot`);
    svg = svg.replace(field, `--pele-${name}: ${value};`);
  }
  return svg;
}

export const ART = Object.entries(INK).flatMap(([mode, theme]) => [
  { file: `docs/assets/readme/cairn-wordmark-${mode}.svg`, theme, paint: wordmark },
  ...['en', 'zh'].map((lang) => ({
    file: `docs/assets/architecture-${lang}-${mode}.svg`,
    theme,
    paint: diagram,
  })),
]);

export const stale = () =>
  ART.filter(({ file, paint, theme }) => {
    const svg = readFileSync(resolve(ROOT, file), 'utf8');
    return paint(theme, svg) !== svg;
  }).map(({ file }) => file);

if (import.meta.main) {
  if (process.argv.includes('--check')) {
    const files = stale();
    if (files.length) {
      console.error(`Run node scripts/site/paint-readme-art.mjs to repaint:\n${files.join('\n')}`);
      process.exit(1);
    }
  } else {
    for (const { file, theme, paint } of ART) {
      const dest = resolve(ROOT, file);
      writeFileSync(dest, paint(theme, readFileSync(dest, 'utf8')));
    }
  }
}
