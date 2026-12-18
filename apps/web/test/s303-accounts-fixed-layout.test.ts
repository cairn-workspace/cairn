import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getOarHarnessDescriptor, OAR_MANAGED_HARNESSES, type OarManagedHarnessRuntime, type ProviderRecord } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { AccountHost } from '../src/api/runner-accounts.js';
import {
  listedVendors,
  providerMatchesVendor,
  vendorTierOf,
} from '../src/components/accounts/account-vendors.js';
import { AccountVendorDetail } from '../src/components/accounts/accounts-vendor-panel.js';
import {
  clampProviderPaneWidth,
  PROVIDER_PANE_WIDTH_DEFAULT,
  PROVIDER_PANE_WIDTH_MAX,
  PROVIDER_PANE_WIDTH_MIN,
  ProviderPanel,
  providerPaneMaxWidth,
} from '../src/components/providers/provider-panel.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';

const WEB_ROOT = join(import.meta.dirname, '..');

function sampleHosts(): AccountHost[] {
  const now = Date.UTC(2026, 11, 16, 14, 0);
  return [
    {
      id: 'm-tw-dev',
      name: 'tw-dev',
      kind: 'local',
      online: true,
      lastSeenAt: now,
      accounts: {
        antigravity: {
          activeAccountId: 'ag-1',
          accounts: [
            {
              id: 'ag-1',
              label: 'xmon267@gmail.com',
              identity: 'xmon267@gmail.com',
              plan: 'Google AI Ultra',
              state: 'signed-in',
              paused: false,
              usage: {
                updatedAt: now,
                windows: [
                  { name: 'gemini-5h', id: 'gemini-5h', durationMs: 18_000_000, usedPercent: 18 },
                  {
                    name: '3p-weekly',
                    id: '3p-weekly',
                    durationMs: 604_800_000,
                    usedPercent: 75,
                  },
                ],
              },
            },
          ],
        },
      },
    },
  ];
}

function sampleProvider(): ProviderRecord {
  const now = Date.UTC(2026, 11, 16, 14, 0);
  return {
    kind: 'custom',
    id: 'prov-gemini',
    providerId: 'gemini',
    label: 'Google AI Studio',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    api: 'openai-completions',
    authHeader: true,
    compat: { supportsDeveloperRole: false },
    configurationFingerprint: 'a'.repeat(32),
    models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    createdBy: 'owner',
    createdAt: now,
    updatedAt: now,
  };
}

