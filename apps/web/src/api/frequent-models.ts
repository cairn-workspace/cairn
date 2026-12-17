import type { TopModel, TopModelsEnvelope } from '@cairn/shared';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client.js';

export const FREQUENT_MODELS_KEY = 'frequent-models';

export const frequentModelsQuery = (teamId: string | undefined) => ({
  queryKey: [FREQUENT_MODELS_KEY, teamId] as const,
  queryFn: () => api.get<TopModelsEnvelope>(`/api/teams/${teamId}/top-models`),
  staleTime: 60_000,
});

export function useFrequentModels(teamId: string | undefined, live: boolean) {
  return useQuery({
    ...frequentModelsQuery(teamId),
    enabled: live && teamId !== undefined,
  });
}

const pendingSaves = new Map<string, Promise<TopModelsEnvelope>>();
const savedEnvelopes = new Map<string, TopModelsEnvelope>();

function latestEnvelope(
  saved: TopModelsEnvelope | undefined,
  cached: TopModelsEnvelope | undefined,
): TopModelsEnvelope | undefined {
  if (saved === undefined) return cached;
  if (cached === undefined) return saved;
  if (saved.updatedAt === null) return cached;
  if (cached.updatedAt === null) return saved;
  return cached.updatedAt >= saved.updatedAt ? cached : saved;
}

export function saveFrequentModels(
  client: QueryClient,
  key: readonly unknown[],
  teamId: string,
  models: TopModel[],
): Promise<TopModelsEnvelope> {
  const prior = pendingSaves.get(teamId) ?? Promise.resolve();
  const run = prior
    .catch((error: unknown) => {
      console.warn('cairn: previous frequent-model save failed', error);
    })
    .then(async () => {
      const current = latestEnvelope(
        savedEnvelopes.get(teamId),
        client.getQueryData<TopModelsEnvelope>(key),
      );
      try {
        const saved = await api.put<TopModelsEnvelope>(`/api/teams/${teamId}/top-models`, {
          models,
          updatedAt: current?.updatedAt ?? null,
        });
        savedEnvelopes.set(teamId, saved);
        return saved;
      } catch (error) {
        savedEnvelopes.delete(teamId);
        throw error;
      }
    });
  const tracked = run.finally(() => {
    if (pendingSaves.get(teamId) === tracked) {
      pendingSaves.delete(teamId);
      savedEnvelopes.delete(teamId);
    }
  });
  pendingSaves.set(teamId, tracked);
  return tracked;
}

export function useFrequentModelsMutations(teamId: string | undefined) {
  const client = useQueryClient();
  const key = [FREQUENT_MODELS_KEY, teamId];
  const store = (data: TopModelsEnvelope) => client.setQueryData(key, data);
  return {
    put: useMutation({
      mutationKey: [FREQUENT_MODELS_KEY, teamId],
      meta: { action: '保存常用模型' },
      mutationFn: (models: TopModel[]) => saveFrequentModels(client, key, teamId ?? '', models),
      onMutate: (models) => {
        const previous = client.getQueryData<TopModelsEnvelope>(key);
        store({ models, updatedAt: previous?.updatedAt ?? null });
        void client.cancelQueries({ queryKey: key });
        return { previous };
      },
      onSuccess: (saved) => {
        if (client.isMutating({ mutationKey: [FREQUENT_MODELS_KEY, teamId] }) <= 1) {
          store(saved);
        }
      },
      onError: (_error, _models, context) => {
        if (context?.previous !== undefined) store(context.previous);
        void client.invalidateQueries({ queryKey: key });
      },
    }),
  };
}
