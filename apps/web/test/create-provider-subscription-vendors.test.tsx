import {
  OAR_RUNNER_ACCOUNT_VENDORS,
  SUBSCRIPTION_PRESET_IDS,
} from '@cairn/shared';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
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
import { descendants, installDom, TestEvent } from './mini-dom.js';

let root: Root | null = null;

afterEach(() => {
  flushSync(() => root?.unmount());
  root = null;
});

function renderPicker(
  locale: 'zh' | 'en',
  opts?: {
    withAccountPick?: boolean;
    hosts?: AccountHost[];
    oauthSignIn?: boolean;
  },
) {
  flushSync(() => root?.unmount());
  const { host } = installDom();
  root = createRoot(host as unknown as Element);
  flushSync(() => {
    root?.render(
      createElement(I18nProvider, {
        initialLocale: locale,
        children: createElement(
          TooltipProvider,
          null,
          createElement(CreateProviderDialog, {
            open: true,
            inline: true,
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
  });
  const subscription = descendants(host).find(
    (node) => node.getAttribute('data-testid') === 'first-run-dir-subscription',
  );
  flushSync(() => subscription?.dispatchEvent(new TestEvent('click')));
  const panel = descendants(host).find(
    (node) => node.getAttribute('data-testid') === 'first-run-dir-panel-subscription',
  );
  const presetIds = descendants(panel ?? host)
    .map((node) => node.getAttribute('data-preset-id'))
    .filter((id): id is string => id !== null);
  const images = descendants(panel ?? host)
    .map((node) => node.getAttribute('href'))
    .filter((src): src is string => src !== null);
  return { presetIds, images, text: panel?.textContent ?? '' };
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
    const { presetIds, images, text } = renderPicker('zh');
    expect(SUBSCRIPTION_VENDORS).toEqual(OAR_RUNNER_ACCOUNT_VENDORS);

    for (const vendor of SUBSCRIPTION_VENDORS) {
      const coveredByPreset = SUBSCRIPTION_PRESET_IDS.some((presetId) =>
        providerMatchesVendor(presetId, presetId, vendor),
      );
      const tile = `${vendor}-subscription`;
      if (coveredByPreset) {
        expect(presetIds).not.toContain(tile);
      } else {
        expect(presetIds).toContain(tile);
      }
    }

    expect(presetIds).toContain('codebuddy-subscription');
    expect(text).toContain('CodeBuddy 订阅');
    expect(images).toContain(OAR_BRAND_ASSETS.codebuddy?.light);
    expect(images).toContain(OAR_BRAND_ASSETS.codebuddy?.dark);
  });

  it('localizes subscription vendor tiles cleanly in English without dead keys', () => {
    const { presetIds, text } = renderPicker('en');
    for (const vendor of ['claude', 'devin', 'antigravity', 'codebuddy']) {
      expect(presetIds).toContain(`${vendor}-subscription`);
    }
    for (const name of ['Claude', 'Devin', 'Antigravity', 'CodeBuddy']) {
      expect(text).toContain(`${name} subscription`);
    }
    expect(text).not.toContain('订阅');
  });

  it('offers a Coordinator-only vendor once the Coordinator can hold its account, so an unlisted vendor stays reachable', () => {
    expect(renderPicker('zh').presetIds).not.toContain('xai-subscription');
    const coordinator = coordinatorWith({ xai: { activeAccountId: null, accounts: [] } });
    expect(renderPicker('zh', { hosts: [coordinator] }).presetIds).toContain('xai-subscription');
  });

  it('keeps the Coordinator Copilot account reachable when GitHub OAuth is off and its preset row is hidden', () => {
    const coordinator = coordinatorWith({ copilot: { activeAccountId: null, accounts: [] } });
    const withOAuth = renderPicker('zh', { hosts: [coordinator] }).presetIds;
    expect(withOAuth).toContain('github-copilot');
    expect(withOAuth).not.toContain('copilot-subscription');
    const withoutOAuth = renderPicker('zh', { hosts: [coordinator], oauthSignIn: false }).presetIds;
    expect(withoutOAuth).not.toContain('github-copilot');
    expect(withoutOAuth).toContain('copilot-subscription');
  });

  it('omits runner-account subscription tiles when no account sign-in is wired', () => {
    const { presetIds } = renderPicker('zh', { withAccountPick: false });
    expect(presetIds).not.toContain('codebuddy-subscription');
    expect(presetIds).not.toContain('claude-subscription');
  });

  it('indexes CodeBuddy under Settings 添加服务商 search keywords', () => {
    const entry = SETTINGS_ROW_INDEX.find((row) => row.label === '添加服务商');
    expect(entry?.keywords).toContain('codebuddy');
    expect(entry?.keywords).toContain('devin');
  });
});