describe('s303 unified 24-harness accounts fixed layout', () => {
  it('maps all 24 managed harnesses from @cairn/shared to isolation tiers and matches fallback providers', () => {
    expect(OAR_MANAGED_HARNESSES).toHaveLength(24);
    for (const descriptor of OAR_MANAGED_HARNESSES) {
      expect(['directory_isolated', 'vault_hotswap', 'api_key_pool']).toContain(
        getOarHarnessDescriptor(descriptor.id as OarManagedHarnessRuntime).credentialStorage,
      );
    }
    expect(getOarHarnessDescriptor('antigravity').credentialStorage).toBe('directory_isolated');
    expect(getOarHarnessDescriptor('cursor').credentialStorage).toBe('vault_hotswap');
    expect(getOarHarnessDescriptor('vibe').credentialStorage).toBe('directory_isolated');
    expect(getOarHarnessDescriptor('bub').credentialStorage).toBe('api_key_pool');
    expect(vendorTierOf('antigravity')).toBe('directory_isolated');
    expect(vendorTierOf('claude')).toBe('directory_isolated');
    expect(vendorTierOf('codebuddy')).toBe('directory_isolated');
    expect(vendorTierOf('xai')).toBe('api_key_pool');
    expect(vendorTierOf('copilot')).toBe('api_key_pool');
    expect(listedVendors(sampleHosts())).toContain('codebuddy');
    expect(providerMatchesVendor('gemini', 'Google AI Studio', 'antigravity')).toBe(true);
    expect(providerMatchesVendor('anthropic-ultra', 'Anthropic API Key', 'claude')).toBe(true);
    expect(providerMatchesVendor('openai', 'OpenAI', 'codex')).toBe(true);
    expect(providerMatchesVendor('codebuddy', 'CodeBuddy', 'codebuddy')).toBe(true);
    expect(providerMatchesVendor('anthropic', 'Anthropic', 'antigravity')).toBe(false);
  });

  it('clamps left pane resize widths safely within min/max and container bounds', () => {
    expect(clampProviderPaneWidth(100)).toBe(PROVIDER_PANE_WIDTH_MIN);
    expect(clampProviderPaneWidth(999)).toBe(PROVIDER_PANE_WIDTH_MAX);
    expect(clampProviderPaneWidth(PROVIDER_PANE_WIDTH_DEFAULT)).toBe(PROVIDER_PANE_WIDTH_DEFAULT);
    expect(providerPaneMaxWidth(600)).toBe(270);
    expect(clampProviderPaneWidth(320, 600)).toBe(270);
  });

  it('renders fixed split layout with left scroll, resize handle, visible drag grips, and editor scroll', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(
          TooltipProvider,
          null,
          createElement(
            ProviderPanel,
            {
              fixedLayout: true,
              items: [
                {
                  id: 'provider:p1',
                  name: 'Google AI Studio',
                  secondary: '按量计费',
                  Mark: () => createElement('svg'),
                  statusLabel: '',
                  statusGlyph: 'ok',
                  tone: 'ok',
                },
              ],
              lead: {
                caption: '订阅',
                items: [
                  {
                    id: 'account:antigravity',
                    name: 'Antigravity',
                    secondary: '1 台执行机 · 1 个账号',
                    Mark: () => createElement('svg'),
                    statusLabel: '',
                    statusGlyph: 'ok',
                    tone: 'ok',
                  },
                ],
              },
              caption: 'API key',
              selectedId: 'account:antigravity',
              onSelect: () => undefined,
              onReorder: () => undefined,
              onReorderLead: () => undefined,
              footer: createElement('button', { type: 'button' }, '添加服务商'),
              children: createElement('div', null, 'Detail content'),
            },
          ),
        ),
      }),
    );

    expect(html).toContain('data-testid="provider-list-scroll"');
    expect(html).toContain('data-testid="provider-pane-resize"');
    expect(html).toContain('aria-orientation="vertical"');
    expect(html).toContain('data-testid="provider-drag-grip"');
    expect(html).toContain('data-testid="provider-editor-scroll"');
    expect(html).not.toContain('opacity-0');
    expect(html).not.toContain('shadow-(--e1)');
  });

  it('renders AccountVendorDetail with internal scroll, unified priority rows, and compact 2-row fixed footer', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(QueryClientProvider, {
          client: qc,
          children: createElement(MemoryRouter, {
            initialEntries: ['/app/settings/routing?scenario=multi-account'],
            children: createElement(
              TooltipProvider,
              null,
              createElement(AccountVendorDetail, {
                vendor: 'antigravity',
                accountHosts: { hosts: sampleHosts(), runnerCount: 1 },
                providers: [sampleProvider()],
                onOpenProvider: () => undefined,
                onAddProvider: () => undefined,
              }),
            ),
          }),
        }),
      }),
    );

    expect(html).toContain('data-testid="account-vendor-scroll"');
    expect(html).toContain('data-testid="account-row"');
    expect(html).toContain('data-testid="account-detail"');
    expect(html).not.toContain('data-testid="account-host-meta"');
    expect(html).toContain('Gemini · 5 小时');
    expect(html).toContain('Claude / GPT · 每周');
    expect(html).toContain('data-testid="account-apikey-row"');
    expect(html).toContain('data-testid="account-drag-grip"');
    expect(html).toContain('data-testid="account-vendor-footer"');
    expect(html).toContain('data-testid="account-switch-settings"');
    expect(html).toContain('data-testid="account-switch-running-select"');
    expect(html).toContain('data-testid="account-vendor-actions"');
    expect(html).toContain('data-slot="separator"');
    expect(html).toContain('目录隔离');
    expect(html).toContain('text-running-text');
    expect(html).not.toContain('text-emerald-600');
    expect(html).not.toContain('border-border-subtle');
  });

  it('locks the providers tab inside a non-scrolling fixed viewport shell on desktop', () => {
    const routingSrc = readFileSync(join(WEB_ROOT, 'src/resources/model-routing-page.tsx'), 'utf8');
    const shellSrc = readFileSync(join(WEB_ROOT, 'src/pages/shell.tsx'), 'utf8');
    expect(routingSrc).toContain("fixedViewport={activeTab === 'providers'}");
    expect(routingSrc).toContain('data-testid="providers-fixed-viewport"');
    expect(shellSrc).toContain('overflow-hidden max-md:overflow-y-auto');
  });
});
