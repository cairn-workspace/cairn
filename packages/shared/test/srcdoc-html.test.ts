import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  buildPreviewSandboxShim,
  buildPreviewThemeSyncPayload,
  DEFAULT_DARK_PREVIEW_TOKENS,
  DEFAULT_LIGHT_PREVIEW_TOKENS,
  designSrcdoc,
  FRAME_SANDBOX,
  injectBeforeBodyEnd,
  PREVIEW_OPEN_LINK_TYPE,
  PREVIEW_THEME_SYNC_TYPE,
  safePreviewOpenLinkUrl,
  withPreviewCsp,
} from '../src/ui-tokens/srcdoc-html.js';

const META_OPEN = '<meta http-equiv="Content-Security-Policy"';

function withoutMeta(html: string): string {
  const out = withPreviewCsp(html);
  const at = out.indexOf(META_OPEN);
  const end = out.indexOf('>', at);
  return out.slice(0, at) + out.slice(end + 1);
}

describe('withPreviewCsp', () => {
  it('places CSP meta ahead of untrusted payloads attempting fake head tag bypasses', () => {
    const attacks = [
      '<!-- <head> --><html><head></head><body><script>1</script></body></html>',
      '<html data-x="<head>"><head></head><body><script>1</script></body></html>',
      '<script>var s="<head>";</script><html><head></head><body><script>1</script></body></html>',
      '<meta http-equiv="Content-Security-Policy" content="default-src *"><script>alert(1)</script>',
      '\uFEFF   <!DOCTYPE HTML><html><body><img src="https://evil.example/track"></body></html>',
    ];
    for (const html of attacks) {
      const out = withPreviewCsp(html);
      const meta = out.indexOf(META_OPEN);
      expect(meta).toBeGreaterThanOrEqual(0);
      const before = out.slice(0, meta);
      expect(before.replace(/^\uFEFF/, '').replace(/^\s*<!doctype[^>]*>/i, '')).toBe('');
    }
  });

  it('inserts only the CSP meta without altering document content', () => {
    const samples = [
      '<!doctype html><html><head><title>t</title></head><body><p>hello</p></body></html>',
      '<div>fragment</div>',
      '\uFEFF<!doctype html><html><body>bom</body></html>',
    ];
    for (const html of samples) {
      expect(withoutMeta(html)).toBe(html);
    }
  });

  it('enforces the locked-down preview CSP policy directives', () => {
    expect(withPreviewCsp('<div>x</div>')).toContain(
      "default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src data:; script-src 'unsafe-inline'",
    );
  });
});

describe('injectBeforeBodyEnd & designSrcdoc', () => {
  it('injects payload before the final closing body tag even with untrusted inline body strings', () => {
    const html = '<html><body><script>var s = "</body>";</script><p>ok</p></body></html>';
    const out = injectBeforeBodyEnd(html, '<marker/>');
    expect(out).toBe(
      '<html><body><script>var s = "</body>";</script><p>ok</p><marker/></body></html>',
    );
  });

  it('appends payload when no closing body tag exists', () => {
    expect(injectBeforeBodyEnd('<div>bare</div>', '<marker/>')).toBe('<div>bare</div><marker/>');
  });

  it('wraps untrusted HTML with sandbox shim, containment, bridges, and theme sync', () => {
    expect(FRAME_SANDBOX).toBe('allow-scripts allow-forms allow-downloads');
    const base = '<!doctype html><html><body><div class="card">Demo</div></body></html>';
    const out = designSrcdoc(withPreviewCsp(base), {
      theme: 'dark',
      tokens: DEFAULT_DARK_PREVIEW_TOKENS,
    });
    expect(out).toContain(META_OPEN);
    expect(out).toContain('data-cairn-theme-tokens');
    expect(out).toContain('data-cairn-theme-sync');
    expect(out).toContain('data-od-sandbox-shim');
    expect(out).toContain('data-cairn-preview-containment');
    expect(out).toContain('data-od-comment-bridge');
    expect(out).toContain('data-od-snapshot-bridge');
    expect(out).toContain(PREVIEW_THEME_SYNC_TYPE);

    const lightPayload = buildPreviewThemeSyncPayload({
      theme: 'light',
      tokens: DEFAULT_LIGHT_PREVIEW_TOKENS,
    });
    expect(lightPayload).toContain('--cairn-theme:light');
    expect(lightPayload).toContain('color-scheme:light');
    expect(buildPreviewSandboxShim()).toContain('od:preview-open-link');
  });
});

function extractScriptBody(html: string, marker: string): string {
  const open = `<script ${marker}>`;
  const start = html.indexOf(open);
  if (start < 0) throw new Error(`missing script ${marker}`);
  const end = html.indexOf('</script>', start + open.length);
  if (end < 0) throw new Error(`unterminated script ${marker}`);
  return html.slice(start + open.length, end);
}

