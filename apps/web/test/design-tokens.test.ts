import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { loadBlocks } from '../../../scripts/design-rules-for.mjs';
import { parseFrontmatter } from '../src/design/design-doc.js';

const WEB_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = resolve(WEB_ROOT, '..', '..');
const TAILWIND_KEYFRAMES = new Set(['spin', 'ping', 'pulse', 'bounce']);

const DISTINCT_ROLES_SHARING_A_VALUE = [
  [
    '--accent-foreground',
    '--card-foreground',
    '--foreground',
    '--popover-foreground',
    '--secondary-foreground',
  ],
  ['--accent', '--muted', '--secondary'],
  ['--muted-foreground', '--text-secondary'],
  ['--running-track', '--surface-tertiary'],
  ['--page-preview', '--qr-light', '--text-on-veil'],
].map((group) => group.join(' '));

const RETIRED_NAMES: [string, RegExp][] = [
  ['content-tertiary', /content-tertiary(?![\w-])/g],
  ['content-dim', /content-dim(?![\w-])/g],
  ['--text-tertiary', /--text-tertiary(?![\w-])/g],
  ['--text-dim', /--text-dim(?![\w-])/g],
  ['text-meta', /(?<![\w-])(?:--)?text-meta(?![\w-])/g],
  ['--type-meta', /--type-meta(?![\w-])/g],
  ['text-page', /(?<![\w-])(?:--)?text-page(?![\w-])/g],
  ['text-heading', /(?<![\w-])(?:--)?text-heading(?![\w-])/g],
  ['text-brand', /(?<![\w-])(?:--)?text-brand(?![\w-])/g],
  ['text-card-title', /(?<![\w-])(?:--)?text-card-title(?![\w-])/g],
  ['border-input', /(?<![\w-])(?:border|bg|ring|divide|outline)-input(?![\w-])/g],
  ['--input', /--input(?![\w-])/g],
  ['variant="outline"', /variant="outline"/g],
  ['variant="default"', /variant="default"/g],
  ['DIALOG_TEXT_BUTTON', /\bDIALOG_(?:TEXT|PRIMARY)_BUTTON\b/g],
];

/** Badge keeps its own `outline` look; only a Button-family tag may not. */
function openingTag(source: string, index: number): string {
  const tags = [...source.slice(0, index).matchAll(/<([A-Za-z][\w.]*)/g)];
  return tags.at(-1)?.[1] ?? '';
}

function findRetiredNames(relPath: string, source: string): string[] {
  return RETIRED_NAMES.flatMap(([name, re]) =>
    [...source.matchAll(re)]
      .filter((m) => !(name === 'variant="outline"' && openingTag(source, m.index ?? 0) === 'Badge'))
      .map((m) => `${relPath}:${source.slice(0, m.index).split('\n').length}: ${name}`),
  );
}

const COLOR_UTILITY =
  '(?:text|bg|border|border-[trblxyse]|ring|ring-offset|fill|stroke|from|to|via|outline|divide|decoration|shadow|accent|caret|placeholder)';
const PALETTE_COLOR =
  '(?:red|green|blue|yellow|orange|amber|lime|emerald|teal|cyan|sky|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone|white|black)';
