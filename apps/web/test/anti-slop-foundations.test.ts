import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { ProjectAvatar } from '../src/board/project-avatar.js';

const SRC = new URL('../src/', import.meta.url).pathname;
const ROOT = new URL('../', import.meta.url).pathname;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const sourceFiles = walk(SRC)
  .filter((path) => /\.(tsx?|css)$/.test(path))
  .map((path) => ({ path: path.slice(SRC.length), text: readFileSync(path, 'utf8') }));

const appCss = readFileSync(join(SRC, 'styles/app.css'), 'utf8');
const design = readFileSync(join(ROOT, 'DESIGN.md'), 'utf8');
const surfacesDir = join(ROOT, 'design/surfaces');
const surfaceDocs = readdirSync(surfacesDir)
  .filter((name) => name.endsWith('.md'))
  .map((name) => [`apps/web/design/surfaces/${name}`, readFileSync(join(surfacesDir, name), 'utf8')] as const);
const ruleSources = [['DESIGN.md', design], ...surfaceDocs] as [string, string][];

function rulesSection(text: string): string {
  const after = text.split('\n## Rules\n')[1] ?? (text.startsWith('## Rules\n') ? text : '');
  return after.split('\n## ')[0] ?? '';
}

const rules = ruleSources.map(([, text]) => rulesSection(text)).join('\n');

function offenders(pattern: RegExp): string[] {
  return sourceFiles.filter(({ text }) => pattern.test(text)).map(({ path }) => path);
}

describe('V11 identity carries no colour', () => {
  test('a project avatar renders no letter and no hue', () => {
    const html = renderToStaticMarkup(createElement(ProjectAvatar, { name: 'cairn', tone: 2 }));
    expect(html).not.toContain('>C<');
    expect(html).not.toMatch(/project-(tile|ink)/);
    expect(html).toContain('<svg');
  });

  test('a chosen icon and colour still render neutral', () => {
    const html = renderToStaticMarkup(
      createElement(ProjectAvatar, { name: 'cairn', tone: 0, icon: 'rocket', color: 'rose' }),
    );
    expect(html).not.toMatch(/project-(tile|ink)/);
  });

  test('no project tile or ink token remains', () => {
    expect(offenders(/project-(tile|ink)/)).toEqual([]);
  });

  // OWN-2: an icon on a plate inside a card, row or menu reads as a shell inside a shell.
  test('a project avatar is the bare glyph, with no plate behind it', () => {
    for (const icon of [undefined, 'rocket'] as const) {
      const html = renderToStaticMarkup(createElement(ProjectAvatar, { name: 'cairn', icon }));
      expect(html).not.toMatch(/\bbg-|\bshadow-|\bring-|rounded-/);
    }
  });
});

// OWN-4: a field whose mono face is still loading, or fails to load, falls back to a monospace face at the same size.
// A metric fallback that scales a proportional face up (Arial at 131%) drew a textarea 31% larger than its dialog.
describe('font fallbacks keep the text size', () => {
  const fonts = readFileSync(join(SRC, 'styles/fonts.css'), 'utf8');
  test('no @font-face scales its face by more than 10%', () => {
    const adjusts = [...fonts.matchAll(/size-adjust:\s*([\d.]+)%/g)].map((m) => Number(m[1]));
    expect(adjusts.filter((pct) => pct < 90 || pct > 110)).toEqual([]);
  });
  test('the mono stack names no proportional fallback face', () => {
    expect(fonts).not.toMatch(/jetbrainsMono Fallback/);
  });
});

