import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { UrlBox } from '../src/components/accounts/account-url-box.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { openExternalUrl, safeExternalHref } from '../src/lib/open-external.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

const UNSAFE = [
  'javascript:alert(document.cookie)',
  'data:text/html,<script>alert(1)</script>',
  'file:///etc/passwd',
  'http://claude.ai/oauth/authorize?x=1',
];

describe('openExternalUrl', () => {
  test.each(UNSAFE)('never reaches window.open for %s', (url) => {
    const open = vi.fn();
    vi.stubGlobal('window', { open });
    expect(openExternalUrl(url)).toBe(false);
    expect(openExternalUrl(url, 'claude')).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  test('opens a valid https URL without an opener', () => {
    const open = vi.fn();
    vi.stubGlobal('window', { open });
    expect(openExternalUrl('https://claude.ai/oauth/authorize?x=1', 'claude')).toBe(true);
    expect(open).toHaveBeenCalledWith(
      'https://claude.ai/oauth/authorize?x=1',
      '_blank',
      'noopener,noreferrer',
    );
  });

  test('in the desktop app a sign-in link goes to the default browser, not window.open', () => {
    const open = vi.fn();
    const invoke = vi.fn(() => Promise.resolve());
    vi.stubGlobal('window', { open, __TAURI_INTERNALS__: { invoke } });
    expect(openExternalUrl('https://antigravity.google/auth?x=1', 'antigravity')).toBe(true);
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://antigravity.google/auth?x=1',
    });
    expect(open).not.toHaveBeenCalled();
  });

  test('a known vendor cannot open another vendor host', () => {
    const open = vi.fn();
    vi.stubGlobal('window', { open });
    expect(openExternalUrl('https://evil.example/oauth/authorize', 'claude')).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('safeExternalHref', () => {
  test('anchors get no href unless the URL is https', () => {
    expect(safeExternalHref('javascript:alert(1)')).toBeUndefined();
    expect(safeExternalHref(null)).toBeUndefined();
    expect(safeExternalHref('https://github.com/o/r/pull/1')).toBe('https://github.com/o/r/pull/1');
  });
});

describe('UrlBox', () => {
  const render = (url: string) =>
    renderToStaticMarkup(
      createElement(I18nProvider, null, createElement(UrlBox, { url, vendor: 'claude' })),
    );

  test('shows a vendor sign-in link with its open button', () => {
    const html = render('https://claude.ai/oauth/authorize?x=1');
    expect(html).toContain('account-login-open');
    expect(html).toContain('https://claude.ai/oauth/authorize?x=1');
  });

  test('renders nothing for a javascript: URL', () => {
    expect(render('javascript:alert(1)')).toBe('');
  });
});
