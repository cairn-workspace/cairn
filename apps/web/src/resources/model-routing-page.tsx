import type { RouteUse, TeamRoutingSettings } from '@cairn/shared';
import { type ReactNode, useMemo } from 'react';
import { Navigate, useLocation, useSearchParams } from 'react-router';
import { useModelSources, useProjects, useProviders } from '../api/hooks.js';
import { toModelOptions } from '../api/mappers.js';
import {
  issueRepair,
  type ModelRouting,
  routingTargets,
  ruleGraphGroups,
  useModelRouting,
} from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettings } from '../api/routing-settings.js';
import { useAccountHosts } from '../api/runner-accounts.js';
import { listedVendors } from '../components/accounts/account-vendors.js';
import { QueryBoundary } from '../components/query-state.js';
import { RouteUseGlyph } from '../components/route-use-glyph.js';
import { RoutingGraph } from '../components/settings/routing-graph.js';
import { SettingsSegmented } from '../components/settings-list.js';
import { ProjectGlyph } from '../components/shell/sidebar-project.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { PageShell, useEmbeddedShellActive } from '../pages/shell.js';
import { settingsHref } from '../settings/settings-href.js';
import { legacyAccountsSearch, opensLegacyAccounts } from '../settings/settings-redirect.js';
import { MODEL_ROUTING_HREF } from './hrefs.js';
import { providerMark } from './provider-editors.js';
import { ProvidersSection } from './providers-page.js';
import { ModelRulesSection } from './routing-settings-page.js';
import { RuleRepairButton, useRuleFix } from './rule-repair.js';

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
const EMPTY_LIST: never[] = [];

const GRAPH_LEAD_USES: readonly RouteUse[] = ['coordinator', 'session', 'review'];

function RoutingContent() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const fixture = resolveScenario(searchParams);
  const fixtureAccounts = fixture.resources?.accounts;
  const { live, teamId } = useLiveData();
  const activeTab = resolveModelRoutingTab(searchParams, location.hash);

  const active = useEmbeddedShellActive();
  const providersQ = useProviders(teamId, live);
  const routingQ = useModelRouting(teamId, live, active);
  const settingsQ = useRoutingSettings(teamId, live);
  const sourcesQ = useModelSources(teamId, live);
  const projectsQ = useProjects(teamId, live);

  const providers = live
    ? (providersQ.data?.providers ?? EMPTY_LIST)
    : (fixture.resources?.providers ?? EMPTY_LIST);
  const { hosts: accountHosts } = useAccountHosts();
  const accountVendors = listedVendors(accountHosts).length;
  const providerCount = accountVendors + providers.length;

  const routing: ModelRouting | undefined = live
    ? Array.isArray(routingQ.data?.connections)
      ? routingQ.data
      : undefined
    : fixtureAccounts?.routing;
  const targets = useMemo(() => routingTargets({ providers, routing }), [providers, routing]);
  const settings = live
    ? Array.isArray(settingsQ.data?.rules)
      ? settingsQ.data
      : EMPTY_SETTINGS
    : (fixture.resources?.routingSettings ?? EMPTY_SETTINGS);
  const rawSources = live
    ? (sourcesQ.data?.sources ?? EMPTY_LIST)
    : (fixture.resources?.providerSources ?? EMPTY_LIST);
  const options = useMemo(() => toModelOptions(rawSources), [rawSources]);
  const projects = projectsQ.data ?? EMPTY_LIST;
  const projectChoices = useMemo(
    () =>
      projects.flatMap((project) => {
        const choice = project.modelOverrides?.coordinator;
        return choice == null
          ? []
          : [
              {
                id: `${project.id}:coordinator`,
                projectId: project.id,
                name: `${project.name} · Coordinator`,
                choice,
              },
            ];
      }),
    [projects],
  );
  const fixer = useRuleFix();
  const graphTargets = useMemo(
    () =>
      activeTab !== 'routing'
        ? []
        : targets.map((target) => ({
            id: target.id,
            name: target.name,
            Mark: providerMark(target.record),
            unavailable: target.unavailable,
          })),
    [activeTab, targets],
  );
  const groups = useMemo(() => {
    if (activeTab !== 'routing') return [];
    const leads = new Map<string, ReactNode>([
      ...GRAPH_LEAD_USES.map((use) => [use, <RouteUseGlyph key={use} use={use} />] as const),
      ...projects.map(
        (project) =>
          [
            `project:${project.id}:coordinator`,
            <ProjectGlyph
              key={project.id}
              icon={project.icon}
              name={project.name}
              className="size-4"
            />,
          ] as const,
      ),
    ]);
    return ruleGraphGroups(settings, targets, options, t, projectChoices).map((group) => ({
      ...group,
      nodes: group.nodes.map(({ repair, ...node }) => ({
        ...node,
        lead: leads.get(node.id),
        ...(repair === undefined
          ? {}
          : {
              fix: (
                <RuleRepairButton
                  repair={repair}
                  label={node.name}
                  size="xs"
                  fixer={fixer}
                  testId={`routing-graph-fix-${node.id}`}
                />
              ),
            }),
      })),
    }));
  }, [activeTab, fixer, options, projectChoices, projects, settings, t, targets]);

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

  const segmented = (
    <div className="flex flex-none flex-wrap items-center justify-between gap-3">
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
  );

  return (
    <PageShell
      route={MODEL_ROUTING_HREF}
      title={t('模型')}
      selected={MODEL_ROUTING_HREF}
      fixture={fixture}
      bleed={activeTab === 'providers'}
      fixedViewport={activeTab === 'providers'}
    >
      {activeTab === 'providers' ? (
        <div
          data-testid="providers-fixed-viewport"
          className="mx-auto flex h-full min-h-0 w-full max-w-256 flex-col gap-3 overflow-hidden px-4 pt-1 pb-4 max-md:h-auto max-md:overflow-visible max-md:pb-12"
        >
          {segmented}
          <ProvidersSection />
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-6 pb-16">
          {segmented}
          <div className="flex min-w-0 flex-col gap-8">
            <ModelRulesSection
              repairOf={(issue) => issueRepair(issue, settings, targets, options)}
              fixer={fixer}
            />
            <QueryBoundary
              query={live ? routingQ : undefined}
              isEmpty={live && routingQ.data === undefined}
              loadingLabel={t('正在加载路由图')}
              errorTitle={t('路由图未能加载')}
              empty={null}
            >
              {groups.length > 0 && (
                <section data-testid="routing-section" className="min-w-0 overflow-x-auto">
                  <RoutingGraph groups={groups} targets={graphTargets} />
                </section>
              )}
            </QueryBoundary>
          </div>
        </div>
      )}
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