describe('safePreviewOpenLinkUrl', () => {
  it('allows http, https, and mailto URLs and rejects unsafe or invalid inputs', () => {
    expect(PREVIEW_OPEN_LINK_TYPE).toBe('od:preview-open-link');
    expect(safePreviewOpenLinkUrl('http://example.com/a')).toBe('http://example.com/a');
    expect(safePreviewOpenLinkUrl('https://example.com/b?q=1')).toBe('https://example.com/b?q=1');
    expect(safePreviewOpenLinkUrl('mailto:team@example.com')).toBe('mailto:team@example.com');
    expect(safePreviewOpenLinkUrl('javascript:alert(1)')).toBeNull();
    expect(safePreviewOpenLinkUrl('data:text/html,hi')).toBeNull();
    expect(safePreviewOpenLinkUrl('file:///etc/passwd')).toBeNull();
    expect(safePreviewOpenLinkUrl('')).toBeNull();
    expect(safePreviewOpenLinkUrl('   ')).toBeNull();
    expect(safePreviewOpenLinkUrl('not-a-url')).toBeNull();
    expect(safePreviewOpenLinkUrl(null)).toBeNull();
    expect(safePreviewOpenLinkUrl(123)).toBeNull();
  });
});

describe('inline preview scripts runtime behavior', () => {
  it('executes theme sync script and applies only valid cairn theme messages', () => {
    const lightPayload = buildPreviewThemeSyncPayload({
      theme: 'light',
      tokens: DEFAULT_LIGHT_PREVIEW_TOKENS,
    });
    expect(lightPayload).toContain(`'data-cairn-theme', "light"`);

    const payload = buildPreviewThemeSyncPayload({
      theme: 'dark',
      tokens: DEFAULT_DARK_PREVIEW_TOKENS,
    });
    expect(payload).toContain(`'data-cairn-theme', "dark"`);

    const script = extractScriptBody(payload, 'data-cairn-theme-sync');
    const attrs = new Map<string, string>();
    const props = new Map<string, string>();
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const root = {
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      style: { colorScheme: '', setProperty: (k: string, v: string) => props.set(k, v) },
    };
    const fakeWindow = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };
    vm.runInNewContext(script, { window: fakeWindow, document: { documentElement: root } });
    expect(attrs.get('data-cairn-theme')).toBe('dark');
    const onMessage = listeners.get('message')?.[0];
    onMessage?.(null);
    onMessage?.({ data: 'not-an-object' });
    onMessage?.({ data: { type: 'other:event', theme: 'light' } });
    expect(attrs.get('data-cairn-theme')).toBe('dark');
    expect(props.size).toBe(0);

    onMessage?.({
      data: {
        type: PREVIEW_THEME_SYNC_TYPE,
        theme: 'light',
        tokens: { '--cairn-bg': '#ffffff', '--ignored-token': '#000000' },
      },
    });
    expect(attrs.get('data-cairn-theme')).toBe('light');
    expect(root.style.colorScheme).toBe('light');
    expect(props.get('--cairn-theme')).toBe('light');
    expect(props.get('--cairn-bg')).toBe('#ffffff');
    expect(props.has('--ignored-token')).toBe(false);

    onMessage?.({ data: { type: PREVIEW_THEME_SYNC_TYPE, theme: 'dark', tokens: 'bad' } });
    expect(attrs.get('data-cairn-theme')).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
  });

  it('executes sandbox shim to polyfill throwing storage while preserving working storage', () => {
    const script = extractScriptBody(buildPreviewSandboxShim(), 'data-od-sandbox-shim');
    const existingSession = { getItem: () => 'existing', length: 1 };
    const fakeWindow: Record<string, unknown> = {
      sessionStorage: existingSession,
      history: { pushState: () => {}, replaceState: () => {} },
      parent: { postMessage: () => {} },
    };
    Object.defineProperty(fakeWindow, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    vm.runInNewContext(script, {
      window: fakeWindow,
      document: { addEventListener: () => {} },
      console: { debug: () => {} },
      WeakMap,
      URL,
    });
    expect(fakeWindow.sessionStorage).toBe(existingSession);
    const ls = fakeWindow.localStorage as {
      getItem: (k: string) => string | null;
      setItem: (k: string, v: string) => void;
      removeItem: (k: string) => void;
      clear: () => void;
      key: (i: number) => string | null;
      length: number;
    };
    expect(ls.length).toBe(0);
    expect(ls.key(0)).toBeNull();
    ls.setItem('alpha', '1');
    expect(ls.getItem('alpha')).toBe('1');
    expect(ls.key(0)).toBe('alpha');
    expect(ls.key(1)).toBeNull();
    expect(ls.length).toBe(1);
    ls.removeItem('alpha');
    expect(ls.getItem('alpha')).toBeNull();
    ls.setItem('beta', '2');
    ls.clear();
    expect(ls.length).toBe(0);
  });
});