describe('V16 no texture or gradient surfaces', () => {
  test('no surface carries a gradient or a noise texture', () => {
    expect(appCss).not.toMatch(/feTurbulence|radial-gradient|conic-gradient/);
  });

  test('startup and setup use flat strokes without grain', () => {
    expect(offenders(/feTurbulence/)).toEqual([]);
    expect(offenders(/<InkSpiral\b/).sort()).toEqual(['board/first-run-setup.tsx']);
    expect(offenders(/\bHomeSpiral\b/)).toEqual([]);
    const publicJs = readdirSync(join(ROOT, 'public')).filter((name) => name.endsWith('.js'));
    expect(
      publicJs.filter((name) => /feTurbulence/.test(readFileSync(join(ROOT, 'public', name), 'utf8'))),
    ).toEqual([]);
  });

  test('filled primary and secondary buttons carry crisp solid fills with no ink specks filter', () => {
    const index = readFileSync(join(ROOT, 'index.html'), 'utf8');
    const design = readFileSync(join(ROOT, 'design.html'), 'utf8');
    expect(index).not.toContain('id="cairn-ink-specks"');
    expect(design).not.toContain('id="cairn-ink-specks"');
    const uses = [...appCss.matchAll(/([^{}]+)\{[^{}]*url\(#cairn-ink-specks\)/g)].map((m) =>
      m[1]?.trim(),
    );
    expect(uses).toEqual([]);
    expect(offenders(/cairn-ink-specks/)).toEqual([]);
    expect(offenders(/feTurbulence/)).toEqual([]);
  });

  test('the user bubble is one flat token fill', () => {
    const bubble =
      sourceFiles.find(({ path }) => path === 'components/chat/message-bubble.tsx')?.text ?? '';
    expect(bubble).toMatch(/bg-\(--bubble-fill\)/);
    expect(offenders(/bubble-gradient|--bubble-(base|wash|rim)/)).toEqual([]);
  });
});

describe('V3 no blurred surfaces', () => {
  test('only styles/app.css carries blur filters', () => {
    expect(offenders(/backdrop-blur|backdrop-filter:\s*blur|filter:\s*blur\(/).sort()).toEqual([
      'styles/app.css',
    ]);
  });

  test('the only non-backdrop blur left in styles is the first-run entrance unblur', () => {
    expect(appCss.match(/(?<!backdrop-)filter:\s*blur\([^)]*\)/g) ?? []).toEqual([
      'filter: blur(4px)',
    ]);
  });

  test('backdrop blur in styles belongs only to the Scheme A composer and desktop window glass', () => {
    const allowedSelectors = new Set([
      '[data-slot="composer-glass-rim"]',
      'html.light [data-slot="composer-glass-rim"]',
      '[data-slot="composer-glass-core"]',
      'html.light [data-slot="composer-glass-core"]',
      'html[data-shell="mac-desktop"][data-window-glass="true"] .sheet',
    ]);
    const matches = [
      ...appCss.matchAll(/([^{}]+)\{[^{}]*backdrop-filter:\s*blur\([^)]*\)[^}]*\}/g),
    ].map((m) => (m[1] ?? '').trim());
    expect(matches.length).toBeGreaterThanOrEqual(5);
    expect(matches.filter((sel) => !allowedSelectors.has(sel))).toEqual([]);
  });

  test('the pristine dialog overlays keep their upstream blur class but render none', () => {
    expect(appCss).toMatch(
      /\[data-slot="dialog-overlay"\],\s*\[data-slot="alert-dialog-overlay"\] \{[^}]*backdrop-filter: none;/,
    );
  });
});

describe('palette roles', () => {
  test('chip fill and tile tint tokens are gone', () => {
    expect(offenders(/--(chip-(idle|plan|confirm|done|failed)-(bg|fg)|tile-orange-(bg|fg))/)).toEqual([]);
  });
});

const SOURCE_PATH =
  /(?<![\w./-])((?:src|e2e|test|components|board|chief|detail|design|lib|api|styles|thread|overlay)\/[\w./-]*?\.(?:tsx?|css|mjs))(?![\w-])/g;
const CHECK_FILE = /`((?:test|e2e)\/[^`\s]+\.(?:tsx?|mjs))`/g;
const REPO_ROOT = join(ROOT, '../../');
const ruleRows = rules
  .split('\n')
  .filter((line) => /^\| [A-Z]\d+ \|/.test(line))
  .map((line) => {
    const cells = line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
    return { id: cells[0] ?? '', rule: cells[1] ?? '', check: cells[2] ?? '' };
  });

describe('the design docs stay true and checkable', () => {
  test.each([
    ['DESIGN.md', design],
    ['src/components/ui/INVENTORY.md', readFileSync(join(SRC, 'components/ui/INVENTORY.md'), 'utf8')],
    ...surfaceDocs,
  ] as [string, string][])('every source path %s names exists', (_name, text) => {
    const dead = [...text.matchAll(SOURCE_PATH)]
      .map((match) => match[1] ?? '')
      .filter((path) =>
        [path, `src/${path}`, `src/components/${path}`, `../../${path}`].every(
          (candidate) => !existsSync(join(ROOT, candidate)),
        ),
      );
    expect(dead).toEqual([]);
  });

  test('a checked rule names a test that carries its id, or is checked by hand', () => {
    const unproven = ruleRows.flatMap((row) => {
      if (row.check === 'H' || row.check.startsWith('H ')) return [];
      const files = [...row.check.matchAll(CHECK_FILE)].map((match) => match[1] ?? '');
      if (files.length === 0) {
        return /\bbiome\b|\btsc\b/.test(row.check) ? [] : [`${row.id}: names no test`];
      }
      return files
        .filter((file) => {
          const path = join(ROOT, file);
          return !existsSync(path) || !new RegExp(`\\b${row.id}\\b`).test(readFileSync(path, 'utf8'));
        })
        .map((file) => `${row.id}: ${file} does not carry the id`);
    });
    expect(unproven).toEqual([]);
  });

  test('no rule row statement passes 60 words', () => {
    const tooLong = ruleRows
      .filter((row) => row.rule.split(/\s+/).filter(Boolean).length > 60)
      .map((row) => `${row.id} (${row.rule.split(/\s+/).filter(Boolean).length} words)`);
    expect(tooLong).toEqual([]);
  });

  test.each(ruleSources)('%s rules section opens with a Scope line of live prefixes', (name, text) => {
    const section = rulesSection(text);
    if (name === 'DESIGN.md') expect(section.length).toBeGreaterThan(0);
    if (section === '') return;
    const scopeLine = section.split('\n').find((line) => line.trim() !== '');
    expect(scopeLine, `${name} ## Rules must start with a Scope: line`).toMatch(/^Scope: /);
    const prefixes = [...(scopeLine ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');
    expect(prefixes.length, `${name} Scope: names no prefix`).toBeGreaterThan(0);
    const dead = prefixes.filter((prefix) => {
      if (existsSync(join(REPO_ROOT, prefix))) return false;
      const dir = join(REPO_ROOT, prefix.slice(0, Math.max(0, prefix.lastIndexOf('/'))));
      if (!existsSync(dir) || !statSync(dir).isDirectory()) return true;
      const leaf = prefix.slice(prefix.lastIndexOf('/') + 1);
      return !readdirSync(dir).some((file) => file.startsWith(leaf));
    });
    expect(dead, `${name} Scope: prefixes match no repo path`).toEqual([]);
  });

  test('a rule id lives in exactly one file and no rule row sits outside a ## Rules section', () => {
    const seen = new Map<string, string>();
    const duplicates: string[] = [];
    for (const [name, text] of ruleSources) {
      const section = rulesSection(text);
      for (const line of section.split('\n')) {
        const id = line.match(/^\| ([A-Z]+\d+) \|/)?.[1];
        if (id === undefined) continue;
        if (seen.has(id)) duplicates.push(`${id} in ${seen.get(id)} and ${name}`);
        seen.set(id, name);
      }
      const remainder = text
        .split(/^## Rules$/m)
        .map((part, index) => (index === 0 ? part : part.split(/^## /m).slice(1).join('\n## ')))
        .join('\n');
      const stray = remainder.split('\n').filter((line) => /^\| [A-Z]+\d+ \|/.test(line));
      expect(stray, `${name} has rule rows outside its ## Rules section`).toEqual([]);
    }
    expect(duplicates).toEqual([]);
  });

  test('the entry file stays at most 150 lines', () => {
    const lines = design.split('\n').length - (design.endsWith('\n') ? 1 : 0);
    expect(lines).toBeLessThanOrEqual(150);
  });
});
