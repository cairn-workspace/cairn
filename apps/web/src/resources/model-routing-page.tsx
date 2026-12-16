import type { TeamRoutingSettings } from '@cairn/shared';
import { Navigate, useLocation, useSearchParams } from 'react-router';
import { useModelSources, useProviders } from '../api/hooks.js';
import { toModelOptions } from '../api/mappers.js';
import {
  issueRepair,
  type ModelRouting,
  routingTargets,
  useModelRouting,
} from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettings } from '../api/routing-settings.js';
import { useAccountHosts } from '../api/runner-accounts.js';
import { listedVendors } from '../components/accounts/account-vendors.js';
import { SettingsSegmented } from '../components/settings-list.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { PageShell } from '../pages/shell.js';
import { settingsHref } from '../settings/settings-href.js';
import { legacyAccountsSearch, opensLegacyAccounts } from '../settings/settings-redirect.js';
import { MODEL_ROUTING_HREF } from './hrefs.js';
import { ProvidersSection } from './providers-page.js';
import { ModelRulesSection } from './routing-settings-page.js';
import { useRuleFix } from './rule-repair.js';

export type ModelRoutingTab = 'providers' | 'routing';

export function resolveModelRoutingTab(
  searchParams: URLSearchParams,
  hash: string,
): ModelRoutingTab {
  if (
    searchParams.get('tab') === 'routing' ||
    hash === '#frequent-models' ||
    hash.startsWith('#route-')
  ) {
    return 'routing';
  }
  return 'providers';
}

const EMPTY_SETTINGS: TeamRoutingSettings = { rules: [], policies: [] };

function RoutingContent() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const fixture = resolveScenario(searchParams);
  const fixtureAccounts = fixture.resources?.accounts;
  const { live, teamId } = useLiveData();
  const activeTab = resolveModelRoutingTab(searchParams, location.hash);

  const providersQ = useProviders(teamId, live);
  const routingQ = useModelRouting(teamId, live);
  const settingsQ = useRoutingSettings(teamId, live);
  const sourcesQ = useModelSources(teamId, live);

  const providers = live
    ? (providersQ.data?.providers ?? [])
    : (fixture.resources?.providers ?? []);
  const { hosts: accountHosts } = useAccountHosts();
  const accountVendors = listedVendors(accountHosts).length;
  const providerCount = accountVendors + providers.length;

  const routing: ModelRouting | undefined = live
    ? Array.isArray(routingQ.data?.connections)
      ? routingQ.data
      : undefined
    : fixtureAccounts?.routing;
  const targets = routingTargets({ providers, routing });
  const settings = live
    ? Array.isArray(settingsQ.data?.rules)
      ? settingsQ.data
      : EMPTY_SETTINGS
    : (fixture.resources?.routingSettings ?? EMPTY_SETTINGS);
  const options = toModelOptions(
    live ? (sourcesQ.data?.sources ?? []) : (fixture.resources?.providerSources ?? []),
  );
  const fixer = useRuleFix();

  const switchTab = (next: ModelRoutingTab) => {
    setSearchParams(
      (params) => {
        if (next === 'routing') params.set('tab', 'routing');
        else params.delete('tab');
        return params;
      },
      { replace: true },
    );
  };

  return (
    <PageShell
      route={MODEL_ROUTING_HREF}
      title={t('模型')}
      selected={MODEL_ROUTING_HREF}
      fixture={fixture}
    >
      <div className="flex min-w-0 flex-col gap-6 pb-16">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SettingsSegmented
            label={t('模型设置分区')}
            value={activeTab}
            onChange={switchTab}
            options={[
              {
                value: 'providers',
                label:
                  providerCount > 0 ? t('服务商 ({count})', { count: providerCount }) : t('服务商'),
                testId: 'routing-tab-providers',
              },
              {
                value: 'routing',
                label: t('路由与常用'),
                testId: 'routing-tab-routing',
              },
            ]}
          />
        </div>
        {activeTab === 'providers' ? (
          <ProvidersSection />
        ) : (
          <ModelRulesSection
            targets={targets}
            providers={providers}
            repairOf={(issue) => issueRepair(issue, settings, targets, options)}
            fixer={fixer}
          />
        )}
      </div>
    </PageShell>
  );
}

export function ModelRoutingPage() {
  const [searchParams] = useSearchParams();
  if (!opensLegacyAccounts(searchParams)) return <RoutingContent />;
  return (
    <Navigate
      to={{
        pathname: settingsHref('routing'),
        search: legacyAccountsSearch(searchParams.toString()),
      }}
      replace
    />
  );
}
