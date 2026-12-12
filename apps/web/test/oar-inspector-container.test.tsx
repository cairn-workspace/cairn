import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { createElement, lazy } from 'react';
import type { ReactElement } from 'react';
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  OAR_INSPECTOR_TAB_ORDER,
  OarInspectorContainer,
  type OarInspectorContainerProps,
  type OarInspectorTabId,
} from '../src/oar/inspector-container.js';
import { scanFile } from './i18n-scan.js';

const SRC = resolve(import.meta.dirname, '../src');
const SOURCE_PATH = resolve(import.meta.dirname, '../src/oar/inspector-container.tsx');

function render(props: Partial<OarInspectorContainerProps> = {}): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'en',
      children: createElement(OarInspectorContainer, props),
    }),
  );
}

function renderStream(element: ReactElement): Promise<string> {
  return new Promise((resolveHtml, reject) => {
    let html = '';
    const sink = new PassThrough();
    sink.on('data', (chunk: Buffer) => {
      html += chunk.toString();
    });
    sink.on('end', () => resolveHtml(html));
    const stream = renderToPipeableStream(
      createElement(I18nProvider, { initialLocale: 'en', children: element }),
      {
        onAllReady() {
          stream.pipe(sink);
        },
        onError(error) {
          reject(error);
        },
      },
    );
  });
}

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

function tagOf(html: string, needle: string): string {
  const at = html.indexOf(needle);
  if (at < 0) return '';
  const start = html.lastIndexOf('<', at);
  const end = html.indexOf('>', at);
  return html.slice(start, end + 1);
}

const pending: Promise<{ default: () => ReactElement }> = new Promise(() => {});
const NeverResolves = lazy(() => pending);

const DEFAULT_TABS = {
  diff: 'Diff & files',
  preview: 'Preview',
  shell: 'Shell',
  viewport: 'Viewport',
} as const;

/** The default lazy panel each tab mounts when no caller slot is supplied. */
const DEFAULT_PANEL_TESTID: Record<OarInspectorTabId, string> = {
  diff: 'oar-inspector-diff-panel',
  preview: 'oar-inspector-preview-panel',
  shell: 'oar-inspector-shell-panel',
  viewport: 'oar-inspector-viewport-panel',
};

function slotsWithMarkers(calls: Record<OarInspectorTabId, number>) {
  return Object.fromEntries(
    OAR_INSPECTOR_TAB_ORDER.map((tab) => [
      tab,
      () => {
        calls[tab] += 1;
        return createElement('p', { 'data-testid': `marker-${tab}` }, tab);
      },
    ]),
  ) as NonNullable<OarInspectorContainerProps['slots']>;
}

describe('OarInspectorContainer four-tab tablist', () => {
  test('renders all four tabs in order with the tablist and active panel roles', () => {
    const html = render({ defaultTab: 'diff' });

    expect(html).toContain('data-testid="oar-inspector"');
    expect(html).toContain('role="tablist"');
    expect(count(html, 'role="tab"')).toBe(4);
    expect(count(html, 'role="tabpanel"')).toBe(1);

    let cursor = -1;
    for (const tab of OAR_INSPECTOR_TAB_ORDER) {
      const at = html.indexOf(`data-testid="oar-inspector-tab-${tab}"`);
      expect(at).toBeGreaterThan(cursor);
      cursor = at;
    }
  });

  test('marks only the active tab selected and keeps every tab a native button', () => {
    const html = render({ defaultTab: 'viewport' });

    expect(count(html, 'aria-selected="true"')).toBe(1);
    for (const tab of OAR_INSPECTOR_TAB_ORDER) {
      const tag = tagOf(html, `data-testid="oar-inspector-tab-${tab}"`);
      expect(tag).toContain('<button');
      expect(tag).toContain('type="button"');
      expect(tag).toContain('role="tab"');
      expect(tag).toContain(`aria-selected="${tab === 'viewport' ? 'true' : 'false'}"`);
    }

    expect(html).toContain('aria-label="Inspector"');
    expect(html).toContain('data-testid="oar-inspector-panel-viewport"');
    expect(html).not.toContain('data-testid="oar-inspector-panel-diff"');
  });

  test('keeps every tab at a 44px touch target under a coarse pointer', () => {
    const html = render();

    for (const tab of OAR_INSPECTOR_TAB_ORDER) {
      expect(tagOf(html, `data-testid="oar-inspector-tab-${tab}"`)).toContain(
        'pointer-coarse:h-11',
      );
    }
  });

  test('honours the controlled tab over the default tab', () => {
    const html = render({ activeTab: 'preview', defaultTab: 'shell' });

    expect(tagOf(html, 'data-testid="oar-inspector-tab-preview"')).toContain('aria-selected="true"');
    expect(tagOf(html, 'data-testid="oar-inspector-tab-shell"')).toContain(
      'aria-selected="false"',
    );
    expect(html).toContain('data-active-tab="preview"');
  });

  test('shows exactly the active tab panel when switching across all four tabs', () => {
    for (const tab of OAR_INSPECTOR_TAB_ORDER) {
      const html = render({ activeTab: tab });

      expect(html).toContain(`data-active-tab="${tab}"`);
      expect(html).toContain(`data-testid="oar-inspector-panel-${tab}"`);
      expect(count(html, 'role="tabpanel"')).toBe(1);
      expect(tagOf(html, `data-testid="oar-inspector-tab-${tab}"`)).toContain(
        'aria-selected="true"',
      );
      for (const other of OAR_INSPECTOR_TAB_ORDER) {
        if (other === tab) continue;
        expect(tagOf(html, `data-testid="oar-inspector-tab-${other}"`)).toContain(
          'aria-selected="false"',
        );
        expect(html).not.toContain(`data-testid="oar-inspector-panel-${other}"`);
      }
    }
  });
});

