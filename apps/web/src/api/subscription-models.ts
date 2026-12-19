import {
  type AccountVendor,
  type ModelSourcesEnvelope,
  modelSourceVendor,
  type ProviderModel,
  type ProviderTestResult,
  type SubscriptionModelsRecord,
  subscriptionModelsRecordSchema,
  type UpstreamModelsResult,
} from '@cairn/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { resolveScenario } from '../fixtures/scenario.js';
import type { ModelListActions } from '../resources/provider-editors.js';
import { useLiveData } from './provider.js';
import { rpcClient, unwrapRpc } from './rpc.js';

const FIXTURE_CHECK: ProviderTestResult = {
  status: 'ok',
  reason: null,
  failure: null,
  httpStatus: null,
  detail: null,
  latencyMs: 1800,
};

function discovered(
  sources: ModelSourcesEnvelope['sources'],
  vendor: AccountVendor,
): SubscriptionModelsRecord {
  const catalog = new Map<string, { id: string; name: string }>();
  const hosts = new Set<string>();
  for (const source of sources) {
    if (modelSourceVendor(source) !== vendor) continue;
    for (const model of source.models) {
      if (!catalog.has(model.id)) catalog.set(model.id, { id: model.id, name: model.name });
    }
    if (source.models.length > 0) hosts.add(source.hostname);
  }
  return {
    vendor,
    models: [...catalog.values()],
    chosen: false,
    missing: [],
    hosts: [...hosts],
    testable: true,
    updatedAt: 0,
  };
}

const subscriptionModelsKey = (teamId: string | undefined, vendor: AccountVendor) =>
  ['subscription-models', teamId, vendor] as const;

export function useSubscriptionModels(vendor: AccountVendor): {
  record: SubscriptionModelsRecord | undefined;
  actions: ModelListActions<SubscriptionModelsRecord>;
} {
  const { live, teamId } = useLiveData();
  const client = useQueryClient();
  const [searchParams] = useSearchParams();
  const [fixtureRecord, setFixtureRecord] = useState(() =>
    discovered(resolveScenario(searchParams).resources?.providerSources ?? [], vendor),
  );
  const team = teamId ?? '';
  const key = subscriptionModelsKey(teamId, vendor);
  const query = useQuery({
    queryKey: key,
    queryFn: async () =>
      subscriptionModelsRecordSchema.safeParse(
        await unwrapRpc(
          rpcClient.api.teams[':id']['subscription-models'][':vendor'].$get({
            param: { id: team, vendor },
          }),
        ),
      ).data ?? null,
    enabled: live && teamId !== undefined,
  });
  if (!live) {
    return {
      record: fixtureRecord,
      actions: {
        patchModels: (models: ProviderModel[]) => {
          const next = { ...fixtureRecord, models, chosen: true, updatedAt: Date.now() };
          setFixtureRecord(next);
          return Promise.resolve(next);
        },
        latest: () => fixtureRecord,
        ...(fixtureRecord.testable ? { test: () => Promise.resolve(FIXTURE_CHECK) } : {}),
        listUpstream: () =>
          Promise.resolve({
            status: 'ok',
            models: discovered(
              resolveScenario(searchParams).resources?.providerSources ?? [],
              vendor,
            ).models,
          } satisfies UpstreamModelsResult),
      },
    };
  }
  const record = query.data ?? undefined;
  return {
    record,
    actions: {
      patchModels: async (models: ProviderModel[]) => {
        const saved = await unwrapRpc(
          rpcClient.api.teams[':id']['subscription-models'][':vendor'].$put({
            param: { id: team, vendor },
            json: { models: models.map((model) => model.id) },
          }),
        );
        client.setQueryData(key, saved);
        for (const queryKey of [['model-sources', teamId], ['model-choices'], ['chief', teamId]]) {
          void client.invalidateQueries({ queryKey });
        }
        return saved;
      },
      latest: () => client.getQueryData<SubscriptionModelsRecord>(key),
      ...(record?.testable === true
        ? {
            test: (model: string) =>
              unwrapRpc(
                rpcClient.api.teams[':id']['subscription-models'][':vendor'].test.$post({
                  param: { id: team, vendor },
                  json: { model },
                }),
              ),
          }
        : {}),
      listUpstream: () =>
        unwrapRpc(
          rpcClient.api.teams[':id']['subscription-models'][':vendor'].upstream.$get({
            param: { id: team, vendor },
          }),
        ),
    },
  };
}
