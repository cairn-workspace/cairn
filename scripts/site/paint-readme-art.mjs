#!/usr/bin/env node
// Images on GitHub cannot read CSS variables, so the pink in the README art is written in from
// apps/nsh/tokens.json. `--check` reports files that no longer match it.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { INK } from '../../site/src/lib/ink.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

const WORDMARK = /(<path [^>]*\bstroke=")[^"]+(")/g;
const DIAGRAM = /(--pele-(?:line|accent): )[^;]+(;)/g;

export const ART = ['light', 'dark'].flatMap((theme) => [
  { file: `docs/assets/readme/cairn-wordmark-${theme}.svg`, theme, slot: WORDMARK, slots: 2 },
  { file: `docs/assets/architecture-en-${theme}.svg`, theme, slot: DIAGRAM, slots: 2 },
  { file: `docs/assets/architecture-zh-${theme}.svg`, theme, slot: DIAGRAM, slots: 2 },
]);

function paint(svg, { file, theme, slot, slots }) {
  const found = [...svg.matchAll(slot)].length;
  if (found !== slots) throw new Error(`${file}: expected ${slots} pink slots, found ${found}`);
  return svg.replace(slot, `$1${INK[theme].pen}$2`);
}

export const stale = () =>
  ART.filter((art) => {
    const svg = readFileSync(resolve(ROOT, art.file), 'utf8');
    return paint(svg, art) !== svg;
  }).map(({ file }) => file);

if (import.meta.main) {
  if (process.argv.includes('--check')) {
    const files = stale();
    if (files.length) {
      console.error(`Run node scripts/site/paint-readme-art.mjs to repaint:\n${files.join('\n')}`);
      process.exit(1);
    }
  } else {
    for (const art of ART) {
      const file = resolve(ROOT, art.file);
      writeFileSync(file, paint(readFileSync(file, 'utf8'), art));
    }
  }
}
