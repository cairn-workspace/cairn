import { artifactScopeOf } from '@cairn/shared';
import { pagePreviewSrcdoc } from '../src/board/artifact/page-artifact.js';
import { describe, expect, it } from 'vitest';
import { withPreviewCsp } from '../src/board/artifact/srcdoc.js';

const META_OPEN = '<meta http-equiv="Content-Security-Policy"';

function insertPosition(html: string): number {
  return withPreviewCsp(html).indexOf(META_OPEN);
}

function withoutMeta(html: string): string {
  const out = withPreviewCsp(html);
  const at = out.indexOf(META_OPEN);
  const end = out.indexOf('>', at);
  return out.slice(0, at) + out.slice(end + 1);
}

describe('withPreviewCsp', () => {
  it('puts the CSP meta before document content a fake head tag would otherwise defeat', () => {
    const attacks = [
      '<!-- <head> --><html><head></head><body><script>1</script></body></html>',
      '<html data-x="<head>"><head></head><body><script>1</script></body></html>',
      '<script>var s="<head>";</script><html><head></head><body><script>1</script></body></html>',
    ];
    for (const html of attacks) {
      const out = withPreviewCsp(html);
      const meta = out.indexOf(META_OPEN);
      expect(meta, `meta missing in ${out.slice(0, 80)}`).toBeGreaterThanOrEqual(0);
      const before = out.slice(0, meta);
      expect(before.replace(/^\uFEFF/, '').replace(/^\s*<!doctype[^>]*>/i, '')).toBe('');
    }
  });

  it('keeps a leading doctype ahead of the meta', () => {
    const html = '<!doctype html><html><head><title>t</title></head><body>x</body></html>';
    const out = withPreviewCsp(html);
    expect(out.startsWith('<!doctype html>')).toBe(true);
    expect(out.indexOf('<!doctype html>')).toBeLessThan(insertPosition(html));
  });

  it('prepends the meta for a fragment without html or head tags', () => {
    expect(withPreviewCsp('<div>hello</div>').startsWith(META_OPEN)).toBe(true);
  });

  it('only inserts the meta and never rewrites the document itself', () => {
    const samples = [
      '<!doctype html><html><head><title>t</title></head><body><p>hello</p></body></html>',
      '<div>fragment</div>',
      '<!-- <head> --><html><head></head><body>x</body></html>',
      '\uFEFF<!doctype html><html><body>bom</body></html>',
    ];
    for (const html of samples) {
      expect(withoutMeta(html)).toBe(html);
    }
  });

  it('keeps the policy text itself unchanged', () => {
    expect(withPreviewCsp('<div>x</div>')).toContain(
      "default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; script-src 'unsafe-inline'",
    );
  });
});

describe('pagePreviewSrcdoc & artifactScopeOf', () => {
  it('wraps both regular HTML pages and slide decks with preview CSP', () => {
    const page = pagePreviewSrcdoc('<!doctype html><html><body><h1>Hi</h1></body></html>', false);
    const deck = pagePreviewSrcdoc(
      '<!doctype html><html data-slides><body><section class="slide"><h1>S1</h1></section></body></html>',
      true,
    );
    expect(page).toContain(META_OPEN);
    expect(deck).toContain(META_OPEN);
    expect(deck).toContain('--cairn-slide-scale');
  });

  it('prefers thread scopeKey when todoId is empty', () => {
    expect(artifactScopeOf({ todoId: '', scopeKey: 'thread:th-1' })).toBe('thread:th-1');
    expect(artifactScopeOf({ todoId: 'todo-1', scopeKey: undefined })).toBe('todo-1');
  });
});

import {
  readHostPreviewTheme,
} from '../src/board/artifact/srcdoc.js';
import {
  buildPreviewThemeSyncPayload,
  designSrcdoc,
  PREVIEW_THEME_SYNC_TYPE,
} from '../src/board/artifact/srcdoc-html.js';

describe('Native Token Sync in srcdoc', () => {
  it('injects Cairn CSS tokens and postMessage theme-sync listener without mutating withPreviewCsp', () => {
    const base = '<!doctype html><html><body><div class="card">Demo</div></body></html>';
    const theme = readHostPreviewTheme(undefined);
    expect(theme.theme).toBe('dark');
    expect(theme.tokens['--cairn-canvas']).toBe('#121212');

    const out = designSrcdoc(withPreviewCsp(base), theme);
    expect(out).toContain('data-cairn-theme-tokens');
    expect(out).toContain('data-cairn-theme-sync');
    expect(out).toContain('--cairn-canvas:#121212');
    expect(out).toContain('--cairn-fg:#ededec');
    expect(out).toContain('--cairn-primary:#1c63c7');
    expect(out).toContain(PREVIEW_THEME_SYNC_TYPE);
    expect(out).toContain(
      "default-src 'none'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; script-src 'unsafe-inline'",
    );

    const lightPayload = buildPreviewThemeSyncPayload({
      theme: 'light',
      tokens: { '--cairn-canvas': '#f4f4f1', '--cairn-fg': '#1a1a18' },
    });
    expect(lightPayload).toContain('--cairn-theme:light');
    expect(lightPayload).toContain('color-scheme:light');
    expect(lightPayload).toContain("setAttribute('data-cairn-theme', \"light\")");
  });
});
