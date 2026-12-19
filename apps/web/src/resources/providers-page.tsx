import {
  distinctAccountName,
  type ModelSource,
  PROVIDER_CODEX_PRESET,
  PROVIDER_OAUTH_PRESET_IDS,
  type ProviderRecord,
  type ProviderTestResult,
  type RoutingConnection,
  type TeamProviderTestResult,
} from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { type ReactNode, Suspense, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import {
  type ProvidersEnvelope,
  useApiMutations,
  useModelSources,
  useProviders,
  useSaveProviderOrder,
} from '../api/hooks.js';
import { toModelOptions } from '../api/mappers.js';
import { useModelRouting } from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { useAccountHosts } from '../api/runner-accounts.js';
import { AccountDialogsHost } from '../components/accounts/account-dialogs.js';
import { useResetClock } from '../components/accounts/account-usage.js';
import {
  AccountVendorDetail,
  accountVendorItem,
} from '../components/accounts/accounts-vendor-panel.js';
import { ModelIdentity } from '../components/model-identity.js';
import { useFoundProviderImport } from '../components/providers/found-providers.js';
import {
  ProviderEditorHead,
  type ProviderItem,
  ProviderPanel,
} from '../components/providers/provider-panel.js';
import { mergeQueries, QueryBoundary } from '../components/query-state.js';
import { SettingsCard } from '../components/settings-list.js';
import { retryableLazy } from '../components/subtree-error-boundary.js';
import { Button } from '../components/ui/button.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { oauthReasonCopy } from '../i18n/oauth-reason.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { useEmbeddedShellActive } from '../pages/embedded-shell.js';
import type { AddProviderView } from './add-provider-flow.js';
import { COORDINATOR_ROUTING_HREF } from './hrefs.js';
import { listedProviders, subscriptionKey, type TeamListing } from './listed-providers.js';
import {
  applyListResponse,
  initialProviderRefresh,
  issueCheckGeneration,
  needsProviderList,
  type ProviderRefreshState,
  type ProviderRowChecks,
  recordProviderResult,
} from './provider-check-state.js';
import {
  FAILURE_SENTENCE,
  type ProviderEditActions,
  providerKind,
  TeamProviderEditor,
} from './provider-editors.js';
import { providerRowStatus, teamProviderStatusView } from './subscription-detail.js';
import { thinkingLevelLabel } from './thinking-level-select.js';

const loadAddProviderFlow = () =>
  import('./add-provider-flow.js').then((m) => ({ default: m.AddProviderFlow }));
const AddProviderFlow = retryableLazy(loadAddProviderFlow, { warmup: false });
const preloadAddProviderFlow = () => {
  void loadAddProviderFlow().catch((error) =>
    console.debug('cairn: recoverable operation failed', error),
  );
};

interface Entry {
  item: ProviderItem;
  editor: ReactNode;
}

const NO_DEAD_MODELS: ReadonlySet<string> = new Set();

function deadModelIds(sources: readonly ModelSource[]): ReadonlyMap<string, ReadonlySet<string>> {
  const dead = new Map<string, Set<string>>();
  for (const source of sources) {
    if (source.runtime !== 'pi' || source.provider === undefined) continue;
    const set = dead.get(source.provider) ?? new Set<string>();
    dead.set(source.provider, set);
    for (const model of source.models) {
      if (model.liveness === 'dead') set.add(model.id);
    }
  }
  return dead;
}

function teamEntries(
  listings: readonly TeamListing[],
  dead: ReadonlyMap<string, ReadonlySet<string>>,
  connections: readonly RoutingConnection[],
  checks: ProviderRowChecks,
  actionsFor: (record: ProviderRecord) => ProviderEditActions,
  t: TFunc,
): Entry[] {
  return listings.map(({ key, name, Mark, record }) => {
    const deadModels = dead.get(record.providerId) ?? NO_DEAD_MODELS;
    const status = providerRowStatus(
      teamProviderStatusView(record, connections, checks[record.id], t),
      record.models.map((model) => ({
        ...model,
        liveness: deadModels.has(model.id) ? 'dead' : 'alive',
      })),
      t,
    );
    return {
      item: {
        id: key,
        name,
        secondary:
          providerKind(record) === 'API key'
            ? t('按量计费')
            : distinctAccountName(record.label, record.accountName),
        Mark,
        ...status,
      },
      editor: (
        <TeamProviderEditor
          key={record.id}
          record={record}
          deadModels={deadModels}
          actions={actionsFor(record)}
        />
      ),
    };
  });
}

const SAMPLE_TEST_RESULT: ProviderTestResult = {
  status: 'ok',
  reason: null,
  failure: null,
  httpStatus: 200,
  detail: null,
  latencyMs: 420,
};

export function ProvidersSection() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const { live, teamId } = useLiveData();
  const active = useEmbeddedShellActive();
  const sourcesQ = useModelSources(teamId, live);
  const providersQ = useProviders(teamId, live);
  const routingQ = useModelRouting(teamId, live, active);
  const mutations = useApiMutations(teamId);
  const client = useQueryClient();
  const [addView, setAddView] = useState<AddProviderView>(() =>
    searchParams.get('oauth') === 'error' ? 'picker' : 'closed',
  );
  const [addFlowMounted, setAddFlowMounted] = useState(() => searchParams.get('oauth') === 'error');
  const updateAddView = (next: AddProviderView) => {
    if (next !== 'closed') setAddFlowMounted(true);
    setAddView(next);
  };
  const [connectError, setConnectError] = useState<string | null>(() =>
    searchParams.get('oauth') === 'error' ? oauthReasonCopy(searchParams.get('reason'), t) : null,
  );
  const saveOrder = useSaveProviderOrder(teamId);
  const [fixtureOrder, setFixtureOrder] = useState<readonly string[] | null>(
    () => fixture.resources?.providerOrder ?? null,
  );
  const [providerChecks, setProviderChecks] = useState<ProviderRowChecks>({});
  const refreshStates = useRef(new Map<string, ProviderRefreshState>());
  const refreshing = useRef(new Set<string>());

  const sources = live
    ? (sourcesQ.data?.sources ?? [])
    : (fixture.resources?.providerSources ?? []);
  const providers = live
    ? (providersQ.data?.providers ?? [])
    : (fixture.resources?.providers ?? []);
  const now = live ? Date.now() : fixture.now;
  const fixtureAccounts = fixture.resources?.accounts;

  useEffect(() => {
    const oauth = searchParams.get('oauth');
    if (oauth === null) return;
    const presetId = searchParams.get('provider');
    if (oauth === 'connected' && live && (providersQ.isPending || providersQ.isFetching)) return;
    if (oauth === 'error') {
      setConnectError(oauthReasonCopy(searchParams.get('reason'), t));
      setAddFlowMounted(true);
      setAddView('picker');
    } else if (
      oauth === 'connected' &&
      live &&
      providersQ.data?.providers.some((record) => record.providerId === presetId) === true
    ) {
      toastSuccess(t('已连接服务商'));
    }
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (oauth === 'connected') next.delete('provider');
        next.delete('oauth');
        next.delete('reason');
        return next;
      },
      { replace: true },
    );
  }, [
    live,
    providersQ.data,
    providersQ.isFetching,
    providersQ.isPending,
    searchParams,
    setSearchParams,
    t,
  ]);

  const setParams = (patch: Record<string, string | null>) => {
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) params.delete(key);
          else params.set(key, value);
        }
        return params;
      },
      { replace: true },
    );
  };

  const writeProviderCheck = (id: string, model: string, result: TeamProviderTestResult) => {
    setProviderChecks((checks) => recordProviderResult(checks, id, model, result));
  };

  const reconcileProviderList = async (id: string, fingerprint: string | undefined) => {
    if (teamId === undefined) return;
    const cache = client.getQueryCache();
    const query = cache.find<ProvidersEnvelope>({ queryKey: ['providers', teamId], exact: true });
    const states = refreshStates.current;
    const getState = () => states.get(teamId) ?? initialProviderRefresh;
    const active = refreshing.current;
    const state = issueCheckGeneration(
      getState(),
      id,
      fingerprint,
      query?.isActive() === true
        ? {
            fingerprint: query.state.data?.providers.find((provider) => provider.id === id)
              ?.configurationFingerprint,
            fetching: active.has(teamId) || query.state.fetchStatus !== 'idle',
          }
        : undefined,
    );
    states.set(teamId, state);
    if (query === undefined || active.has(teamId)) return;

    active.add(teamId);
    try {
      let after: number | null = null;
      while (query.isActive() && needsProviderList(getState(), after)) {
        const startedAfter = query.state.fetchStatus === 'idle' ? getState().generation : null;
        const unsubscribe =
          startedAfter === null
            ? undefined
            : cache.subscribe((event) => {
                if (
                  event.query === query &&
                  event.type === 'updated' &&
                  event.action.type === 'success' &&
                  !event.action.manual &&
                  query.state.data !== undefined
                ) {
                  states.set(
                    teamId,
                    applyListResponse(getState(), startedAfter, query.state.data.providers),
                  );
                }
              });
        await query
          .fetch(undefined, { cancelRefetch: false })
          .catch(() => undefined)
          .finally(unsubscribe);
        after = startedAfter;
      }
    } finally {
      active.delete(teamId);
    }
  };

  const connections = live
    ? (routingQ.data?.connections ?? [])
    : (fixtureAccounts?.routing.connections ?? []);

  const importedProvider = async (providerId: string, id: string) => {
    if (!live || teamId === undefined) return;
    await client.invalidateQueries({ queryKey: ['providers', teamId] });
    void client.invalidateQueries({ queryKey: ['model-sources', teamId] });
    void client.invalidateQueries({ queryKey: ['chief', teamId] });
    void client.invalidateQueries({ queryKey: ['model-routing', teamId] });
    void client.invalidateQueries({ queryKey: ['routing-settings', teamId] });
    setParams({ item: `provider:${id}` });
    const record = client
      .getQueryData<ProvidersEnvelope>(['providers', teamId])
      ?.providers.find((provider) => provider.id === id);
    const name = record?.label ?? providerId;
    const model = record?.models[0]?.id;
    if (model === undefined || providersQ.data?.canTestConnection !== true) {
      toastSuccess(t('已导入 {name}', { name }));
      return;
    }
    const result = await mutations.testProvider.mutateAsync({ id, model }).catch(() => null);
    if (result === null) {
      toastError(t('{name} 已导入，测试未完成', { name }), null);
      return;
    }
    writeProviderCheck(id, model, result);
    void reconcileProviderList(id, result.configurationFingerprint);
    if (result.status === 'ok') {
      toastSuccess(t('{name} 已导入，连接正常', { name }));
      return;
    }
    toastError(
      t('{name} 测试未通过：{reason}', {
        name,
        reason: t(FAILURE_SENTENCE[result.failure ?? 'upstream']),
      }),
      null,
    );
  };
  const foundImport = useFoundProviderImport({
    teamId,
    providers,
    onImported: importedProvider,
  });

  const actionsFor = (record: ProviderRecord): ProviderEditActions => {
    const statusView = teamProviderStatusView(record, connections, providerChecks[record.id], t);
    const isOAuth = (PROVIDER_OAUTH_PRESET_IDS as readonly string[]).includes(record.providerId);
    const needsOAuthSignIn = isOAuth && (statusView.tone === 'fail' || statusView.tone === 'warn');
    if (!live) {
      return {
        patch: (body) => Promise.resolve({ ...record, ...body }),
        test: (model) => {
          if (record.configurationFingerprint === undefined)
            return Promise.resolve(SAMPLE_TEST_RESULT);
          const result = {
            ...SAMPLE_TEST_RESULT,
            configurationFingerprint: record.configurationFingerprint,
          };
          writeProviderCheck(record.id, model, result);
          return Promise.resolve(result);
        },
        listUpstream: () =>
          Promise.resolve({
            status: 'ok' as const,
            models: record.models.map((model) => ({ id: model.id, name: model.name })),
          }),
        ...(needsOAuthSignIn ? { onSignInAgain: () => updateAddView('picker') } : {}),
        remove: () => Promise.resolve(undefined),
      };
    }
    return {
      patch: (body) =>
        mutations.patchProvider.mutateAsync({ id: record.id, body }).catch((error) => {
          toastError(t('保存失败，请重试。'), error);
          throw error;
        }),
      latest: () =>
        client
          .getQueryData<ProvidersEnvelope>(['providers', teamId])
          ?.providers.find((provider) => provider.id === record.id),
      ...(providersQ.data?.canTestConnection === true
        ? {
            test: async (model: string) => {
              const result = await mutations.testProvider.mutateAsync({
                id: record.id,
                model,
              });
              writeProviderCheck(record.id, model, result);
              void reconcileProviderList(record.id, result.configurationFingerprint);
              return result;
            },
            listUpstream: () => mutations.upstreamModels.mutateAsync(record.id),
          }
        : {}),
      ...(needsOAuthSignIn
        ? {
            onSignInAgain: () => {
              if (record.providerId === PROVIDER_CODEX_PRESET.id) {
                updateAddView('codex-sign-in');
                return;
              }
              setConnectError(null);
              mutations.startProviderOAuth.mutate(record.providerId, {
                onSuccess: (data) => window.location.assign(data.authorizationUrl),
                onError: (err) => toastError(t('无法发起登录，请重试。'), err),
              });
            },
            signingInAgain:
              record.providerId !== PROVIDER_CODEX_PRESET.id &&
              mutations.startProviderOAuth.isPending,
          }
        : {}),
      remove: () =>
        mutations.deleteProvider.mutateAsync(record.id).then(
          () => {
            toastSuccess(t('已移除服务商'));
          },
          (error) => {
            toastError(t('移除失败，请重试。'), error);
            throw error;
          },
        ),
      removing: mutations.deleteProvider.isPending,
    };
  };

  const order = live ? (providersQ.data?.order ?? null) : fixtureOrder;
  const reorder = (ids: string[]) => {
    if (!live) {
      setFixtureOrder(ids);
      return;
    }
    saveOrder.mutate(ids, {
      onError: (error) => toastError(t('顺序未能保存，已恢复原来的顺序。'), error),
    });
  };
  const accountHosts = useAccountHosts();
  const resetClock = useResetClock();
  const listed = listedProviders({
    hosts: accountHosts.hosts,
    providers,
    order,
    acpSources: sources,
  });
  const entries = teamEntries(
    listed.teams,
    deadModelIds(sources),
    connections,
    providerChecks,
    actionsFor,
    t,
  );
  const vendorEntries = listed.subscriptions.map((listing): Entry => {
    if (listing.kind === 'acp') {
      const { name, Mark, provider } = listing;
      const models = toModelOptions(sources.filter((s) => s.provider === provider));
      const count = t('{count} 个模型', { count: models.length });
      return {
        item: {
          id: subscriptionKey(listing),
          name,
          Mark,
          secondary: count,
          statusLabel: t('可用'),
          statusGlyph: 'ok',
          tone: 'ok',
        },
        editor: (
          <div className="flex min-w-0 flex-col gap-4">
            <ProviderEditorHead
              Mark={Mark}
              name={name}
              kind={[t('订阅'), count]}
              aside={
                <Link className="text-ui text-link hover:underline" to={COORDINATOR_ROUTING_HREF}>
                  {t('路由与常用')}
                </Link>
              }
            />
            <SettingsCard>
              {models.map((model) => (
                <div
                  key={model.modelId}
                  data-testid="subscription-model"
                  className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-2 text-ui"
                >
                  <ModelIdentity model={{ ...model, catalogName: model.modelName }} />
                  {model.thinkingLevels?.length ? (
                    <span className="text-caption text-content-secondary">
                      {t('思考强度')} ·{' '}
                      {model.thinkingLevels
                        .map((level) => thinkingLevelLabel(level, undefined, t))
                        .join(' / ')}
                    </span>
                  ) : null}
                </div>
              ))}
            </SettingsCard>
          </div>
        ),
      };
    }
    return {
      item: accountVendorItem(listing, accountHosts, t, (ts) => resetClock(ts, now)),
      editor: (
        <AccountVendorDetail
          vendor={listing.vendor}
          accountHosts={accountHosts}
          providers={providers}
          onOpenProvider={(providerId) => setParams({ item: `provider:${providerId}` })}
          onAddProvider={() => updateAddView('picker')}
        />
      ),
    };
  });
  const accountsSettled = !accountHosts.query.isPending && !accountHosts.query.isError;
  const reorderProviders = (nextProviderIds: string[]) => {
    const hasLeadOrder = order?.some((key) => key.startsWith('account:')) === true;
    const leadOrder = accountsSettled
      ? vendorEntries.map((entry) => entry.item.id)
      : (order ?? []).filter((key) => key.startsWith('account:'));
    reorder(hasLeadOrder ? [...leadOrder, ...nextProviderIds] : nextProviderIds);
  };
  const reorderVendors = (nextVendorIds: string[]) => {
    const providerIds = entries.map((entry) => entry.item.id);
    reorder(providerIds.length > 0 ? [...nextVendorIds, ...providerIds] : nextVendorIds);
  };
  const itemParam = searchParams.get('item');
  const selected =
    [...(accountsSettled ? vendorEntries : []), ...entries].find((e) => e.item.id === itemParam) ??
    (accountsSettled ? vendorEntries[0] : entries[0]);

  return (
    <>
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-hidden max-md:h-auto max-md:overflow-visible">
        {live && providersQ.isError && accountsSettled && (
          <p
            data-testid="providers-partial-error"
            role="alert"
            className="m-0 flex flex-none items-center gap-2 px-1 text-ui text-content-secondary"
          >
            {t('服务商未能加载')}
            <Button variant="ghost" size="sm" onClick={() => void providersQ.refetch()}>
              {t('重试')}
            </Button>
          </p>
        )}
        <ProviderPanel
          fixedLayout
          editorBleed={selected?.item.id.startsWith('account:') === true}
          items={entries.map((e) => e.item)}
          {...(accountsSettled
            ? {
                lead: { caption: t('订阅'), items: vendorEntries.map((e) => e.item) },
                caption: t('API key'),
              }
            : {})}
          selectedId={selected?.item.id ?? null}
          onSelect={(id) => setParams({ item: id })}
          onReorder={reorderProviders}
          onReorderLead={reorderVendors}
          footer={
            <Button
              variant="ghost"
              size="sm"
              className="w-full justify-start gap-2 text-content-secondary hover:text-foreground pointer-coarse:h-11 pointer-coarse:min-h-11"
              data-testid="routing-add-provider"
              onMouseEnter={preloadAddProviderFlow}
              onFocus={preloadAddProviderFlow}
              onClick={() => updateAddView('picker')}
            >
              <Plus aria-hidden className="size-4" />
              {t('添加服务商')}
            </Button>
          }
          empty={
            <QueryBoundary
              query={live ? mergeQueries(accountHosts.query, providersQ) : undefined}
              isEmpty
              loadingLabel={t('正在加载服务商')}
              errorTitle={t('服务商未能加载')}
              // Once accounts load, the subscription vendors are always listed, so this slot only ever loads or fails.
              empty={null}
            >
              {null}
            </QueryBoundary>
          }
        >
          {selected?.editor}
        </ProviderPanel>
      </div>
      <AccountDialogsHost />
      {addFlowMounted && (
        <Suspense fallback={null}>
          <AddProviderFlow
            teamId={teamId}
            live={live}
            view={addView}
            onViewChange={updateAddView}
            {...(live ? { found: foundImport } : {})}
            connectError={connectError}
            onConnectError={setConnectError}
          />
        </Suspense>
      )}
    </>
  );
}