describe('OarInspectorContainer instant, per-tab switching', () => {
  test('every tab renders its own slot when opened', () => {
    for (const tab of OAR_INSPECTOR_TAB_ORDER) {
      const calls = Object.fromEntries(
        OAR_INSPECTOR_TAB_ORDER.map((id) => [id, 0]),
      ) as Record<OarInspectorTabId, number>;
      const html = render({ defaultTab: tab, slots: slotsWithMarkers(calls) });

      expect(html).toContain(`data-testid="marker-${tab}"`);
      expect(calls[tab]).toBe(1);
      for (const other of OAR_INSPECTOR_TAB_ORDER) {
        if (other === tab) continue;
        expect(html).not.toContain(`data-testid="marker-${other}"`);
      }
    }
  });

  test('never runs a hidden tab renderer, so switching has no work to fetch', () => {
    const calls = Object.fromEntries(
      OAR_INSPECTOR_TAB_ORDER.map((id) => [id, 0]),
    ) as Record<OarInspectorTabId, number>;
    render({ defaultTab: 'shell', slots: slotsWithMarkers(calls) });

    const ran = OAR_INSPECTOR_TAB_ORDER.filter((tab) => calls[tab] > 0);
    expect(ran).toEqual(['shell']);
  });

  test('keeps the tablist and every tab painted while a lazy panel is pending', () => {
    const html = render({
      defaultTab: 'diff',
      slots: { diff: createElement(NeverResolves) },
    });

    expect(html).toContain('role="tablist"');
    expect(count(html, 'role="tab"')).toBe(4);
    expect(html).toContain('data-testid="oar-inspector-panel-loading"');
    expect(html).toContain('Loading panel');

    const panelAt = html.indexOf('data-testid="oar-inspector-panel-diff"');
    const fallbackAt = html.indexOf('data-testid="oar-inspector-panel-loading"');
    expect(panelAt).toBeGreaterThan(-1);
    expect(fallbackAt).toBeGreaterThan(panelAt);
  });

  test('renders a resolved lazy slot inside the same tab panel', async () => {
    const LazyReady = lazy(async () => ({
      default: () => createElement('p', { 'data-testid': 'marker-ready' }, 'ready'),
    }));
    const html = await renderStream(
      createElement(OarInspectorContainer, {
        defaultTab: 'diff',
        slots: { diff: createElement(LazyReady) },
      }),
    );

    expect(html).toContain('data-testid="marker-ready"');
    expect(html).toContain('data-testid="oar-inspector-panel-diff"');
  });
});

describe('OarInspectorContainer default lazy diff panel', () => {
  test('defaults the diff tab to the lazily imported diff panel', async () => {
    const pendingHtml = render({ defaultTab: 'diff' });
    expect(pendingHtml).toContain('data-testid="oar-inspector-panel-diff"');
    expect(pendingHtml).toContain('data-testid="oar-inspector-panel-loading"');
    expect(pendingHtml).not.toContain('data-testid="oar-inspector-diff-panel"');

    const readyHtml = await renderStream(
      createElement(OarInspectorContainer, { defaultTab: 'diff' }),
    );
    expect(readyHtml).toContain('data-testid="oar-inspector-diff-panel"');
    expect(readyHtml).toContain('No changed files');
  });

  test('passes diffPanelProps through to the default diff panel', async () => {
    const html = await renderStream(
      createElement(OarInspectorContainer, {
        defaultTab: 'diff',
        diffPanelProps: {
          files: [
            { path: 'src/lazy.ts', status: 'modified', additions: 2, deletions: 1, hunks: [] },
          ],
        },
      }),
    );

    expect(html).toContain('src/lazy.ts');
    expect(html).toContain('1 files');
  });
});

