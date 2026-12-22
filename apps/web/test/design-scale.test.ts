import { readShadcnCss } from './read-shadcn-css.js';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';

const WEB = join(import.meta.dirname, '..');
const SRC = join(WEB, 'src');
const SHADCN_CSS = readShadcnCss();

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const sources = walk(SRC)
  .filter((path) => /\.(tsx?|css)$/.test(path) && !/\.test\.tsx?$/.test(path))
  .filter((path) => !relative(WEB, path).startsWith('src/i18n/'))
  .map((path) => ({ path: relative(WEB, path), text: readFileSync(path, 'utf8') }));

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

function block(css: string, head: string): string {
  const at = css.indexOf(head);
  return at < 0 ? '' : css.slice(at, css.indexOf('\n}', at));
}

const ROOT_BLOCK = block(SHADCN_CSS, '\n:root {');
const LIGHT_BLOCK = block(SHADCN_CSS, '\n.light {');
const THEME_BLOCK = block(SHADCN_CSS, '@theme inline {');

/** The radius scale (V33): one name per step. Pill is `rounded-full` in markup. */
const RADIUS_STEPS: Record<string, string> = {
  '--radius-mark': '4px',
  '--radius-tile': '6px',
  '--radius-control': '8px',
  '--radius-sheet': '10px',
  '--radius-card': '12px',
  '--radius-window': 'calc(var(--radius-sheet) + var(--sheet-inset))',
  '--radius-pill': '9999px',
};
const RADIUS_TOKENS = new Set(Object.keys(RADIUS_STEPS));

/** The elevation scale (V39): L1 resting, L2 floating, plus the sheet and selection materials and the L0 edge. */
const SHADOW_TOKENS = new Set([
  '--e1',
  '--popover-edge',
  '--sheet-edge',
  '--select-edge',
  '--edge-ring',
  '--composer-glass-edge',
  '--pill-cap-edge',
  '--focus-glow',
  '--focus-field-glow',
  '--focus-glow-ring',
  '--focus-glow-inset',
  '--focus-glow-surface',
  '--focus-glow-composer',
  '--focus-glow-popover',
  '--focus-glow-destructive',
]);
const SHADOW_PARTS = new Set([
  '--sheet-drop',
  '--sheet-rim',
  '--composer-glass-specular-inset',
  '--pill-track-inset',
]);

const TAILWIND_RADIUS = '(?:xs|sm|md|lg|xl|2xl|3xl|4xl)';
const SIDE = '(?:-(?:t|r|b|l|s|e|x|y|tl|tr|br|bl|ss|se|es|ee))?';

