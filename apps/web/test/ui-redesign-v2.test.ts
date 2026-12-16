import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { MessageBubble } from '../src/components/chat/message-bubble.js';
import { StatusGlyph } from '../src/components/status-glyph.js';

const WEB_ROOT = join(import.meta.dirname, '..');

function readWeb(rel: string): string {
  return readFileSync(join(WEB_ROOT, rel), 'utf8');
}

describe('UI Redesign v2 structural invariants', () => {
  test('D1-C keeps owner blue-tinted vs coordinator white card-shadowed light bubbles', () => {
    const shadcn = readWeb('src/styles/shadcn.css');
    const lightBlock = shadcn.slice(shadcn.indexOf('\n.light {'));
    expect(lightBlock).toContain('--bubble-fill: #e8effa;');
    expect(lightBlock).toContain('--reply-bubble-fill: #ffffff;');

    const ownerHtml = renderToStaticMarkup(createElement(MessageBubble, { side: 'owner' }, '老板消息'));
    const coordinatorHtml = renderToStaticMarkup(
      createElement(MessageBubble, { side: 'coordinator' }, 'Coordinator 回复'),
    );
    expect(ownerHtml).toContain('bg-(--bubble-fill)');
    expect(coordinatorHtml).toContain('bg-(--reply-bubble-fill)');
    expect(coordinatorHtml).toContain('shadow-(--e1)');
  });

  test('D1-A wires a single compact dual-zone composer status pill without bloating 46px height', () => {
    const composer = readWeb('src/chief/composer-surface.tsx');
    const modelChip = readWeb('src/chief/composer-model-chip.tsx');
    expect(composer).toContain('composer-status-pill');
    expect(composer).toContain('useComposerModel');
    expect(composer).toContain('ContextMeterRing');
    expect(composer).toContain('inPill');
    expect(composer).toContain('min-h-7');
    expect(composer).toContain('py-2.25');
    expect(modelChip).toContain('composer-model-pill');
    expect(modelChip).toContain("side={pill ? 'top' : 'bottom'}");
  });

  test('D2 protection preserves 390px liquid glass PhoneTabs untouched', () => {
    const phoneTabs = readWeb('src/board/phone-tabs.tsx');
    expect(phoneTabs).toContain('h-16.5');
    expect(phoneTabs).toContain('rounded-full');
    expect(phoneTabs).toContain('NARROW_FLOAT_CLS');
    expect(phoneTabs).toContain('bg-popover shadow-(--popover-edge)');
  });

  test('I2 unifies sidebar, trunk/prose and tasks drawer onto translucent squircle glyphs', () => {
    const appCss = readWeb('src/styles/app.css');
    expect(appCss).not.toContain('[data-mark=');
    expect(appCss).toContain('.i2-badge-plate');
    expect(appCss).toContain('@keyframes i2-breathe');
    expect(appCss).toContain('@keyframes i2-arc-spin');

    const sidebarProject = readWeb('src/components/shell/sidebar-project.tsx');
    expect(sidebarProject).toContain('<StatusGlyph');
    expect(sidebarProject).not.toContain('RingSpinner');

    const trunk = readWeb('src/chief/chief-task-trunk.tsx');
    expect(trunk).toContain('trunkHl={hoveredIndex >= 0 && n > hoveredIndex}');

    for (const [kind, marker] of [
      ['attention', 'i2-waiting-breathe'],
      ['working', 'i2-running-arc'],
      ['todo', 'i2-badge-dashed'],
      ['queued', 'i2-badge-dashed'],
      ['ring', 'i2-badge-dashed'],
      ['failed', 'M5.6 5.6 10.4 10.4M10.4 5.6 5.6 10.4'],
      ['done', 'M5.1 8.2 7.1 10.2 10.9 6'],
    ] as const) {
      const html = renderToStaticMarkup(createElement(StatusGlyph, { kind, label: kind }));
      expect(html, kind).toContain('viewBox="0 0 16 16"');
      expect(html, kind).toContain('rx="4"');
      expect(html, kind).toContain(marker);
    }
  });

  test('3B machine icons cover all 9 product call sites and retire runner-online-dot', () => {
    const machinesPanel = readWeb('src/board/machines-panel.tsx');
    expect(machinesPanel).not.toContain('runner-online-dot');
    expect(machinesPanel).toContain('<MachineIcon');

    for (const rel of [
      'src/board/machines-panel.tsx',
      'src/resources/machine-row.tsx',
      'src/components/accounts/account-parts.tsx',
      'src/board/desktop-setup.tsx',
      'src/tray/tray-page.tsx',
      'src/overlay/mention-inline.tsx',
      'src/pages/project-new-page.tsx',
      'src/pages/project-settings-page.tsx',
      'src/chief/chief-message-rows.tsx',
      'src/detail/segments.tsx',
    ]) {
      const content = readWeb(rel);
      expect(content, rel).toMatch(/Machine(?:Name|Icon)\b/);
    }
  });
});