const PALETTE_UTILITY_RE = new RegExp(
  `(?<![\\w-])(?:[\\w-]+:)*${COLOR_UTILITY}-${PALETTE_COLOR}(?:-\\d{2,3})?(?:\\/\\d+)?(?![\\w-])`,
  'g',
);
const ARBITRARY_COLOR_RE = new RegExp(
  `(?<![\\w-])(?:[\\w-]+:)*${COLOR_UTILITY}-\\[(?:#|rgba?\\(|hsla?\\(|oklch\\(|oklab\\(|color:|${PALETTE_COLOR}\\])`,
  'gi',
);
const COLOR_PROP_RE =
  /(?<![\w-])["']?(?:fill|stroke|stopColor|color|caretColor|accentColor|background\w*|border\w*|outline\w*|boxShadow|textShadow)["']?\s*[=:]\s*\{?\s*(["'`])((?:(?!\1)[^\\])*)\1/g;
const RAW_COLOR_VALUE_RE = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab)\(/i;
const COLOR_SCAN_EXEMPT = [
  /^src\/(?:components\/ui|design|fixtures|icons|i18n|styles)\//,
  /^src\/components\/brand-marks\.tsx$/,
  /\.test\.tsx?$/,
];

function findHardcodedColors(relPath: string, source: string): string[] {
  if (relPath.endsWith('.css')) {
    if (relPath === 'src/styles/shadcn.css') return [];
    const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '');
    return [...stripped.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => `${relPath}: ${m[0]}`);
  }
  const hits: string[] = [];
  for (const re of [PALETTE_UTILITY_RE, ARBITRARY_COLOR_RE]) {
    for (const m of source.matchAll(re)) hits.push(`${relPath}: ${m[0]}`);
  }
  for (const m of source.matchAll(COLOR_PROP_RE)) {
    const val = (m[2] ?? '').replace(/var\(\s*--[\w${}.-]+\s*,?/g, '');
    if (RAW_COLOR_VALUE_RE.test(val)) hits.push(`${relPath}: ${m[0]}`);
  }
  return hits;
}

function walkFiles(path: string, pattern: RegExp): string[] {
  if (!statSync(path).isDirectory()) return pattern.test(path) ? [path] : [];
  return readdirSync(path).flatMap((name) => walkFiles(join(path, name), pattern));
}

function hexTokens(block: string): Map<string, string> {
  return new Map(
    [...block.matchAll(/^\s*(--[a-z0-9-]+):\s*(#[0-9a-f]{6})\s*;/gm)].map((m) => [
      m[1] ?? '',
      m[2] ?? '',
    ]),
  );
}

function cssVar(block: string, name: string): string | undefined {
  const match = new RegExp(`--${name}:\\s*([^;]+);`).exec(block);
  return match?.[1]?.trim();
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

describe('CSS tokens, keyframes, and light surfaces', () => {
  test('a hex pair repeated across both themes is a listed role split, otherwise an alias', () => {
    const css = readFileSync(new URL('../src/styles/shadcn.css', import.meta.url), 'utf8');
    const dark = hexTokens(css.slice(css.indexOf(':root {'), css.indexOf('\n.light {')));
    const light = hexTokens(css.slice(css.indexOf('\n.light {')));
    const groups = new Map<string, string[]>();
    for (const [name, lightHex] of light) {
      const darkHex = dark.get(name);
      if (darkHex == null) continue;
      const key = `${lightHex} ${darkHex}`;
      groups.set(key, [...(groups.get(key) ?? []), name]);
    }
    const repeated = [...groups.values()]
      .filter((names) => names.length > 1)
      .map((names) => names.sort().join(' '))
      .sort();
    expect(repeated).toEqual([...DISTINCT_ROLES_SHARING_A_VALUE].sort());
  });

  test('keeps the Rex light layers: window, a whiter sheet on it, cards and composers above the sheet', () => {
    const shadcn = readFileSync(join(WEB_ROOT, 'src/styles/shadcn.css'), 'utf8');
    const lightBlock = /\.light\s*\{([\s\S]*?)\n\}/.exec(shadcn)?.[1] ?? '';
    const designDoc = parseFrontmatter(readFileSync(join(WEB_ROOT, 'DESIGN.md'), 'utf8'));

    const canvas = cssVar(lightBlock, 'canvas');
    const bg = cssVar(lightBlock, 'background');
    const card = cssVar(lightBlock, 'card');
    const composerFill = cssVar(lightBlock, 'composer-fill') ?? cssVar(shadcn, 'composer-fill');
    const border = cssVar(lightBlock, 'border');
    const borderSubtle = cssVar(lightBlock, 'border-subtle');
    const borderStrong = cssVar(lightBlock, 'border-strong');

    expect(canvas).toBe('#f4f4f4');
    expect(bg).toBe('#fbfbfb');
    expect(card).toBe('#ffffff');
    expect(relativeLuminance(bg!)).toBeGreaterThan(relativeLuminance(canvas!));
    expect(relativeLuminance(card!)).toBeGreaterThan(relativeLuminance(bg!));
    expect(composerFill).toBe('var(--popover)');
    expect(border).toBe('rgb(0 0 0 / 0.12)');
    expect(borderSubtle).toBe('rgb(0 0 0 / 0.07)');
    expect(borderStrong).toBe('#8a8b8f');
    expect(designDoc.colors?.canvas).toBe(canvas);
    expect(designDoc.colors?.sheet).toBe(bg);
    expect(designDoc.colors?.card).toBe(card);
    expect(designDoc.colors?.line).toBe(border);
    expect(designDoc.colors?.divider).toBe(borderSubtle);
    expect(designDoc.colors?.field).toBe(borderStrong);
    expect(designDoc.colors?.rule).toBeUndefined();
    expect(cssVar(lightBlock, 'group')).toBe('rgb(0 0 0 / 0.03)');
    expect(designDoc.colors?.group).toBe(cssVar(lightBlock, 'group'));
  });

  test('uses lifted carrying surfaces on form controls and markdown code blocks', () => {
    const appCss = readFileSync(join(WEB_ROOT, 'src/styles/app.css'), 'utf8');
    const formLayout = readFileSync(join(WEB_ROOT, 'src/components/form-layout.tsx'), 'utf8');
    const markdown = readFileSync(join(WEB_ROOT, 'src/detail/chat-markdown.tsx'), 'utf8');

    expect(appCss).toMatch(
      /html\.light[\s\S]*\[data-slot="input"\][\s\S]*\[data-slot="textarea"\][\s\S]*\[data-slot="select-trigger"\][\s\S]*background-color:\s*var\(--popover\)/,
    );
    expect(formLayout).toContain('bg-popover');
    expect(markdown).toContain('data-testid="md-table"');
    expect(markdown).toContain('data-testid="md-code-block"');
    // Tables and code blocks are in-text blocks at the card corner (V33).
    expect(markdown).toMatch(/overscroll-x-contain rounded-\(--radius-card\) border border-border bg-card dark:bg-background/);
    expect(markdown).toMatch(/min-w-48 max-w-full rounded-\(--radius-card\) border border-border bg-card dark:bg-background/);
  });

  test('source uses semantic CSS tokens rather than palette utilities or raw colour literals', () => {
    expect(
      findHardcodedColors('src/sample.tsx', 'className="text-red-500 bg-[#fff] border-[white]"'),
    ).toHaveLength(3);
    expect(
      findHardcodedColors('src/sample.tsx', 'style={{ color: "#333" }} <path fill="rgb(0,0,0)" />'),
    ).toHaveLength(2);
    expect(findHardcodedColors('src/styles/app.css', '.x { color: #123456; }')).toHaveLength(1);
    expect(
      findHardcodedColors(
        'src/sample.tsx',
        'className="bg-card text-(--text-secondary) hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]" style={{ color: "var(--ink)" }}',
      ),
    ).toEqual([]);

    const hits = walkFiles(join(WEB_ROOT, 'src'), /\.(?:css|tsx?)$/).flatMap((file) => {
      const rel = relative(WEB_ROOT, file).replaceAll('\\', '/');
      if (!rel.endsWith('.css') && COLOR_SCAN_EXEMPT.some((re) => re.test(rel))) return [];
      return findHardcodedColors(rel, readFileSync(file, 'utf8'));
    });
    expect(hits).toEqual([]);
  });

  test('V38 retired ink, type, border and button names never come back in src', () => {
    expect(
      findRetiredNames(
        'src/sample.tsx',
        '<span className="text-meta text-content-tertiary border-input" /><Button variant="outline" />',
      ),
    ).toEqual([
      'src/sample.tsx:1: content-tertiary',
      'src/sample.tsx:1: text-meta',
      'src/sample.tsx:1: border-input',
      'src/sample.tsx:1: variant="outline"',
    ]);
    expect(findRetiredNames('src/sample.tsx', '<Badge\n  variant="outline"\n/>')).toEqual([]);

    const hits = walkFiles(join(WEB_ROOT, 'src'), /\.(?:css|tsx?)$/).flatMap((file) =>
      findRetiredNames(relative(WEB_ROOT, file).replaceAll('\\', '/'), readFileSync(file, 'utf8')),
    );
    expect(hits).toEqual([]);
  });

  test('every animation the source names has a keyframe', () => {
    const files = walkFiles(join(WEB_ROOT, 'src'), /\.(css|tsx?)$/);
    const sources = files.map((path) => ({ path, text: readFileSync(path, 'utf8') }));
    const defined = new Set(
      sources.flatMap(({ text }) => [...text.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1])),
    );
    const used = sources.flatMap(({ path, text }) => [
      ...[...text.matchAll(/animate-\[([a-z0-9-]+)_/g)].map((m) => ({ path, name: m[1] })),
      ...[...text.matchAll(/(?:^|[;{\s])animation(?:-name)?:\s*([\w-]+)/gm)].map((m) => ({
        path,
        name: m[1],
      })),
    ]);
    const missing = used
      .filter(({ name }) => name !== undefined && name !== 'none' && !name.startsWith('var'))
      .filter(({ name }) => !defined.has(name) && !TAILWIND_KEYFRAMES.has(name ?? ''))
      .map(({ path, name }) => `${path.slice(WEB_ROOT.length + 1)}: ${name}`);
    expect([...new Set(missing)]).toEqual([]);
  });

  test('keeps D2-N1 pure neutral dark charcoal layers without cool blue cast (B - R <= 0)', () => {
    const shadcn = readFileSync(join(WEB_ROOT, 'src/styles/shadcn.css'), 'utf8');
    const darkBlock = shadcn.slice(shadcn.indexOf(':root {'), shadcn.indexOf('\n.light {'));
    const designDoc = parseFrontmatter(readFileSync(join(WEB_ROOT, 'DESIGN.md'), 'utf8')) as {
      'colors-dark'?: Record<string, string>;
    };

    const canvas = cssVar(darkBlock, 'canvas')!;
    const bg = cssVar(darkBlock, 'background')!;
    const card = cssVar(darkBlock, 'card')!;
    const popover = cssVar(darkBlock, 'popover')!;
    const selectFill = cssVar(darkBlock, 'select-fill')!;

    expect(canvas).toBe('#121212');
    expect(bg).toBe('#191919');
    expect(card).toBe('#242424');
    expect(popover).toBe('#2e2e2e');
    expect(selectFill).toBe('#383838');
    expect(relativeLuminance(bg)).toBeGreaterThan(relativeLuminance(canvas));
    expect(relativeLuminance(card)).toBeGreaterThan(relativeLuminance(bg));
    expect(relativeLuminance(popover)).toBeGreaterThan(relativeLuminance(card));
    expect(relativeLuminance(selectFill)).toBeGreaterThan(relativeLuminance(popover));

    const darkColors = designDoc['colors-dark'];
    expect(darkColors?.canvas).toBe(canvas);
    expect(darkColors?.sheet).toBe(bg);
    expect(darkColors?.card).toBe(card);
    expect(darkColors?.popover).toBe(popover);

    const neutralHexKeys = [
      'canvas',
      'background',
      'foreground',
      'card',
      'card-foreground',
      'popover',
      'popover-foreground',
      'select-fill',
      'secondary',
      'secondary-foreground',
      'muted',
      'muted-foreground',
      'accent',
      'accent-foreground',
      'border-strong',
      'tree-line',
      'surface-tertiary',
      'text-secondary',
      'text-faint',
      'chart-2',
      'tint-quiet',
      'task-chip-fill',
      'bubble-fill',
      'bubble-highlight',
      'reply-bubble-fill',
      'reply-bubble-highlight',
      'running-track',
      'field-hover',
      'pebble-resolved',
    ];
    for (const key of neutralHexKeys) {
      const hex = cssVar(darkBlock, key);
      expect(hex, `--${key}`).toMatch(/^#[0-9a-f]{6}$/);
      const r = Number.parseInt(hex!.slice(1, 3), 16);
      const b = Number.parseInt(hex!.slice(5, 7), 16);
      expect(b - r, `--${key} ${hex}`).toBeLessThanOrEqual(0);
    }
  });
});
