import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { CHAT_BODY_CLS } from '../src/components/chat/chat-body.js';
import { CODE_PILL_CLS } from '../src/components/code-pill.js';
import { BadgeCount } from '../src/components/growth.js';
import { parseFrontmatter } from '../src/design/design-doc.js';
import { citationLabel, truncateMiddle } from '../src/lib/truncate-middle.js';

const WEB = join(import.meta.dirname, '..');
const SRC = join(WEB, 'src');
const APP_CSS = readFileSync(join(SRC, 'styles', 'app.css'), 'utf8');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const VENDORED_UPSTREAM = new Set(
  readdirSync(join(SRC, 'components', 'ui'))
    .filter((file) => file.endsWith('.tsx'))
    .map((file) => `src/components/ui/${file}`),
);

const sources = walk(SRC)
  .filter((path) => /\.(tsx?|css)$/.test(path))
  .filter((path) => !VENDORED_UPSTREAM.has(relative(WEB, path)))
  .map((path) => ({ path: relative(WEB, path), text: readFileSync(path, 'utf8') }));

function hits(pattern: RegExp): string[] {
  return sources.flatMap(({ path, text }) =>
    [...text.matchAll(pattern)].map((match) => `${path}: ${match[0]}`),
  );
}

function baseRule(selector: string): string {
  const base = APP_CSS.slice(APP_CSS.indexOf('@layer base'));
  const at = base.search(new RegExp(`(^|\\n)\\s*${selector}\\s*\\{`));
  expect(at, `no ${selector} rule in @layer base`).toBeGreaterThanOrEqual(0);
  return base.slice(at, base.indexOf('}', at));
}

describe('V23 bold weight', () => {
  test('strong and b render at 600, not the browser bolder 700', () => {
    const rule = baseRule('strong');
    expect(rule).toMatch(/font-weight:\s*600/);
  });
});

describe('V27 tabular figures', () => {
  test('the body sets tabular figures so every count, time and figure inherits them', () => {
    expect(baseRule('body')).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });
});

describe('V34 count badge', () => {
  test('a count above 99 reads 99+', () => {
    expect(renderToStaticMarkup(createElement(BadgeCount, { value: 100 }))).toBe('99+');
    expect(renderToStaticMarkup(createElement(BadgeCount, { value: 99 }))).toContain('99');
    expect(renderToStaticMarkup(createElement(BadgeCount, { value: 99 }))).not.toContain('+');
  });
});

describe('T9 inline code', () => {
  test('the one inline code skin is JetBrains Mono at text-code with the 6px compact radius', () => {
    expect(CODE_PILL_CLS).toContain('font-mono');
    expect(CODE_PILL_CLS).toContain('text-code');
    expect(CODE_PILL_CLS).toContain('rounded-(--cds-radius-md)');
  });

  test('no inline code uses the system mono or a scaled code size', () => {
    expect(hits(/font-prose-mono|text-code-inline|--font-system-mono/g)).toEqual([]);
  });

  test('no <code> element builds its own pill skin', () => {
    expect(hits(/<code[^>]*className="[^"]*rounded[^"]*"/g)).toEqual([]);
  });
});

describe('C54 chat line height', () => {
  test('the chat body is 14px on a 22px line, as the frontmatter says', () => {
    const doc = parseFrontmatter(readFileSync(join(WEB, 'DESIGN.md'), 'utf8'));
    const chat = String(doc.typography?.chat);
    expect(chat).toMatch(/fontSize: 14px/);
    expect(chat).toMatch(/lineHeight: '22px'/);
    expect(CHAT_BODY_CLS.split(' ')).toEqual(['text-ui', 'leading-5.5']);
  });
});

describe('V8 spacing steps', () => {
  test('gaps sit on the 4px grid or the 2px and 6px half steps', () => {
    const offStep = hits(/(?<![\w-])gap-(?:[xy]-)?(\d+\.\d+)(?![\w.])/g).filter(
      (hit) => !/gap-(?:[xy]-)?(?:0\.5|1\.5)$/.test(hit),
    );
    expect(offStep).toEqual([]);
  });
});

describe('A2 visible keyboard focus', () => {
  test('no class turns the focus outline off for a ring: the app.css focus rule clears rings on buttons, links and fields, so the control would show nothing', () => {
    const outlineOff = hits(/(["'`])(?:(?!\1)[^\n])*focus-visible:outline-none(?:(?!\1)[^\n])*\1/g);
    expect(outlineOff.filter((hit) => /focus-visible:ring-(?!0)/.test(hit))).toEqual([]);
  });
});

describe('T10 line clamp', () => {
  test('a clamp never shows more than five lines', () => {
    const deep = hits(/line-clamp-(\d+)/g).filter((hit) => Number(hit.split('-').at(-1)) > 5);
    expect(deep).toEqual([]);
  });
});

describe('C49 scroll snap', () => {
  test('only horizontal strips snap', () => {
    expect(hits(/\bsnap-y\b|scroll-snap-type:\s*y/g)).toEqual([]);
  });
});

describe('T11 middle truncation', () => {
  test('a long file name keeps its start and its extension', () => {
    const cut = truncateMiddle('quarterly-research-report-final-draft-v7.pdf', 24);
    expect(Array.from(cut)).toHaveLength(24);
    expect(cut.startsWith('quarterly')).toBe(true);
    expect(cut.endsWith('v7.pdf')).toBe(true);
    expect(cut).toContain('…');
  });

  test('a short name stays whole', () => {
    expect(truncateMiddle('notes.md', 24)).toBe('notes.md');
  });
});

describe('C55 citation label', () => {
  test('a bare web link reads as its host and last path part', () => {
    expect(citationLabel('https://www.example.com/docs/guide/install')).toBe(
      'example.com/…/install',
    );
    expect(citationLabel('https://example.com/')).toBe('example.com');
    expect(citationLabel('https://example.com/a')).toBe('example.com/a');
  });
});

describe('T5 copy register', () => {
  const context = readFileSync(join(WEB, '..', '..', 'CONTEXT.md'), 'utf8');
  const avoid = context
    .split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('|---'))
    .flatMap((line) => {
      const cells = line.split('|').map((cell) => cell.trim());
      const last = cells.at(-2) ?? '';
      return [...last.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '');
    })
    .filter((term) => /[\u4e00-\u9fff]/.test(term));
  const pattern = (term: string) =>
    term.startsWith('/')
      ? new RegExp(term.slice(1, term.lastIndexOf('/')))
      : new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

  test('no Chinese UI string uses a term the CONTEXT.md Avoid columns list', () => {
    expect(avoid.length).toBeGreaterThan(20);
    const hits = sources
      .filter(({ path }) => /\.tsx?$/.test(path) && !path.includes('/fixtures/'))
      .flatMap(({ path, text }) =>
        avoid.filter((term) => pattern(term).test(text)).map((term) => `${path}: ${term}`),
      );
    expect(hits).toEqual([]);
  });
});

test('an input group looks disabled only when its own control is, never for a disabled send button inside it', () => {
  const inputGroup = readFileSync(join(SRC, 'components', 'ui', 'input-group.tsx'), 'utf8');
  expect([...inputGroup.matchAll(/(?:^|[\s'"])(?:dark:)?has-disabled:\S+/g)].map((m) => m[0].trim())).toEqual([]);
  expect(hits(/has-disabled:(?:bg|opacity)-\S+/g)).toEqual([]);
});