function radiusHits(path: string, raw: string): string[] {
  const text = stripComments(raw);
  const out: string[] = [];
  const at = (i: number, what: string) => out.push(`${path}:${lineOf(text, i)}: ${what}`);
  if (path.endsWith('.css')) {
    for (const m of text.matchAll(/(?<![\w-])border(?:-[\w-]+)?-radius:\s*([^;]+);/g)) {
      const value = (m[1] ?? '').trim();
      const ok =
        /^(?:0|inherit)$/.test(value) ||
        /^var\((--radius-[\w-]+)\)$/.test(value) && RADIUS_TOKENS.has(/var\((--radius-[\w-]+)\)/.exec(value)?.[1] ?? '');
      if (!ok && !/^\s*(?:transform|transition)/.test(value)) at(m.index ?? 0, `border-radius: ${value}`);
    }
    return path === 'src/styles/shadcn.css' ? [] : out;
  }
  const utility = new RegExp(
    `(?<=[\\s"'\`{(:!])(?:[\\w-]+:|\\[[^\\]\\s]*\\]:)*rounded${SIDE}(?:-(${TAILWIND_RADIUS}|\\[[^\\]]*\\]|\\([^)]*\\)))?(?=[\\s"'\`}!)])`,
    'g',
  );
  for (const m of text.matchAll(utility)) {
    const arg = m[1];
    const whole = m[0];
    if (arg === undefined) {
      at(m.index ?? 0, `${whole} (bare rounded)`);
      continue;
    }
    if (arg.startsWith('(')) {
      const name = arg.slice(1, -1);
      if (!RADIUS_TOKENS.has(name)) at(m.index ?? 0, whole);
    } else if (arg.startsWith('[')) {
      if (arg !== '[inherit]') at(m.index ?? 0, whole);
    } else {
      at(m.index ?? 0, whole);
    }
  }
  for (const m of text.matchAll(/(?<![\w-])(?:borderRadius|'--border-radius'):\s*(['"`])([^'"`]*)\1/g)) {
    const name = /^var\((--radius-[\w-]+)\)$/.exec(m[2] ?? '')?.[1];
    if (name === undefined || !RADIUS_TOKENS.has(name)) at(m.index ?? 0, m[0]);
  }
  return out;
}

function insetOnly(value: string): boolean {
  return value
    .split(/,(?![^(]*\))/)
    .every((layer) => /^\s*inset[\s_]/.test(layer.replace(/_/g, ' ')));
}

function shadowValueOk(value: string): boolean {
  const v = value.trim();
  if (v === 'none') return true;
  const name = /^var\((--[\w-]+)\)$/.exec(v)?.[1];
  if (name !== undefined) return SHADOW_TOKENS.has(name) || SHADOW_PARTS.has(name);
  return insetOnly(v);
}

function shadowHits(path: string, raw: string): string[] {
  const text = stripComments(raw);
  const out: string[] = [];
  const at = (i: number, what: string) => out.push(`${path}:${lineOf(text, i)}: ${what}`);
  if (path.endsWith('.css')) {
    if (path === 'src/styles/shadcn.css') return [];
    for (const m of text.matchAll(/(?<![\w-])box-shadow:\s*([^;]+);/g)) {
      if (!shadowValueOk(m[1] ?? '')) at(m.index ?? 0, `box-shadow: ${(m[1] ?? '').trim()}`);
    }
    return out;
  }
  for (const m of text.matchAll(/(?<![\w-])shadow-(\([^)]*\)|\[[^\]]*\]|[\w-]+)/g)) {
    const arg = m[1] ?? '';
    if (arg === 'none') continue;
    if (arg.startsWith('(')) {
      if (!SHADOW_TOKENS.has(arg.slice(1, -1))) at(m.index ?? 0, m[0]);
    } else if (arg.startsWith('[')) {
      if (!insetOnly(arg.slice(1, -1))) at(m.index ?? 0, m[0]);
    } else {
      at(m.index ?? 0, m[0]);
    }
  }
  for (const m of text.matchAll(/(?<![\w-])boxShadow:\s*(['"`])([^'"`]*)\1/g)) {
    if (!shadowValueOk(m[2] ?? '')) at(m.index ?? 0, m[0]);
  }
  return out;
}

function definedNames(css: string, prefix: RegExp): string[] {
  return [...css.matchAll(/^\s*(--[\w-]+):/gm)]
    .map((m) => m[1] ?? '')
    .filter((name) => prefix.test(name))
    .sort();
}

describe('V33 one radius scale', () => {
  test('the tokens define each step once: 4, 6, 8, 10 for sheets, 12, 18 and the pill', () => {
    expect(definedNames(ROOT_BLOCK, /radius/)).toEqual([...RADIUS_TOKENS].sort());
    for (const [name, value] of Object.entries(RADIUS_STEPS)) {
      expect(new RegExp(`${name}:\\s*([^;]+);`).exec(ROOT_BLOCK)?.[1]?.trim(), name).toBe(value);
    }
    expect(definedNames(LIGHT_BLOCK, /radius/)).toEqual([]);
  });

  test("Tailwind's named radii land on the scale, so a vendored class never paints an off-scale corner", () => {
    const routed = [...THEME_BLOCK.matchAll(/^\s*(--radius(?:-[\w-]+)?):\s*([^;]+);/gm)].map(
      (m) => [m[1], m[2]?.trim()] as const,
    );
    expect(routed.map(([name]) => name).sort()).toEqual(
      ['--radius', '--radius-xs', '--radius-sm', '--radius-md', '--radius-lg', '--radius-xl', '--radius-2xl', '--radius-3xl', '--radius-4xl'].sort(),
    );
    for (const [name, value] of routed) {
      const target = /^var\((--radius-[\w-]+)\)$/.exec(value ?? '')?.[1];
      expect(target !== undefined && RADIUS_TOKENS.has(target), `${name}: ${value}`).toBe(true);
    }
  });

  test('a radius in the source is a scale token, rounded-full or rounded-none', () => {
    expect(radiusHits('src/x.tsx', `className="rounded-md rounded-t-xl rounded-[4px] rounded-(--radius-popover) rounded"`)).toHaveLength(5);
    expect(radiusHits('src/x.tsx', `className="rounded-full rounded-none rounded-(--radius-card) md:rounded-t-(--radius-sheet) rounded-[inherit]"`)).toEqual([]);
    expect(radiusHits('src/x.css', '.a { border-radius: 14px; } .b { border-radius: var(--radius-card); }')).toHaveLength(1);
    expect(radiusHits('src/x.tsx', `style={{ borderRadius: '9999px' }}`)).toHaveLength(1);
    expect(sources.flatMap(({ path, text }) => radiusHits(path, text))).toEqual([]);
  });
});

describe('V33 one button shape', () => {
  // A filled or outlined text button up to 36px is a pill wherever it sits: a toolbar 新建 squared off beside pill
  // neighbours was the 12-11 finding. A taller button (h-10 and up on a fine pointer) may take the control corner.
  const ACTION = /\bvariant="(?:primary|secondary|destructive|outline)"/;
  const TALL = /(?:^|\s)h-(?:1[0-9]|[2-9][0-9])\b/;

  function offPill(element: string): boolean {
    if (!ACTION.test(element) || /\bsize="icon/.test(element)) return false;
    const cls = /\bclassName="([^"]*)"/.exec(element)?.[1] ?? '';
    return /(?:^|\s)rounded-(?!full\b|none\b)\S+/.test(cls) && !TALL.test(cls);
  }

  test('a text button up to 36px never sets a corner other than the pill', () => {
    expect(offPill('<Button variant="primary" className="gap-1.5 rounded-md text-ui" />')).toBe(true);
    expect(offPill('<Button variant="primary" className="h-11 rounded-(--radius-control)" />')).toBe(false);
    expect(offPill('<Button variant="ghost" className="rounded-(--radius-control)" />')).toBe(false);
    const hits = sources.flatMap(({ path, text }) =>
      [...text.matchAll(/<Button\b[\s\S]*?\n?\s*(?:\/>|>)/g)]
        .filter((m) => offPill(m[0]))
        .map((m) => `${path}:${lineOf(text, m.index ?? 0)}`),
    );
    expect(hits).toEqual([]);
  });
});

describe('V39 three elevation layers', () => {
  test('the tokens define L1 --e1 and L2 --popover-edge and no other elevation', () => {
    const shadowish = /^--(?:e\d|e1-lift|shadow-[\w-]+|[\w-]*-shadow|elevated-ring|dialog-ring|cds-shadow-[\w-]+)$/;
    expect([...definedNames(ROOT_BLOCK, shadowish), ...definedNames(LIGHT_BLOCK, shadowish)].sort()).toEqual(['--e1']);
    expect(ROOT_BLOCK).toMatch(/--popover-edge:/);
    expect(LIGHT_BLOCK).toMatch(/--popover-edge:/);
  });

  test("Tailwind's shadow scale routes to the two layers", () => {
    const routed = [...THEME_BLOCK.matchAll(/^\s*(--shadow-[\w-]+):\s*([^;]+);/gm)].map(
      (m) => [m[1], m[2]?.trim()] as const,
    );
    expect(routed.map(([name]) => name).sort()).toEqual(
      ['--shadow-2xs', '--shadow-xs', '--shadow-sm', '--shadow-md', '--shadow-lg', '--shadow-xl', '--shadow-2xl'].sort(),
    );
    for (const [name, value] of routed) {
      expect(['var(--e1)', 'var(--popover-edge)'], `${name}: ${value}`).toContain(value);
    }
  });

  test('a shadow in the source is a layer or material token, or an inset stroke', () => {
    expect(shadowHits('src/x.tsx', 'className="shadow-xs shadow-(--e2) shadow-[0_1px_2px_black] shadow-md"')).toHaveLength(4);
    expect(shadowHits('src/x.tsx', 'className="shadow-(--e1) shadow-none shadow-(--popover-edge) shadow-[inset_0_0_0_1px_var(--border)]"')).toEqual([]);
    expect(shadowHits('src/x.css', '.a { box-shadow: 0 1px 2px red; } .b { box-shadow: var(--e1); }')).toHaveLength(1);
    expect(sources.flatMap(({ path, text }) => shadowHits(path, text))).toEqual([]);
  });

  test('a card inside the page rests at L1 (the attachment card, the token gate); a banner floating over it is L2', () => {
    for (const file of ['src/detail/artifact-attachment.tsx', 'src/overlay/token-gate.tsx', 'src/detail/chat-markdown.tsx']) {
      const text = readFileSync(join(WEB, file), 'utf8');
      expect(text, file).toContain('shadow-(--e1)');
    }
    const banner = readFileSync(join(WEB, 'src/overlay/im-pairing-request-banner.tsx'), 'utf8');
    expect(banner).toMatch(/fixed top-[\s\S]*shadow-\(--popover-edge\)/);
  });
});

describe('V40 one highlight', () => {
  test('a highlighted or chosen row is never the accent fill', () => {
    const css = sources.filter(({ path }) => path.endsWith('.css'));
    const cssHits = css.flatMap(({ path, text }) =>
      [...stripComments(text).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter((m) => /\[(?:data-highlighted|data-selected|aria-selected)/.test(m[1] ?? ''))
        .filter((m) => /background(?:-color)?:\s*var\(--primary\)/.test(m[2] ?? ''))
        .map((m) => `${path}: ${(m[1] ?? '').trim().slice(0, 80)}`),
    );
    const tsxHits = sources.flatMap(({ path, text }) =>
      [...text.matchAll(/(?:data-highlighted|data-selected|aria-selected)[^\s"'`]*:bg-primary/g)].map(
        (m) => `${path}: ${m[0]}`,
      ),
    );
    expect([...cssHits, ...tsxHits]).toEqual([]);
  });

  test('pickers that are not menus keep no white-card selected row of their own', () => {
    expect(sources.filter(({ text }) => text.includes('PICKER_ROW_SELECTED')).map(({ path }) => path)).toEqual([]);
  });

  // The selection capsule (--select-fill + --select-edge) is the thumb of a tab or segmented control and the current row
  // of a nav column on the window, drawer or panel face. A list inside a card or a dialog marks its open row with the
  // flat --menu-hover tint, and a chosen value adds a check: a capsule there reads as a card inside the card.
  const CAPSULE_OWNERS = new Set([
    'src/components/segmented.tsx',
    'src/components/ui/tabs.tsx',
    'src/components/shell/sidebar-project.tsx',
    'src/components/shell/sidebar-nav-row.tsx',
    'src/board/drawer-rows.ts',
    'src/board/home-c.tsx', // the drawer's section tabs
    'src/board/browser-pane.tsx', // the browser's tab strip and its omnibox
    'src/board/machines-panel.tsx', // the drawer's runner switcher, through DRAWER_ROW_CURRENT
    'src/components/thread/task-row.tsx', // the open task in the tasks panel
  ]);

  test('the accent never marks a chosen value: a pressed, selected or checked control never turns primary', () => {
    expect(openingTag("<Button\n  variant={on ? 'primary' : 'ghost'}\n  aria-pressed={on}\n>", 12)).toContain('aria-pressed');
    const hits = sources.flatMap(({ path, text }) =>
      [...text.matchAll(/variant=\{[^}]*\?\s*'primary'/g)]
        .filter((m) => /\baria-(?:pressed|selected|checked)=/.test(openingTag(text, m.index ?? 0)))
        .map((m) => `${path}:${lineOf(text, m.index ?? 0)}`),
    );
    expect(hits).toEqual([]);
  });

  test('the selection capsule marks only tabs, segmented thumbs and nav rows, never a row in a card or dialog', () => {
    const users = sources
      .filter(({ path }) => !path.startsWith('src/styles/') && !path.startsWith('design/gallery/'))
      .filter(({ text }) => /--select-fill|--select-edge|DRAWER_ROW_CURRENT/.test(stripComments(text)))
      .map(({ path }) => path)
      .filter((path) => !CAPSULE_OWNERS.has(path));
    expect(users).toEqual([]);
  });
});

/** The JSX element whose props hold `index`: the nearest `<Tag` before it outside any `{...}` prop expression. */
function ownerTag(text: string, index: number): string {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === '}') depth++;
    else if (ch === '{') depth--;
    else if (ch === '<' && depth <= 0) {
      const tag = /^<([A-Za-z][\w.]*)/.exec(text.slice(i))?.[1];
      if (tag !== undefined) return tag;
    }
  }
  return '';
}

/** The opening tag whose props hold `index`, from its `<` to its closing `>` outside any `{...}` prop expression. */
function openingTag(text: string, index: number): string {
  let start = index;
  for (let depth = 0; start >= 0; start--) {
    const ch = text[start];
    if (ch === '}') depth++;
    else if (ch === '{') depth--;
    else if (ch === '<' && depth <= 0 && /^<[A-Za-z]/.test(text.slice(start))) break;
  }
  let end = index;
  for (let depth = 0; end < text.length; end++) {
    const ch = text[end];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    else if (ch === '>' && depth <= 0) break;
  }
  return text.slice(Math.max(start, 0), end + 1);
}

const INPUT_TAGS = new Set(['input', 'Input', 'InputGroupInput', 'Combobox.Input', 'Textarea']);
// The browser pane's address bar is an address field that also searches, Chrome's omnibox, not a search field.
const NOT_SEARCH_FIELDS = new Set(['src/board/browser-pane.tsx']);

describe('V41 one search field', () => {
  test('the search tint lives only in SearchField', () => {
    const owner = 'src/components/ui/search-field.tsx';
    const outside = sources
      .filter(({ path }) => path !== owner && !path.startsWith('src/styles/'))
      .filter(({ text }) => /bg-search-field|SEARCH_CAPSULE_CLS/.test(text))
      .map(({ path }) => path);
    expect(outside).toEqual([]);
  });

  test('every input that searches, filters or finds is a SearchInput inside a SearchField', () => {
    expect(ownerTag('<Input\n  value={x}\n  placeholder={t(\'搜索\')}', 30)).toBe('Input');
    expect(ownerTag('<FilterPicker trigger={<Mark />} placeholder={t(\'搜索\')}', 40)).toBe('FilterPicker');
    const hits = sources
      .filter(({ path }) => !NOT_SEARCH_FIELDS.has(path))
      .flatMap(({ path, text }) =>
        [...text.matchAll(/(?:placeholder|aria-label)=(?:\{t\('[^']*(?:搜索|筛选|查找)|"(?:Search|Filter|Find)\b)/g)]
          .filter((m) => INPUT_TAGS.has(ownerTag(text, m.index ?? 0)))
          .map((m) => `${path}:${lineOf(text, m.index ?? 0)}: <${ownerTag(text, m.index ?? 0)}>`),
      );
    expect(hits).toEqual([]);
  });

  test('the filter picker heads its list with the SearchField', () => {
    const picker = readFileSync(join(SRC, 'components', 'filter-picker.tsx'), 'utf8');
    expect(picker).toMatch(/<SearchField\b[\s\S]*?head/);
  });
});

describe('V42 one delete-confirm title', () => {
  const TITLE = /^(?:删除|移除|撤销)[^，。？！「」{}\s]{1,10}？$/;

  /** The literal title strings of each `<Tag … />` element: `title="…"`, or every t('…') in `title={…}`. */
  function titles(text: string, tag: string): { index: number; title: string }[] {
    return [...text.matchAll(new RegExp(`<${tag}\\b[\\s\\S]*?\\n\\s*(?:/>|>)`, 'g'))].flatMap((element) => {
      const attr = /\btitle=(?:"([^"]*)"|\{([^}]*)\})/.exec(element[0]);
      if (attr === null) return [];
      const found =
        attr[1] !== undefined ? [attr[1]] : [...(attr[2] ?? '').matchAll(/\bt\('([^']*)'/g)].map((m) => m[1] ?? '');
      return found.map((title) => ({ index: element.index ?? 0, title }));
    });
  }

  test('the title asks the verb on the kind of thing; the name and the consequence go in the body', () => {
    expect(TITLE.test('删除技能？')).toBe(true);
    for (const bad of ['确定删除这台执行机？此操作不可撤销。', '删除技能「{name}」？', '删除后，使用它的任务将无法获取这个值']) {
      expect(TITLE.test(bad), bad).toBe(false);
    }
    expect(titles("<DeleteConfirm\n  title={on ? t('删除密钥？') : t('删除变量？')}\n/>", 'DeleteConfirm')).toHaveLength(2);
    const hits = sources.flatMap(({ path, text }) => [
      ...titles(text, 'DeleteConfirm')
        .filter(({ title }) => !TITLE.test(title))
        .map(({ index, title }) => `${path}:${lineOf(text, index)}: <DeleteConfirm> ${title}`),
      // A destructive confirmation outside DeleteConfirm is a second pattern.
      ...titles(text, 'AlertDialogShell')
        .filter(({ title }) => /^(?:确定)?(?:删除|移除|撤销)/.test(title))
        .map(({ index, title }) => `${path}:${lineOf(text, index)}: <AlertDialogShell> ${title}`),
    ]);
    expect(
      hits,
      'V42: use <DeleteConfirm> with title matching 删除/移除/撤销 + 对象 + ？ (no spaces, names, or consequences in title)',
    ).toEqual([]);
  });
});