describe('OarInspectorContainer default lazy panels for every tab', () => {
  test('mounts each tab default lazy panel cleanly', async () => {
    for (const tab of OAR_INSPECTOR_TAB_ORDER) {
      const html = await renderStream(createElement(OarInspectorContainer, { defaultTab: tab }));

      expect(html).toContain(`data-testid="${DEFAULT_PANEL_TESTID[tab]}"`);
      expect(html).toContain(`data-testid="oar-inspector-panel-${tab}"`);
    }
  });

  test('a caller slot still overrides the default lazy panel', () => {
    const html = render({
      defaultTab: 'preview',
      slots: { preview: createElement('p', { 'data-testid': 'slot-marker' }, 'override') },
    });

    expect(html).toContain('data-testid="slot-marker"');
    expect(html).not.toContain('data-testid="oar-inspector-preview-panel"');
  });

  test('passes previewPanelProps through to the default preview panel', async () => {
    const html = await renderStream(
      createElement(OarInspectorContainer, {
        defaultTab: 'preview',
        previewPanelProps: {
          versions: [
            {
              id: 'v1',
              label: 'v1',
              kind: 'html',
              html: '<p>preview-marker</p>',
            },
          ],
        },
      }),
    );

    expect(html).toContain('data-testid="oar-inspector-preview-panel"');
    expect(html).toContain('preview-marker');
  });

  test('passes shellPanelProps through to the default shell panel', async () => {
    const html = await renderStream(
      createElement(OarInspectorContainer, {
        defaultTab: 'shell',
        shellPanelProps: {
          runners: [{ id: 'r1', label: 'Mac mini' }],
          state: 'connected',
          defaultOpen: true,
        },
      }),
    );

    expect(html).toContain('data-testid="oar-inspector-shell-panel"');
    expect(html).toContain('Mac mini');
  });

  test('passes viewportPanelProps through to the default viewport panel', async () => {
    const html = await renderStream(
      createElement(OarInspectorContainer, {
        defaultTab: 'viewport',
        viewportPanelProps: {
          viewport: {
            kind: 'browser',
            width: 1280,
            height: 720,
            imageUrl: 'data:image/jpeg;base64,AAAA',
          },
        },
      }),
    );

    expect(html).toContain('data-testid="oar-inspector-viewport-panel"');
    expect(html).toContain('data-testid="oar-viewport-frame"');
  });
});

describe('OarInspectorContainer caller labels', () => {
  test('uses caller labels for the tablist, tabs and loading line', () => {
    const html = render({
      defaultTab: 'shell',
      slots: { shell: createElement(NeverResolves) },
      labels: {
        tablist: '检查器',
        loading: '正在加载',
        tabs: { ...DEFAULT_TABS, shell: '手动终端' },
      },
    });

    expect(html).toContain('aria-label="检查器"');
    expect(html).toContain('>手动终端<');
    expect(html).toContain('正在加载');
  });
});

describe('i18n-coverage and unslop-signs compatibility', () => {
  test('the container source carries no CJK or untranslated Latin UI literal', () => {
    expect(scanFile(SOURCE_PATH, SRC, false, true)).toEqual([]);
  });

  test('the container source carries none of the unslop class signs', () => {
    const source = readFileSync(SOURCE_PATH, 'utf8');
    for (const pattern of [
      /transition-all/,
      /\buppercase\b/,
      /tracking-(?!normal)/,
      /font-(extrabold|black)\b/,
      /\bitalic\b/,
      /animate-(ping|bounce|pulse)\b/,
      /bg-clip-text/,
      /drop-shadow/,
      /bg-gradient-/,
    ]) {
      expect(source).not.toMatch(pattern);
    }
  });
});

describe('OarInspectorContainer has no memory or tasks tab', () => {
  test('opens on the diff tab and renders no tasks or memory tab or panel', () => {
    const html = render();

    expect(html).toContain('data-active-tab="diff"');
    expect(html).not.toContain('oar-inspector-tab-tasks');
    expect(html).not.toContain('oar-inspector-tab-memory');
    expect(html).not.toContain('oar-inspector-memory-tasks-panel');
  });
});
