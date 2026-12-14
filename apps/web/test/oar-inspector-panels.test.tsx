import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { EN } from '../src/i18n/en.js';
import OarInspectorPreviewPanel, {
  findExternalResources,
  type OarArtifactVersion,
  type OarHtmlArtifactVersion,
  type OarInspectorPreviewPanelProps,
  type OarTsxArtifactVersion,
  PREVIEW_SANDBOX,
  previewSrcdocFor,
} from '../src/oar/inspector-preview-panel.js';
import {
  ManualShellController,
  OarInspectorShellPanel,
  type OarInspectorShellPanelProps,
  type OarShellRunner,
  type OarTerminalAdapter,
} from '../src/oar/inspector-shell-panel.js';
import { scanFile } from './i18n-scan.js';

const SRC = resolve(import.meta.dirname, '../src');

const HTML_V1: OarHtmlArtifactVersion = {
  id: 'v1',
  label: 'v1',
  kind: 'html',
  html: '<!doctype html><html><body><p>first-marker</p></body></html>',
};

const HTML_V2: OarHtmlArtifactVersion = {
  id: 'v2',
  label: 'v2',
  kind: 'html',
  html: '<div>second-marker</div>',
};

const TSX_COMPILED: OarTsxArtifactVersion = {
  id: 'tsx-1',
  label: 'tsx v1',
  kind: 'tsx',
  source: 'export default function App() { return <p>tsx-marker</p>; }',
  compiledHtml: '<div>tsx-compiled-marker</div>',
};

const TSX_UNCOMPILED: OarTsxArtifactVersion = {
  id: 'tsx-2',
  label: 'tsx v2',
  kind: 'tsx',
  source: 'export default function App() { return <p>tsx-source-marker</p>; }',
  compiledHtml: null,
};

function renderPreview(props: Partial<OarInspectorPreviewPanelProps> = {}): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'en',
      children: createElement(OarInspectorPreviewPanel, { versions: [], ...props }),
    }),
  );
}

function renderShell(props: Partial<OarInspectorShellPanelProps> = {}): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'en',
      children: createElement(OarInspectorShellPanel, { runners: [], ...props }),
    }),
  );
}

function count(html: string, testId: string): number {
  return html.split(`data-testid="${testId}"`).length - 1;
}

function tagOf(html: string, needle: string): string {
  const at = html.indexOf(needle);
  if (at < 0) return '';
  const start = html.lastIndexOf('<', at);
  const end = html.indexOf('>', at);
  return html.slice(start, end + 1);
}

