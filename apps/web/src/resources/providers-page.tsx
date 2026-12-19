import {
  type AccountVendor,
  type ModelSource,
  PROVIDER_CODEX_PRESET,
  PROVIDER_OAUTH_PRESET_IDS,
  type ProviderRecord,
  type ProviderTestResult,
  type RoutingConnection,
  type TeamProviderTestResult,
} from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Plug, Plus } from 'lucide-react';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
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
import { accountVendorItem } from '../components/accounts/accounts-vendor-panel.js';
import { EmptyState } from '../components/empty-state.js';
import { vendorOfOption } from '../components/model-select-core.js';
import { useFoundProviderImport } from '../components/providers/found-providers.js';
import { type ProviderItem, ProviderPanel } from '../components/providers/provider-panel.js';
import { mergeQueries, QueryBoundary } from '../components/query-state.js';
import { retryableLazy } from '../components/subtree-error-boundary.js';
import { Button } from '../components/ui/button.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import type { ModelOption } from '../fixtures/records.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { oauthReasonCopy } from '../i18n/oauth-reason.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { useEmbeddedShellActive } from '../pages/embedded-shell.js';
import type { AddProviderView } from './add-provider-flow.js';
import { listedProviders, type TeamListing } from './listed-providers.js';
import {
  applyListResponse,
  initialProviderRefresh,
  issueCheckGeneration,
  needsProviderList,
  type ProviderRefreshState,
  type ProviderRowChecks,
  recordProviderResult,
} from './provider-check-state.js';
import { ProviderDetail, type ProviderDetailSource } from './provider-detail.js';
import {
  FAILURE_SENTENCE,
  type ProviderEditActions,
  providerStatusParts,
} from './provider-editors.js';
import { providerRowStatus, teamProviderStatusView } from './subscription-detail.js';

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
  source: ProviderDetailSource;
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

function vendorModels(options: readonly ModelOption[], vendor: AccountVendor): ModelOption[] {
  const seen = new Set<string>();
  return options.filter((option) => {
    if (vendorOfOption(option) !== vendor || seen.has(option.modelId)) return false;
    seen.add(option.modelId);
    return true;
  });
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
        secondary: providerStatusParts(record)
          .map((part) => t(part))
          .join(' · '),
        Mark,
        ...status,
      },
      source: {
        kind: 'key',
        record,
        deadModels,
        actions: actionsFor(record),
      },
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
  const listed = listedProviders({ hosts: accountHosts.hosts, providers, order });
  const [addedVendor, setAddedVendor] = useState<AccountVendor | null>(null);
  const addedListed =
    addedVendor !== null && listed.vendors.some((listing) => listing.vendor === addedVendor);
  useEffect(() => {
    if (!addedListed || addedVendor === null) return;
    setAddedVendor(null);
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        params.set('item', `account:${addedVendor}`);
        return params;
      },
      { replace: true },
    );
  }, [addedListed, addedVendor, setSearchParams]);
  const entries = teamEntries(
    listed.teams,
    deadModelIds(sources),
    connections,
    providerChecks,
    actionsFor,
    t,
  );
  const options = toModelOptions(sources);
  const vendorEntries = listed.vendors.map(
    (listing): Entry => ({
      item: accountVendorItem(listing, accountHosts, t, (ts) => resetClock(ts, now)),
      source: {
        kind: 'subscription',
        vendor: listing.vendor,
        accountHosts,
        providers,
        models: vendorModels(options, listing.vendor),
        onOpenProvider: (providerId) => setParams({ item: `provider:${providerId}` }),
      },
    }),
  );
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
    (accountsSettled ? (vendorEntries[0] ?? entries[0]) : entries[0]);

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
          items={entries.map((e) => e.item)}
          {...(accountsSettled
            ? {
                lead: { caption: t('订阅'), items: vendorEntries.map((e) => e.item) },
                caption: t('API key'),
              }
            : {})}
          selectedId={selected?.item.id ?? null}
          onSelect={(id) => {
            setAddedVendor(null);
            setParams({ item: id });
          }}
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
              empty={
                <EmptyState
                  testId="providers-empty"
                  icon={Plug}
                  title={t('暂无服务商')}
                  action={{
                    label: t('添加服务商'),
                    onClick: () => updateAddView('picker'),
                    testId: 'routing-add-provider',
                  }}
                />
              }
            >
              {null}
            </QueryBoundary>
          }
        >
          {selected !== undefined && <ProviderDetail source={selected.source} />}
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
            onAccountVendor={setAddedVendor}
          />
        </Suspense>
      )}
    </>
  );
}
