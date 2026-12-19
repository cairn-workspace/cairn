import {
  OAR_RUNNER_ACCOUNT_VENDORS,
  SUBSCRIPTION_PRESET_IDS,
} from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AccountHost } from '../src/api/runner-accounts.js';
import {
  addableVendors,
  providerMatchesVendor,
  SUBSCRIPTION_VENDORS,
} from '../src/components/accounts/account-vendors.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { OAR_BRAND_ASSETS } from '../src/icons/oar-brands.js';
import { CreateProviderDialog } from '../src/resources/create-provider-dialog.js';
import { SETTINGS_ROW_INDEX } from '../src/settings/settings-index.js';

function renderPicker(
  locale: 'zh' | 'en',
  opts?: {
    inline?: boolean;
    withAccountPick?: boolean;
    hosts?: AccountHost[];
    oauthSignIn?: boolean;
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
          inline: opts?.inline ?? true,
          oauthSignIn: opts?.oauthSignIn ?? true,
          onClose: () => undefined,
          ...(opts?.withAccountPick === false
            ? {}
            : {
                accounts: {
                  vendors: addableVendors(opts?.hosts ?? []),
                  status: () => '',
                  onPick: () => undefined,
                },
              }),
        }),
      ),
    }),
  );
}

const coordinatorWith = (accounts: AccountHost['accounts']): AccountHost => ({
  id: 'server',
  name: 'Coordinator',
  kind: 'remote',
  online: true,
  lastSeenAt: null,
  accounts,
});

describe('CreateProviderDialog unified subscription provider list', () => {
  it('covers every vendor in SUBSCRIPTION_VENDORS with an account tile or subscription preset, including CodeBuddy', () => {
    const html = renderPicker('zh');
    expect(SUBSCRIPTION_VENDORS).toEqual(OAR_RUNNER_ACCOUNT_VENDORS);

    for (const vendor of SUBSCRIPTION_VENDORS) {
      const coveredByPreset = SUBSCRIPTION_PRESET_IDS.some((presetId) =>
        providerMatchesVendor(presetId, presetId, vendor),
      );
      const tileAttr = `data-preset-id="${vendor}-subscription"`;
      if (coveredByPreset) {
        expect(html).not.toContain(tileAttr);
      } else {
        expect(html).toContain(tileAttr);
      }
    }

    expect(html).toContain('data-preset-id="codebuddy-subscription"');
    expect(html).toContain('CodeBuddy 订阅');
    expect(html).toContain(OAR_BRAND_ASSETS.codebuddy?.light ?? '');
    expect(html).toContain(OAR_BRAND_ASSETS.codebuddy?.dark ?? '');
  });

  it('localizes subscription vendor tiles cleanly in English without dead keys', () => {
    const html = renderPicker('en');
    expect(html).toContain('data-preset-id="claude-subscription"');
    expect(html).toContain('Claude subscription');
    expect(html).toContain('data-preset-id="devin-subscription"');
    expect(html).toContain('Devin subscription');
    expect(html).toContain('data-preset-id="antigravity-subscription"');
    expect(html).toContain('Antigravity subscription');
    expect(html).toContain('data-preset-id="codebuddy-subscription"');
    expect(html).toContain('CodeBuddy subscription');
  });

  it('offers a Coordinator-only vendor once the Coordinator can hold its account, so an unlisted vendor stays reachable', () => {
    expect(renderPicker('zh')).not.toContain('data-preset-id="xai-subscription"');
    const coordinator = coordinatorWith({ xai: { activeAccountId: null, accounts: [] } });
    expect(renderPicker('zh', { hosts: [coordinator] })).toContain('data-preset-id="xai-subscription"');
  });

  it('keeps the Coordinator Copilot account reachable when GitHub OAuth is off and its preset row is hidden', () => {
    const coordinator = coordinatorWith({ copilot: { activeAccountId: null, accounts: [] } });
    const withOAuth = renderPicker('zh', { hosts: [coordinator] });
    expect(withOAuth).toContain('data-preset-id="github-copilot"');
    expect(withOAuth).not.toContain('data-preset-id="copilot-subscription"');
    const withoutOAuth = renderPicker('zh', { hosts: [coordinator], oauthSignIn: false });
    expect(withoutOAuth).not.toContain('data-preset-id="github-copilot"');
    expect(withoutOAuth).toContain('data-preset-id="copilot-subscription"');
  });

  it('omits runner-account subscription tiles when no account sign-in is wired', () => {
    const html = renderPicker('zh', { withAccountPick: false });
    expect(html).not.toContain('data-preset-id="codebuddy-subscription"');
    expect(html).not.toContain('data-preset-id="claude-subscription"');
  });

  it('indexes CodeBuddy under Settings 添加服务商 search keywords', () => {
    const entry = SETTINGS_ROW_INDEX.find((row) => row.label === '添加服务商');
    expect(entry?.keywords).toContain('codebuddy');
    expect(entry?.keywords).toContain('devin');
  });
});
