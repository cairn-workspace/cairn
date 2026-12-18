import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, '../../../package.json'));
const iconsDir = join(dirname(require.resolve('lucide-static/package.json')), 'icons');
const projectSource = readFileSync(
  join(here, '../../../packages/shared/src/records/project.ts'),
  'utf8',
);
const projectIcons = [
  ...(/PROJECT_ICONS = \[([\s\S]*?)\]/.exec(projectSource)?.[1] ?? '').matchAll(/'([a-z0-9-]+)'/g),
].map((m) => m[1]);

const UI_ICONS = [
  'panel-left',
  'search',
  'plus',
  'settings',
  'archive',
  'rotate-ccw',
  'chevron-right',
  'chevron-down',
  'arrow-up',
  'arrow-down',
  'square',
  'paperclip',
  'x',
  'circle-alert',
  'check',
  'copy',
  'folder',
  'ellipsis',
];

const STROKE = '1.75';

function body(name) {
  const svg = readFileSync(join(iconsDir, `${name}.svg`), 'utf8');
  const inner = /<svg[^>]*>([\s\S]*?)<\/svg>/.exec(svg)?.[1];
  if (inner === undefined) throw new Error(`no svg body for ${name}`);
  return inner.replace(/\s+/g, ' ').trim();
}

const toUri = (inner, viewBox = '0 0 24 24', stroke = STROKE) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="${viewBox}" fill="none" stroke="#000" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`,
  )}`;

const SPIRAL = [
  'M13 52C16 23 38 9 48 23C58 37 28 53 33 71C38 89 66 93 84 60',
  'M16 77C26 62 52 25 74 23C96 21 82 50 57 61',
]
  .map((d) => `<path d="${d}"/>`)
  .join('');

const entries = [...new Set([...UI_ICONS, ...projectIcons])].map(
  (name) => `  '${name}': '${toUri(body(name))}',`,
);
entries.push(`  spiral: '${toUri(SPIRAL, '0 0 100 100', '8.2')}',`);

const PLATE =
  '<rect x="1" y="1" width="14" height="14" rx="4" fill="#000" fill-opacity="0.15" stroke="#000" stroke-opacity="0.34" stroke-width="1"/>';
const DASHED =
  '<rect x="1.25" y="1.25" width="13.5" height="13.5" rx="4" fill="#000" fill-opacity="0.06" stroke="#000" stroke-opacity="0.58" stroke-width="1.2" stroke-dasharray="2.5 2"/>';
const line = (d, width = '1.55') =>
  `<path d="${d}" fill="none" stroke="#000" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
const GLYPHS = {
  'glyph-todo': `${DASHED}<circle cx="8" cy="8" r="1.35" fill="#000" fill-opacity="0.82"/>`,
  'glyph-working': `${PLATE}<circle cx="8" cy="8" r="3.6" fill="none" stroke="#000" stroke-width="1.45" stroke-opacity="0.24"/>`,
  'glyph-working-arc': line('M8 4.4A3.6 3.6 0 0 1 11.6 8'),
  'glyph-attention': `${PLATE}${line('M6.35 6a1.75 1.75 0 0 1 3.35.65c0 1-1.7 1.25-1.7 2.3', '1.5')}<circle cx="8" cy="11.2" r="0.85" fill="#000"/>`,
  'glyph-done': `${PLATE}${line('M5.1 8.2 7.1 10.2 10.9 6')}`,
  'glyph-failed': `${PLATE}${line('M5.6 5.6 10.4 10.4M10.4 5.6 5.6 10.4')}`,
  'glyph-closed': PLATE,
};
const glyphUri = (inner) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">${inner}</svg>`,
  )}`;
for (const [name, inner] of Object.entries(GLYPHS))
  entries.push(`  '${name}': '${glyphUri(inner)}',`);

writeFileSync(
  join(here, '../src/theme/icons.gen.ts'),
  `export const ICONS: Record<string, string> = {\n${entries.join('\n')}\n};\n`,
);
console.log(`wrote ${entries.length} icons`);
