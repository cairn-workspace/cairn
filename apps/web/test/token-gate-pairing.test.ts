import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/components/ui/dialog-shell.js', () => ({
  DialogShell: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}));

import { I18nProvider } from '../src/i18n/provider.js';
import { PasswordSignInCard, parsePairingInput } from '../src/overlay/token-gate.js';

describe('s274: login gate pairing escape hatch', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parsePairingInput parses raw codes, fragments, and full pairing URLs', () => {
    expect(parsePairingInput('   ')).toBeNull();
    expect(parsePairingInput('ABCD-1234')).toEqual({ code: 'ABCD-1234' });
    expect(
      parsePairingInput('https://34-80-166-223.sslip.io/app#pair=CODE99&env=env-prod-1'),
    ).toEqual({ code: 'CODE99', environmentId: 'env-prod-1' });
    expect(parsePairingInput('#pair=CODE77&env=env-prod-2')).toEqual({
      code: 'CODE77',
      environmentId: 'env-prod-2',
    });
    expect(parsePairingInput('https://34-80-166-223.sslip.io/app#pair=ONLYCODE')).toEqual({
      code: 'ONLYCODE',
    });
  });

  it('renders a working pairing-code / pairing-link sign-in form when server has no password', () => {
    vi.stubGlobal('window', {
      location: new URL('https://34-80-166-223.sslip.io/app'),
      history: { replaceState: vi.fn() },
    });
    vi.stubGlobal('navigator', {});

    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(PasswordSignInCard, {
          passwordSet: false,
          onUseAccount: null,
          switchLocal: null,
        }),
      }),
    );

    expect(html).toContain('data-testid="password-not-set"');
    expect(html).toContain('data-testid="pairing-sign-in-form"');
    expect(html).toContain('data-testid="pairing-input"');
    expect(html).toContain('data-testid="pairing-submit"');
  });

  it('offers a pairing-link toggle even when server password is set', () => {
    vi.stubGlobal('window', {
      location: new URL('https://34-80-166-223.sslip.io/app'),
      history: { replaceState: vi.fn() },
    });
    vi.stubGlobal('navigator', {});

    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'en',
        children: createElement(PasswordSignInCard, {
          passwordSet: true,
          onUseAccount: null,
          switchLocal: null,
        }),
      }),
    );

    expect(html).toContain('data-testid="password-input"');
    expect(html).toContain('data-testid="toggle-pairing-sign-in"');
    expect(html).not.toMatch(/access token|pairing code|approve|pair-request/i);
  });
});
