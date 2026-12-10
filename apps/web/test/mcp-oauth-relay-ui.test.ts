import { extractRelayedCallbackQuery } from '@cairn/shared';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import { McpSignInDialog } from '../src/resources/mcp-connector-dialog.js';
import { isDirectOAuthOrigin } from '../src/resources/mcp-servers-page.js';

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DIALOG_BUTTON: 'dialog-btn',
  DialogShell: ({ children, footer }: { children: ReactNode; footer?: ReactNode }) =>
    createElement('div', { 'data-testid': 'mock-dialog' }, children, footer),
}));

describe('remote MCP OAuth relay UI helpers and dialog', () => {
  test('isDirectOAuthOrigin allows https and loopback origins and routes remote HTTP origins to relay', () => {
    expect(isDirectOAuthOrigin('https://cairn.example.com')).toBe(true);
    expect(isDirectOAuthOrigin('http://127.0.0.1:8787')).toBe(true);
    expect(isDirectOAuthOrigin('http://localhost:5173')).toBe(true);
    expect(isDirectOAuthOrigin('http://[::1]:8787')).toBe(true);
    expect(isDirectOAuthOrigin('http://100.64.0.5:8787')).toBe(false);
    expect(isDirectOAuthOrigin('http://tw-dev:8787')).toBe(false);
  });

  test('McpSignInDialog renders callback paste input and relay submit in relay mode and omits them in direct mode', () => {
    const relayHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(McpSignInDialog, {
          signIn: {
            name: 'Linear',
            host: 'auth.vendor.test',
            authorizationUrl: 'https://auth.vendor.test/authorize?state=st-1',
            relay: {
              flowId: '0123456789abcdef0123456789abcdef',
              expiresAt: Date.now() + 600_000,
              callback: { port: 8787, path: '/api/oauth/callback', state: 'st-1' },
            },
          },
          onLeave: () => {},
          onClose: () => {},
          onUseToken: () => {},
          onCompleteRelay: async () => {},
        }),
      }),
    );
    expect(relayHtml).toContain('mcp-relay-callback-input');
    expect(relayHtml).toContain('mcp-relay-submit');
    expect(relayHtml).toContain('mcp-relay-open');

    const directHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(McpSignInDialog, {
          signIn: {
            name: 'Linear',
            host: 'auth.vendor.test',
            authorizationUrl: 'https://auth.vendor.test/authorize?state=st-1',
          },
          onLeave: () => {},
          onClose: () => {},
          onUseToken: () => {},
        }),
      }),
    );
    expect(directHtml).not.toContain('mcp-relay-callback-input');
    expect(directHtml).toContain('auth.vendor.test');

    expect(
      extractRelayedCallbackQuery('https://evil.example/api/oauth/callback?code=c1&state=st-1', {
        port: 8787,
        path: '/api/oauth/callback',
        state: 'st-1',
      }),
    ).toEqual({ ok: false, reason: 'non_loopback_host' });
    expect(
      extractRelayedCallbackQuery(
        'http://127.0.0.1:8787/api/oauth/callback?code=oauth_code_1234&state=st-1',
        { port: 8787, path: '/api/oauth/callback', state: 'st-1' },
      ),
    ).toEqual({ ok: true, query: 'code=oauth_code_1234&state=st-1' });
  });
});
