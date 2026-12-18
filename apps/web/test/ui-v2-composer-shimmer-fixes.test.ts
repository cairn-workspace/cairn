import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { ShimmerText } from '../src/components/ui/shimmer-text.js';

const WEB_ROOT = join(import.meta.dirname, '..');
const readWeb = (rel: string) => readFileSync(join(WEB_ROOT, rel), 'utf8');

describe('UI v2 3-bug fixes regressions', () => {
  test('Bug 1A: SelectionReply floating box, tracker, quote-mark and keybindings are completely retired', () => {
    const conversation = readWeb('src/chief/chief-conversation.tsx');
    const bindings = readWeb('src/keymap/bindings.ts');
    const appCss = readWeb('src/styles/app.css');

    expect(existsSync(join(WEB_ROOT, 'src/chief/selection-reply.tsx'))).toBe(false);
    expect(existsSync(join(WEB_ROOT, 'src/chief/selection-reply-model.ts'))).toBe(false);
    expect(existsSync(join(WEB_ROOT, 'src/chief/quote-mark.ts'))).toBe(false);
    expect(conversation).not.toContain('SelectionReply');
    expect(conversation).not.toContain('useQuoteMarks');
    expect(bindings).not.toContain('selection.reply');
    expect(bindings).not.toContain('selection.dismiss');
    expect(appCss).not.toContain('data-selection-reply-composer');
  });

  test('Bug 1B: main composer --focus-glow-surface uses restrained neutral soft shadow in both dark and light themes without blue ring tokens', () => {
    const shadcn = readWeb('src/styles/shadcn.css');
    const darkBlock = shadcn.slice(shadcn.indexOf('\n:root {'), shadcn.indexOf('\n.light {'));
    const lightBlock = shadcn.slice(shadcn.indexOf('\n.light {'));

    const darkGlow = /--focus-glow-surface:\s*([^;]+);/s.exec(darkBlock)?.[1] ?? '';
    const lightGlow = /--focus-glow-surface:\s*([^;]+);/s.exec(lightBlock)?.[1] ?? '';

    expect(darkGlow).not.toBe('');
    expect(lightGlow).not.toBe('');
    expect(darkGlow).not.toContain('--focus-ring');
    expect(darkGlow).not.toContain('--focus-halo');
    expect(lightGlow).not.toContain('--focus-ring');
    expect(lightGlow).not.toContain('--focus-halo');
    expect(darkGlow).toContain('rgb(0 0 0');
    expect(lightGlow).toContain('rgb(24 24 24');
  });

  test('Bug 2: composer-status-pill clips to pill radius and animates left/right together instead of transform+width split', () => {
    const composer = readWeb('src/chief/composer-surface.tsx');
    const hook = readWeb('src/chief/use-pill-hover-glide.ts');
    const meter = readWeb('src/chief/context-meter-ring.tsx');
    const appCss = readWeb('src/styles/app.css');

    expect(composer).toContain('overflow-hidden rounded-full p-0.5');
    expect(composer).toContain('left: `${pillGlide.indicator.left}px`');
    expect(composer).toContain('right: `${pillGlide.indicator.right}px`');
    expect(composer).not.toContain('translate3d(${pillGlide.indicator.left}px');

    expect(hook).toContain('getBoundingClientRect()');
    expect(hook).toContain('right: Math.max(0, trackRect.right - elRect.right)');

    expect(meter).toContain("size={inPill ? 'icon-xs' : 'icon'}");
    expect(meter).toContain('FOCUS_RING_INSET');

    const indBlock = appCss.slice(appCss.indexOf('[data-slot="composer-pill-indicator"]'));
    expect(indBlock).not.toContain('will-change: transform, width');
    expect(indBlock).toContain('left 190ms var(--ease-out-strong)');
    expect(indBlock).toContain('right 190ms var(--ease-out-strong)');
    expect(indBlock).not.toContain('width 190ms var(--ease-out-strong)');
  });

  test('Bug 3: ShimmerText eliminates counter-animated text layer and sweeps only .shimmer-sweep over static ::before', () => {
    const html = renderToStaticMarkup(createElement(ShimmerText, null, '等待模型响应…'));
    expect(html).toContain('class="shimmer-text"');
    expect(html).toContain('class="shimmer-band" data-text="等待模型响应…"');
    expect(html).toContain('class="shimmer-sweep"');

    const appCss = readWeb('src/styles/app.css');
    expect(appCss).not.toContain('shimmer-band-hold');
    expect(appCss).toContain('.shimmer-sweep');
    expect(appCss).toContain('display: inline-block;');
    expect(appCss).toContain('mix-blend-mode: darken;');
    expect(appCss).toContain('mix-blend-mode: lighten;');
    expect(appCss).toContain('.shimmer-sweep,');
    expect(appCss).not.toContain('.shimmer-band::before {');
  });
});
