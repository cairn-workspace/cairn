import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const designPath = join(here, '../../web/DESIGN.md');
const outPath = join(here, '../src/theme/tokens.gen.ts');

export function parseDesign(markdown) {
  const front = /^---\n([\s\S]*?)\n---/.exec(markdown);
  if (front === null) throw new Error('DESIGN.md has no frontmatter');
  const sections = {};
  let current = null;
  for (const line of front[1].split('\n')) {
    const header = /^([a-z-]+):\s*$/.exec(line);
    if (header !== null) {
      current = header[1];
      sections[current] = {};
      continue;
    }
    if (current === null || !line.startsWith('  ')) continue;
    for (const part of line.trim().split(/;\s*(?=[a-z0-9-]+:)/)) {
      const m = /^([a-z0-9-]+):\s*(.+?);?$/.exec(part.trim());
      if (m !== null) sections[current][m[1]] = m[2].replace(/^'|'$/g, '');
    }
  }
  return sections;
}

const camel = (name) => name.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());

export function renderTokens(markdown) {
  const doc = parseDesign(markdown);
  const colors = (set) =>
    Object.entries(set)
      .map(([k, v]) => `  ${camel(k)}: ${`'${v}'`},`)
      .join('\n');
  const px = (set) =>
    Object.entries(set)
      .map(([k, v]) => `  ${camel(k)}: ${Number.parseFloat(v)},`)
      .join('\n');
  return `export const lightColors = {\n${colors(doc.colors)}\n} as const;\n\nexport const darkColors = {\n${colors(doc['colors-dark'])}\n} as const;\n\nexport const radii = {\n${px(doc.rounded)}\n} as const;\n\nexport const spacing = {\n${Object.entries(
    doc.spacing,
  )
    .filter(([, v]) => /^\d+(\.\d+)?px$/.test(v))
    .map(([k, v]) => `  ${camel(k)}: ${Number.parseFloat(v)},`)
    .join('\n')}\n} as const;\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(outPath, renderTokens(readFileSync(designPath, 'utf8')));
  console.log(`wrote ${outPath}`);
}
