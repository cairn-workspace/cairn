import {
  OAR_RUNNER_ACCOUNT_VENDORS,
  SUBSCRIPTION_PRESET_IDS,
} from '@cairn/shared';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  providerMatchesVendor,
  SUBSCRIPTION_VENDORS,
} from '../src/components/accounts/account-vendors.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { OAR_BRAND_ASSETS } from '../src/icons/oar-brands.js';
import { CreateProviderDialog } from '../src/resources/create-provider-dialog.js';
import { SETTINGS_ROW_INDEX } from '../src/settings/settings-index.js';

function renderPicker(locale: 'zh' | 'en', opts?: { inline?: boolean; withAccountPick?: boolean }) {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: locale,
      children: createElement(
        TooltipProvider,
        null,
        createElement(CreateProviderDialog, {
          open: true,
          inline: opts?.inline ?? true,
          oauthSignIn: true,
          onClose: () => undefined,
          ...(opts?.withAccountPick === false ? {} : { onPickAccount: () => undefined }),
        }),
      ),
    }),
  );
}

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

  it('omits runner-account subscription tiles when onPickAccount is not provided', () => {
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
