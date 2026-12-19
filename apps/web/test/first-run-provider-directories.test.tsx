import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { addableVendors } from '../src/components/accounts/account-vendors.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { CreateProviderDialog } from '../src/resources/create-provider-dialog.js';

function renderDirectories(
  locale: 'zh' | 'en',
  opts?: {
    accountStatus?: (vendor: string) => string;
    entry?: 'onboarding' | 'settings';
  },
) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(
        TooltipProvider,
        null,
        createElement(CreateProviderDialog, {
          open: true,
          inline: true,
          oauthSignIn: true,
          showSignedIn: opts?.entry !== 'settings',
          onClose: () => undefined,
          accounts: {
            vendors: addableVendors([]),
            status: opts?.accountStatus ?? (() => ''),
            onPick: () => undefined,
          },
        }),
      ),
    }),
  );
}

describe('First-run onboarding 3-directory picker', () => {
  it('shows exactly three separated directories (订阅, API key, Ollama) without piling presets together', () => {
    const html = renderDirectories('zh');
    expect(html).toContain('data-testid="first-run-provider-directories"');
    expect(html).toContain('data-testid="first-run-dir-subscription"');
    expect(html).toContain('data-testid="first-run-dir-api-key"');
    expect(html).toContain('data-testid="first-run-dir-ollama"');
    expect(html).toContain('订阅');
    expect(html).toContain('API key');
    expect(html).toContain('Ollama');
    expect(html).toContain('本地自定义端点');
    expect(html).not.toContain('data-preset-id="anthropic"');
    expect(html).not.toContain('data-preset-id="deepseek"');
    expect(html).not.toContain('data-preset-id="claude-subscription"');
    expect(html).not.toContain('data-preset-id="openai-codex"');
  });

  it('surfaces a signed-in hint on the subscription directory when any runner account is signed in', () => {
    const html = renderDirectories('zh', {
      accountStatus: (vendor) => (vendor === 'antigravity' ? '已在 1 台执行机上登录' : ''),
    });
    expect(html).toContain('data-testid="first-run-dir-subscription-status"');
    expect(html).toContain('已登录');
  });

  it('leaves the hint off when Settings opens the same directories to add another provider', () => {
    const html = renderDirectories('zh', {
      accountStatus: (vendor) => (vendor === 'antigravity' ? '已在 1 台执行机上登录' : ''),
      entry: 'settings',
    });
    expect(html).toContain('data-testid="first-run-dir-subscription"');
    expect(html).not.toContain('data-testid="first-run-dir-subscription-status"');
  });

  it('localizes the three directories in English cleanly', () => {
    const html = renderDirectories('en');
    expect(html).toContain('Subscription');
    expect(html).toContain('API key');
    expect(html).toContain('Ollama');
    expect(html).toContain('Local custom endpoint');
  });
});