function textOf(html: string, testId: string): string {
  const match = new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`).exec(html);
  return match?.[1] ?? '';
}

describe('OarInspectorPreviewPanel sandbox and CSP enforcement', () => {
  test('renders the strict sandbox and a CSP-guarded srcdoc', () => {
    const html = renderPreview({ versions: [HTML_V1] });
    const frame = tagOf(html, 'data-testid="oar-preview-frame"');

    expect(frame).toContain(`sandbox="${PREVIEW_SANDBOX}"`);
    expect(frame).toContain('sandbox="allow-scripts allow-forms allow-downloads"');
    expect(frame).not.toContain('allow-same-origin');

    const srcdoc = previewSrcdocFor(HTML_V1);
    expect(srcdoc).not.toBeNull();
    expect(srcdoc).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(srcdoc).toContain("default-src 'none'");
    expect(srcdoc).toContain("script-src 'unsafe-inline'");
    expect(srcdoc).toContain("base-uri 'none'");
    expect(srcdoc).toContain('first-marker');
  });

  test('reuses withPreviewCsp placement: doctype first, then the meta', () => {
    const srcdoc = previewSrcdocFor(HTML_V1) ?? '';
    expect(srcdoc.startsWith('<!doctype html>')).toBe(true);
    expect(srcdoc.indexOf('<!doctype html>')).toBeLessThan(
      srcdoc.indexOf('<meta http-equiv="Content-Security-Policy"'),
    );
  });

  test('detects external CDN script, stylesheet and CSS url references', () => {
    const samples = [
      '<script src="https://cdn.jsdelivr.net/npm/left-pad@1.3.0/index.js"></script>',
      '<link rel="stylesheet" href="//unpkg.com/x.css">',
      '<style>.x { background: url(https://cdn.example.com/a.png); }</style>',
      "@import 'https://fonts.example.com/x.css';",
      '<img src="data:image/png;base64,AAAA">',
      '<script src="./local-bundle.js"></script>',
    ];
    const found = findExternalResources(samples.join('\n'));
    expect(found).toEqual([
      'https://cdn.jsdelivr.net/npm/left-pad@1.3.0/index.js',
      '//unpkg.com/x.css',
      'https://cdn.example.com/a.png',
      'https://fonts.example.com/x.css',
    ]);
  });

  test('blocks a version that references an external resource and renders no iframe', () => {
    const bad: OarHtmlArtifactVersion = {
      id: 'bad',
      label: 'bad',
      kind: 'html',
      html: '<script src="https://cdn.jsdelivr.net/npm/left-pad@1.3.0/index.js"></script>',
    };
    const html = renderPreview({ versions: [bad] });

    expect(html).toContain('data-testid="oar-preview-blocked"');
    expect(html).toContain('data-external-count="1"');
    expect(html).toContain('external resource and was not loaded');
    expect(count(html, 'oar-preview-frame')).toBe(0);
    expect(previewSrcdocFor(bad)).toBeNull();
  });
});

describe('OarInspectorPreviewPanel version selection', () => {
  test('defaults to the latest version and shows every switcher choice', () => {
    const html = renderPreview({ versions: [HTML_V1, HTML_V2] });

    expect(count(html, 'oar-preview-version')).toBe(2);
    expect(tagOf(html, 'data-version-id="v2"')).toContain('aria-pressed="true"');
    expect(tagOf(html, 'data-version-id="v1"')).toContain('aria-pressed="false"');
    expect(html).toContain('second-marker');
    expect(html).not.toContain('first-marker');
  });

  test('respects a controlled selected version', () => {
    const html = renderPreview({
      versions: [HTML_V1, HTML_V2],
      selectedVersionId: 'v1',
      onSelectVersion: () => {},
    });

    expect(tagOf(html, 'data-version-id="v1"')).toContain('aria-pressed="true"');
    expect(html).toContain('first-marker');
    expect(html).not.toContain('second-marker');
  });

  test('does not render an inert switcher for a single version', () => {
    const html = renderPreview({ versions: [HTML_V1] });
    expect(count(html, 'oar-preview-version')).toBe(0);
    expect(html).toContain('>v1<');
  });

  test('renders a compiled TSX version and refuses an uncompiled one', () => {
    const compiled = renderPreview({ versions: [TSX_COMPILED] });
    expect(compiled).toContain('data-kind="tsx"');
    expect(count(compiled, 'oar-preview-frame')).toBe(1);
    expect(compiled).toContain('tsx-compiled-marker');
    expect(compiled).not.toContain('tsx-source-marker');

    const raw = renderPreview({ versions: [TSX_UNCOMPILED] });
    expect(raw).toContain('data-testid="oar-preview-uncompiled"');
    expect(count(raw, 'oar-preview-frame')).toBe(0);
    expect(raw).not.toContain('tsx-source-marker');
  });
});

describe('OarInspectorPreviewPanel honest states', () => {
  test('shows an empty state with no versions', () => {
    const html = renderPreview({ versions: [] });
    expect(html).toContain('data-testid="oar-preview-empty"');
    expect(html).toContain('No deliverable versions');
    expect(count(html, 'oar-preview-frame')).toBe(0);
  });

  test('shows loading without rendering a frame', () => {
    const html = renderPreview({ versions: [HTML_V1], status: 'loading' });
    expect(html).toContain('data-testid="oar-preview-loading"');
    expect(html).toContain('Loading preview');
    expect(count(html, 'oar-preview-frame')).toBe(0);
  });

  test('shows an error with the provided plain sentence', () => {
    const html = renderPreview({
      versions: [HTML_V1],
      status: 'error',
      errorMessage: 'Preview worker stopped before producing output',
    });
    expect(html).toContain('data-testid="oar-preview-error"');
    expect(html).toContain('Could not load the preview');
    expect(textOf(html, 'oar-preview-error-message')).toBe(
      'Preview worker stopped before producing output',
    );
    expect(count(html, 'oar-preview-frame')).toBe(0);
  });

  test('says a missing selection instead of previewing the wrong version', () => {
    const html = renderPreview({ versions: [HTML_V1], selectedVersionId: 'missing' });
    expect(html).toContain('data-testid="oar-preview-no-version"');
    expect(count(html, 'oar-preview-frame')).toBe(0);
  });

  test('keeps ready/loading/error distinct in the markup', () => {
    for (const status of ['ready', 'loading', 'error'] as const) {
      const html = renderPreview({ versions: [HTML_V1], status });
      expect(html).toContain(`data-status="${status}"`);
    }
  });
});

class FakeAdapter implements OarTerminalAdapter {
  mounted: HTMLElement | null = null;
  disposals = 0;

  mount(container: HTMLElement): void {
    this.mounted = container;
  }

  dispose(): void {
    this.disposals += 1;
  }
}

const CONTAINER = {} as HTMLElement;
const THROW_LOADER = async (): Promise<OarTerminalAdapter> => {
  throw new Error('adapter module unavailable');
};

describe('ManualShellController mount and dispose', () => {
  test('mounts the adapter on a runner and disposes once on close', async () => {
    const seen: string[] = [];
    const controller = new ManualShellController({
      onStateChange: (state) => seen.push(state),
    });
    const adapter = new FakeAdapter();

    await controller.mount(CONTAINER, 'r1', async () => adapter);

    expect(controller.getState()).toBe('connected');
    expect(adapter.mounted).toBe(CONTAINER);
    expect(seen).toEqual(['connecting', 'connected']);

    controller.dispose();
    expect(controller.getState()).toBe('closed');
    expect(adapter.disposals).toBe(1);

    controller.dispose();
    expect(adapter.disposals).toBe(1);
    expect(seen).toEqual(['connecting', 'connected', 'closed']);
  });

  test('discards a late adapter when disposed during the lazy load', async () => {
    const loader: { resolve: ((adapter: OarTerminalAdapter) => void) | null } = { resolve: null };
    const pending = new Promise<OarTerminalAdapter>((resolve) => {
      loader.resolve = resolve;
    });
    const controller = new ManualShellController();
    const adapter = new FakeAdapter();

    const mounting = controller.mount(CONTAINER, 'r1', () => pending);
    controller.dispose();
    loader.resolve?.(adapter);
    await mounting;

    expect(adapter.mounted).toBeNull();
    expect(adapter.disposals).toBe(1);
    expect(controller.getState()).toBe('closed');
  });

  test('uses the fallback adapter when the primary loader fails', async () => {
    const controller = new ManualShellController();
    const fallback = new FakeAdapter();

    await controller.mount(CONTAINER, 'r1', THROW_LOADER, () => fallback);

    expect(controller.getState()).toBe('connected');
    expect(fallback.mounted).toBe(CONTAINER);
    expect(controller.getErrorReason()).toBeNull();
  });

  test('reports a load failure without a fallback and never mounts', async () => {
    const controller = new ManualShellController();
    await controller.mount(CONTAINER, 'r1', THROW_LOADER);

    expect(controller.getState()).toBe('error');
    expect(controller.getErrorReason()).toBe('load-failed');
  });

  test('reports a mount failure and disposes the adapter', async () => {
    const controller = new ManualShellController();
    const adapter = new FakeAdapter();
    adapter.mount = () => {
      throw new Error('container rejected');
    };

    await controller.mount(CONTAINER, 'r1', async () => adapter);

    expect(controller.getState()).toBe('error');
    expect(controller.getErrorReason()).toBe('mount-failed');
    expect(adapter.disposals).toBe(1);
  });

  test('does not load an adapter when no runner is selected', async () => {
    const controller = new ManualShellController();
    let loaded = false;
    await controller.mount(CONTAINER, '', async () => {
      loaded = true;
      return new FakeAdapter();
    });

    expect(loaded).toBe(false);
    expect(controller.getState()).toBe('closed');
  });
});

const RUNNERS: readonly OarShellRunner[] = [
  { id: 'r1', label: 'Mac mini' },
  { id: 'r2', label: 'tw-dev' },
];

describe('OarInspectorShellPanel manual shell states', () => {
  test('renders collapsed by default as an emergency terminal drawer', () => {
    const html = renderShell({ runners: RUNNERS, state: 'closed' });
    expect(html).toContain('data-open="false"');
    expect(html).toContain('data-testid="oar-shell-toggle"');
    expect(count(html, 'oar-shell-terminal-host')).toBe(0);
    expect(count(html, 'oar-shell-runner')).toBe(0);
  });

  test('renders a runner selector with the first runner active by default when expanded', () => {
    const html = renderShell({ runners: RUNNERS, state: 'connected', defaultOpen: true });

    expect(html).toContain('data-open="true"');
    expect(html).toContain('data-status="connected"');
    expect(count(html, 'oar-shell-runner')).toBe(2);
    expect(tagOf(html, 'data-runner-id="r1"')).toContain('aria-pressed="true"');
    expect(tagOf(html, 'data-runner-id="r2"')).toContain('aria-pressed="false"');
    expect(html).toContain('data-testid="oar-shell-terminal-host"');
  });

  test('respects a controlled runner selection', () => {
    const html = renderShell({ runners: RUNNERS, selectedRunnerId: 'r2', defaultOpen: true });
    expect(tagOf(html, 'data-runner-id="r2"')).toContain('aria-pressed="true"');
  });

  test('names each connection state honestly', () => {
    const expected = {
      connecting: 'Connecting',
      connected: 'Connected',
      closed: 'Closed',
      error: 'Cannot connect to the manual shell',
    } as const;
    for (const [state, text] of Object.entries(expected)) {
      const html = renderShell({
        runners: RUNNERS,
        state: state as keyof typeof expected,
        defaultOpen: true,
      });
      expect(html).toContain(`data-status="${state}"`);
      expect(textOf(html, 'oar-shell-status')).toBe(text);
    }
  });

  test('shows an empty state instead of a terminal when no runner exists', () => {
    const html = renderShell({ runners: [], defaultOpen: true });
    expect(html).toContain('data-testid="oar-shell-empty"');
    expect(html).toContain('No runners available');
    expect(count(html, 'oar-shell-terminal-host')).toBe(0);
    expect(count(html, 'oar-shell-runner')).toBe(0);
  });
});

describe('OarInspector panels are decoupled and scan clean', () => {
  const shellSource = readFileSync(join(SRC, 'oar/inspector-shell-panel.tsx'), 'utf8');
  const previewSource = readFileSync(join(SRC, 'oar/inspector-preview-panel.tsx'), 'utf8');

  test('the manual shell never touches an agent, session or stream state machine', () => {
    expect(shellSource).not.toMatch(/stream-(?:controller|view|model|client)/);
    expect(shellSource).not.toMatch(/coordinator-stream/);
    expect(shellSource).not.toMatch(/\bagent\b/i);
    expect(shellSource).not.toMatch(/\bsession\b/i);
  });

  test('neither panel bundles an external unpinned CDN reference', () => {
    for (const source of [shellSource, previewSource]) {
      expect(source).not.toMatch(/(?:src|href)\s*=\s*["']?(?:https?:)?\/\//);
      expect(source).not.toMatch(/\b(?:unpkg|jsdelivr|cdnjs)\b/i);
    }
  });

  test('both files pass the i18n scanner with no CJK or Latin bypass', () => {
    for (const rel of ['oar/inspector-preview-panel.tsx', 'oar/inspector-shell-panel.tsx']) {
      const found = scanFile(join(SRC, rel), SRC, true, true);
      const cjk = found.filter(
        (item) =>
          (item.kind === 'literal' || item.kind === 'template' || item.kind === 'jsx-text') &&
          !(item.text in EN),
      );
      const latin = found.filter((item) => item.kind.startsWith('latin'));
      expect(cjk).toEqual([]);
      expect(latin).toEqual([]);
    }
  });

  test('both files carry none of the unslop structural signs', () => {
    const banned: readonly (readonly [string, RegExp])[] = [
      ['uppercase', /(?:^|\s)uppercase(?:\s|$)|text-transform:\s*uppercase/],
      ['letter spacing', /\btracking-(?!normal(?![\w-]))[\w[\].-]+/],
      ['heavy weight', /font-(?:extrabold|black)|font-weight:\s*[89]\d\d/],
      ['italic chrome', /\bitalic\b|font-style:\s*italic/],
      ['transition all', /transition-all|transition(?:-property)?:\s*all/],
      ['state transform', /(?:hover|focus|focus-visible):-?(?:scale|translate|rotate)-/],
      ['gradient text', /bg-clip-text|background-clip:\s*text/],
      ['attention loop', /animate-(?:ping|bounce)/],
      ['sparkle icon', /\b(?:Sparkles?|WandSparkles|Wand2?)\b/],
      ['raw hex color', /#[0-9a-fA-F]{3,8}\b/],
    ];
    for (const source of [shellSource, previewSource]) {
      const offenders = banned.filter(([, pattern]) => pattern.test(source)).map(([name]) => name);
      expect(offenders).toEqual([]);
    }
  });
});
