import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { AlertDialogActions } from '../src/components/ui/alert-dialog-shell.js';
import { badgeVariants } from '../src/components/ui/badge.js';
import { buttonVariants } from '../src/components/ui/button.js';
import { GENUI_CATALOG } from '../src/genui/catalog.js';
import { trackPointerFocus } from '../src/pointer-focus.js';

const WEB = join(import.meta.dirname, '..');
const SRC = join(WEB, 'src');
const SHADCN_CSS = readFileSync(join(SRC, 'styles', 'shadcn.css'), 'utf8');
const APP_CSS = readFileSync(join(SRC, 'styles', 'app.css'), 'utf8');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const SRC_FILES = walk(SRC)
  .filter((path) => /\.(tsx?|css)$/.test(path) && !/\.test\.tsx?$/.test(path))
  .map((path) => ({ path: relative(WEB, path), text: readFileSync(path, 'utf8') }));

function themeSection(css: string, head: string): string {
  const start = css.indexOf(head);
  return start < 0 ? '' : css.slice(start, css.indexOf('\n}', start));
}

function cssHex(block: string, token: string): string {
  const match = new RegExp(`--${token}:\\s*(#[0-9a-f]{6})\\s*;`).exec(block);
  expect(match, `missing --${token}`).not.toBeNull();
  return match![1]!;
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => {
    const value = Number.parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('P0-01 silent broken styles are eliminated', () => {
  test('none of the dead Tailwind utilities or undefined CSS vars remain in src', () => {
    const forbidden: Array<[string, RegExp]> = [
      ['bg-' + 'subtle', new RegExp(`\\b${'bg-'}${'subtle'}\\b`)],
      ['border-' + 'line', new RegExp(`\\b${'border-'}${'line'}\\b`)],
      ['--group-' + 'fill', new RegExp(`${'--group-'}${'fill'}\\b`)],
      ['--tone-' + 'waiting', new RegExp(`${'--tone-'}${'waiting'}\\b`)],
      ['--ink-' + '3', new RegExp(`${'--ink-'}${'3'}\\b`)],
      ['border-' + '(--hairline)', new RegExp(`${'border-'}\\(--hairline\\)`)],
      ['--text-' + 'primary', new RegExp(`${'--text-'}${'primary'}\\b`)],
    ];
    const hits = SRC_FILES.flatMap(({ path, text }) =>
      forbidden.filter(([, re]) => re.test(text)).map(([label]) => `${path}: ${label}`),
    );
    expect(hits).toEqual([]);

    const scrollFadeXRe = new RegExp(`\\b${'scroll-'}${'fade-x'}\\b`);
    const scrollFadeXHits = SRC_FILES.filter(({ path }) => path !== 'src/styles/motion.css')
      .filter(({ text }) => scrollFadeXRe.test(text))
      .map(({ path }) => path);
    expect(scrollFadeXHits).toEqual([]);
  });

  test('@theme inline registers all soft tint utilities and preserves --hairline: 1px', () => {
    const theme = themeSection(SHADCN_CSS, '@theme inline {');
    expect(theme).toContain('--color-tint-working-soft: var(--tint-working-soft);');
    expect(theme).toContain('--color-tint-wait-soft: var(--tint-wait-soft);');
    expect(theme).toContain('--color-tint-quiet-soft: var(--tint-quiet-soft);');
    expect(theme).toContain('--color-tint-fail-soft: var(--tint-fail-soft);');
    expect(SHADCN_CSS).toContain('--hairline: 1px;');
  });
});

describe('P0-02 destructive fills and WCAG AA contrast fixes', () => {
  const rootBlock = themeSection(SHADCN_CSS, '\n:root {');
  const lightBlock = themeSection(SHADCN_CSS, '\n.light {');
  const themeBlock = themeSection(SHADCN_CSS, '@theme inline {');

  test('--destructive-fill passes AA with white text while keeping frozen --destructive', () => {
    expect(themeBlock).toContain('--color-destructive-fill: var(--destructive-fill);');

    const darkFill = cssHex(rootBlock, 'destructive-fill');
    const lightFill = cssHex(lightBlock, 'destructive-fill');
    const darkDestructive = cssHex(rootBlock, 'destructive');
    const lightDestructive = cssHex(lightBlock, 'destructive');

    expect(darkDestructive).toBe('#ffa39c');
    expect(lightDestructive).toBe('#c41e2a');
    expect(darkFill).not.toBe(darkDestructive);
    expect(contrastRatio('#ffffff', darkFill)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#ffffff', lightFill)).toBeGreaterThanOrEqual(4.5);
  });

  test('AlertDialogActions uses solid --destructive-fill and tonal uses opaque tint-fail', () => {
    const html = renderToStaticMarkup(
      createElement(AlertDialogActions, {
        cancelLabel: '取消',
        confirmLabel: '删除',
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );
    expect(html).toContain('bg-destructive-fill');
    expect(html).toContain('text-(--text-on-veil)');
    expect(html).not.toContain('dark:text-(--text-on-accent)');

    const btnCls = buttonVariants({ variant: 'destructive' });
    expect(btnCls).toContain('bg-tint-fail');
    expect(btnCls).toContain('text-tint-fail-ink');
    expect(btnCls).not.toContain('bg-destructive/');

    const badgeCls = badgeVariants({ variant: 'destructive' });
    expect(badgeCls).toContain('bg-tint-fail');
    expect(badgeCls).toContain('text-tint-fail-ink');

    expect(
      contrastRatio(cssHex(lightBlock, 'destructive'), cssHex(lightBlock, 'tint-fail')),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(cssHex(rootBlock, 'destructive'), cssHex(rootBlock, 'tint-fail')),
    ).toBeGreaterThanOrEqual(4.5);
  });

  test('all 7 WCAG AA contrast fixes avoid low-contrast tokens or dimming opacity', () => {
    expect(
      contrastRatio(cssHex(lightBlock, 'text-on-accent'), cssHex(lightBlock, 'card-button')),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(cssHex(rootBlock, 'text-on-accent'), cssHex(rootBlock, 'card-button')),
    ).toBeGreaterThanOrEqual(4.5);

    const phoneTabBar = readFileSync(join(SRC, 'components/shell/phone-tab-bar.tsx'), 'utf8');
    expect(phoneTabBar).toContain('bg-(--card-button)');
    expect(phoneTabBar).not.toContain('bg-pebble-waiting');

    const signInView = readFileSync(join(SRC, 'components/sign-in-view.tsx'), 'utf8');
    expect(signInView).not.toContain('opacity-40');

    const trace = readFileSync(join(SRC, 'components/ui/trace.tsx'), 'utf8');
    expect(trace).not.toContain('data-[status=pending]:opacity-60');

    const projectCard = readFileSync(join(SRC, 'components/shell/project-card.tsx'), 'utf8');
    expect(projectCard).not.toContain('opacity-60');

    const chatChart = readFileSync(join(SRC, 'components/chat/chat-chart.tsx'), 'utf8');
    expect(chatChart).toContain("on ? 'text-foreground'");

    const attachment = readFileSync(join(SRC, 'components/ui/attachment.tsx'), 'utf8');
    expect(attachment).not.toContain('text-destructive/80');

    const workerHelpers = readFileSync(join(SRC, 'oar/worker-helpers-bar.tsx'), 'utf8');
    expect(workerHelpers).not.toMatch(/<(?:span|p)\b[^>]*text-content-faint/);

    const helperSubRows = readFileSync(join(SRC, 'oar/helper-sub-rows.tsx'), 'utf8');
    expect(helperSubRows).not.toMatch(/text-caption text-content-faint/);
  });
});

describe('P0-03 unified soft-glow focus system', () => {
  test('shadcn.css defines 1px focus width and soft-glow tokens without --*-shadow names', () => {
    const rootBlock = themeSection(SHADCN_CSS, '\n:root {');
    expect(rootBlock).toContain('--focus-width: 1px;');
    expect(rootBlock).toContain('--focus-glow: 0 0 0 3px var(--focus-halo);');
    expect(rootBlock).toContain('--focus-field-glow: 0 0 0 2px var(--focus-halo);');
    expect(rootBlock).toContain('--focus-glow-inset:');
    expect(rootBlock).toContain(
      '--focus-glow-surface: 0 0 0 1px var(--focus-ring), 0 0 0 3px var(--focus-halo), var(--e1);',
    );
    expect(rootBlock).toContain('--focus-glow-popover:');
    expect(rootBlock).toContain('--focus-glow-destructive:');
  });

  test('zero legacy 2px focus outlines or ring-2 utilities remain in src', () => {
    const legacyFocusRe = new RegExp(
      `${'focus-visible:'}(?:after:)?(?:ring-2|outline-2)|-outline-offset-2|outline:\\s*2px`,
    );
    const hits = SRC_FILES.filter(({ text }) => legacyFocusRe.test(text)).map(({ path }) => path);
    expect(hits).toEqual([]);
  });

  test('app.css preserves soft glow in chat-interactions and covers resize, bare/range, and invalid controls', () => {
    expect(APP_CSS).toContain(
      'html:not([data-pointer-focus])\n' +
        '    :is(.composer, .chief-composer, [data-slot="memory-edit-composer"]):has(\n' +
        '      [data-compose-target]:focus-visible\n' +
        '    )',
    );
    expect(APP_CSS).toContain(
      '[data-selection-reply-composer]:has([data-compose-target]:focus-visible)',
    );
    expect(APP_CSS).toContain('[data-slot="browser-omnibox"]:has(input:focus-visible)');
    expect(APP_CSS).toContain(
      'html:not([data-pointer-focus]) [data-slot="search-field"][data-head]:has(input:focus-visible)',
    );
    expect(APP_CSS).toContain(
      ':is([data-testid="sidebar-resize-handle"], [data-testid="side-panel-resize"]):focus-visible',
    );
    expect(APP_CSS).toContain(
      '[data-slot="question-other-row"]:has([data-slot="input"]:focus-visible)',
    );
    expect(APP_CSS).toContain(
      '[data-slot="sidebar-rename"]:has([data-slot="input"]:focus-visible)',
    );
    expect(APP_CSS).toContain('[data-slot="settings-nav-row"]');
    expect(APP_CSS).toContain('box-shadow: var(--focus-glow-inset);');
    expect(APP_CSS).toContain('input[type="range"],');
    expect(APP_CSS).toContain('input.border,');
    expect(APP_CSS).not.toContain(':is(input, textarea, button).border-border:focus-visible');
    expect(APP_CSS).toContain(
      ':is(button, a, [role="button"]):not(.panel-round-btn, [aria-invalid="true"], :focus-visible),',
    );
    expect(APP_CSS).toContain('.chat-interaction:not(:focus-visible),');
    expect(APP_CSS).toContain(':root [data-slot="select-trigger"][aria-invalid="true"]');
    expect(APP_CSS).toContain(
      'html:not([data-pointer-focus]) [data-slot="select-trigger"][aria-invalid="true"]:focus-visible',
    );
    expect(APP_CSS).toContain(
      ':is([role="checkbox"], [role="switch"])[aria-invalid="true"]:focus-visible',
    );

    const sidePanel = readFileSync(join(SRC, 'components/side-panel.tsx'), 'utf8');
    const resizeHr = /<hr[\s\S]*?data-testid="side-panel-resize"[\s\S]*?\/>/.exec(sidePanel)?.[0];
    expect(resizeHr).toBeDefined();
    expect(resizeHr).not.toContain('outline-none');
  });

  test('GenuiSlider thumb exposes data-slot="slider-thumb" for soft-glow focus', () => {
    const catalogSrc = readFileSync(join(SRC, 'genui/catalog.tsx'), 'utf8');
    expect(catalogSrc).toContain('data-slot="slider-thumb"');
    expect(APP_CSS).toContain(
      'html:not([data-pointer-focus]) [data-slot="slider-thumb"]:has(input:focus-visible)',
    );
    expect(APP_CSS).toContain('[data-slot="slider-thumb"],');

    const sliderHtml = renderToStaticMarkup(
      createElement(() => GENUI_CATALOG.Slider!({ value: 40, min: 0, max: 100 })),
    );
    expect(sliderHtml).toMatch(/data-slot="slider-thumb"[^>]*>[\s\S]*?<input[^>]*type="range"/);
  });

  test('outline-none never pairs with focus-visible:outline-1 without focus-visible:outline-solid', () => {
    const memoryPanel = readFileSync(join(SRC, 'chief/memory-panel.tsx'), 'utf8');
    expect(memoryPanel).toContain(
      'outline-none focus-visible:outline-solid focus-visible:outline-1',
    );

    const scrollRegion = readFileSync(join(SRC, 'hooks/use-scroll-region.ts'), 'utf8');
    expect(scrollRegion).toContain('focus-visible:outline-solid focus-visible:outline-1');

    const violations = SRC_FILES.flatMap(({ path, text }) =>
      text.split('\n').flatMap((line, index) => {
        const hasOutlineNone = /\boutline-none\b/.test(line);
        const hasOutlineOne = /\bfocus-visible:outline-1\b/.test(line);
        const hasOutlineSolid = /\bfocus-visible:outline-solid\b/.test(line);
        return hasOutlineNone && hasOutlineOne && !hasOutlineSolid ? [`${path}:${index + 1}`] : [];
      }),
    );
    expect(violations).toEqual([]);
  });

  test('trackPointerFocus preserves pointer mode during typing and clears on Tab or range arrows', () => {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const dataset: Record<string, string | undefined> = {};
    const fakeDoc = {
      documentElement: { dataset },
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), fn]);
      },
    } as unknown as Document;

    trackPointerFocus(fakeDoc);
    const emit = (type: string, event: Record<string, unknown>) => {
      for (const fn of listeners.get(type) ?? []) fn(event);
    };

    const composerNode = {
      tagName: 'DIV',
      closest: (sel: string) => (sel.includes('data-compose-target') ? {} : null),
    };
    const buttonNode = {
      tagName: 'BUTTON',
      closest: () => null,
    };
    const rangeNode = {
      tagName: 'INPUT',
      type: 'range',
      closest: () => null,
    };
    const textInputNode = {
      tagName: 'INPUT',
      type: 'text',
      closest: () => null,
    };

    emit('pointerdown', {});
    expect(dataset.pointerFocus).toBe('');

    emit('keydown', {
      key: 'a',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: composerNode,
    });
    expect(dataset.pointerFocus).toBe('');

    emit('keydown', {
      key: 'a',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: textInputNode,
    });
    expect(dataset.pointerFocus).toBe('');

    emit('keydown', {
      key: 'Tab',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: composerNode,
    });
    expect(dataset.pointerFocus).toBeUndefined();

    emit('pointerdown', {});
    expect(dataset.pointerFocus).toBe('');
    emit('keydown', {
      key: 'ArrowDown',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: buttonNode,
    });
    expect(dataset.pointerFocus).toBeUndefined();

    emit('pointerdown', {});
    expect(dataset.pointerFocus).toBe('');
    emit('keydown', {
      key: 'ArrowRight',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: rangeNode,
    });
    expect(dataset.pointerFocus).toBeUndefined();
  });
});
