import type { ChiefGetResponse, ConversationModel, TopModel } from '@cairn/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import type { ModelOption } from '../fixtures/records.js';
import { RESOURCES } from '../fixtures/resources.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { api } from './client.js';
import { useFrequentModels } from './frequent-models.js';
import { useChief, useModelSources } from './hooks.js';
import { toModelOptions } from './mappers.js';
import { useLiveData } from './provider.js';

export interface ModelControl {
  model: ConversationModel | null;
  noModel: boolean;
  choose: (model: TopModel | null) => void;
}

export function useModelCatalog(enabled = true): {
  options: ModelOption[];
  favorites: TopModel[];
  ready: boolean;
  loading: boolean;
} {
  const { live, teamId } = useLiveData();
  const [params] = useSearchParams();
  const sourcesQ = useModelSources(teamId, live && enabled);
  const favoritesQ = useFrequentModels(teamId, live && enabled);
  if (live) {
    return {
      options: toModelOptions(sourcesQ.data?.sources ?? []),
      favorites: favoritesQ.data?.models ?? [],
      ready: sourcesQ.data !== undefined,
      loading: sourcesQ.isPending || favoritesQ.isPending,
    };
  }
  const fixture = resolveScenario(params);
  return {
    options: toModelOptions(fixture.resources?.providerSources ?? RESOURCES.providerSources),
    favorites: fixture.resources?.topModels ?? [],
    ready: true,
    loading: false,
  };
}

function useFixtureModel(enabled: boolean): {
  model: ConversationModel | null;
  choose: (model: TopModel | null) => void;
} {
  const { options } = useModelCatalog(enabled);
  const [params] = useSearchParams();
  const [choice, setChoice] = useState<TopModel | null>(null);
  const first = options[0];
  if (!enabled || first === undefined) return { model: null, choose: setChoice };
  const fallback = { provider: first.provider, modelId: first.modelId };
  return {
    model: {
      choice,
      next: choice === null ? fallback : { provider: choice.provider, modelId: choice.modelId },
      projectDefault: fallback,
      fromNextTurn: false,
      out: resolveScenario(params).modelOut ?? null,
    },
    choose: setChoice,
  };
}

function optimistic(prior: ConversationModel, choice: TopModel | null): ConversationModel {
  return {
    ...prior,
    choice,
    next:
      choice === null
        ? prior.projectDefault
        : { provider: choice.provider, modelId: choice.modelId },
  };
}

function isConversationModel(value: unknown): value is ConversationModel {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'next' in value &&
    'choice' in value
  );
}

export function useThreadModelControl(
  threadId: string | null,
  noModel: boolean,
): ModelControl | null {
  const { live, teamId } = useLiveData();
  const qc = useQueryClient();
  const chiefQ = useChief(teamId, live, threadId);
  const fixture = useFixtureModel(!live);
  const key = ['chief', teamId, threadId];
  const save = useMutation({
    meta: { action: '切换模型' },
    mutationFn: (choice: TopModel | null) =>
      api.put<ConversationModel>(`/api/teams/${teamId}/chief/threads/${threadId}/model`, {
        model: choice,
      }),
    onMutate: async (choice) => {
      await qc.cancelQueries({ queryKey: key });
      const prior = qc.getQueryData<ChiefGetResponse>(key);
      if (prior?.conversationModel != null) {
        qc.setQueryData(key, {
          ...prior,
          conversationModel: optimistic(prior.conversationModel, choice),
        });
      }
      return { prior };
    },
    onError: (_error, _choice, context) => {
      if (context?.prior !== undefined) qc.setQueryData(key, context.prior);
    },
    onSuccess: (saved) => {
      qc.setQueryData<ChiefGetResponse>(key, (prior) =>
        prior === undefined ? prior : { ...prior, conversationModel: saved },
      );
      void qc.invalidateQueries({ queryKey: ['chief', teamId] });
      void qc.invalidateQueries({ queryKey: ['model-choices'] });
    },
  });
  if (!live) {
    return {
      model: fixture.model,
      noModel,
      choose: fixture.choose,
    };
  }
  if (threadId === null) return null;
  const rawModel = chiefQ.data?.conversationModel;
  const model = isConversationModel(rawModel) ? rawModel : null;
  if (model === null && !noModel) return null;
  return {
    model,
    noModel,
    choose: (choice) => save.mutate(choice),
  };
}

/**
 * A task's model, picked in the same picker as a Coordinator thread's: its override (`todo.routeOverride.model`) is
 * read from and saved to `/api/todos/:id/model`, and the task's next turn runs on it.
 */
export function useTaskModelControl(todoId: string | null): ModelControl | null {
  return useScopedModelControl(
    'task-model',
    todoId,
    `/api/todos/${encodeURIComponent(todoId ?? '')}/model`,
  );
}

export function useSessionModelControl(sessionId: string | null): ModelControl | null {
  return useScopedModelControl(
    'session-model',
    sessionId,
    `/api/oar/sessions/${encodeURIComponent(sessionId ?? '')}/model`,
  );
}

function useScopedModelControl(
  scope: 'task-model' | 'session-model',
  id: string | null,
  path: string,
): ModelControl | null {
  const { live, teamId } = useLiveData();
  const qc = useQueryClient();
  const fixture = useFixtureModel(!live && id !== null);
  const key = [scope, teamId, id];
  const modelQ = useQuery({
    queryKey: key,
    queryFn: () => api.get<ConversationModel>(path),
    enabled: live && id !== null,
    staleTime: 30_000,
  });
  const save = useMutation({
    meta: { action: '切换模型' },
    mutationFn: (choice: TopModel | null) => api.put<ConversationModel>(path, { model: choice }),
    onMutate: async (choice) => {
      await qc.cancelQueries({ queryKey: key });
      const prior = qc.getQueryData<ConversationModel>(key);
      if (prior !== undefined) qc.setQueryData(key, optimistic(prior, choice));
      return { prior };
    },
    onError: (_error, _choice, context) => {
      if (context?.prior !== undefined) qc.setQueryData(key, context.prior);
    },
    onSuccess: (saved) => {
      qc.setQueryData(key, saved);
      void qc.invalidateQueries({ queryKey: ['oar-session'] });
      void qc.invalidateQueries({ queryKey: ['todos', teamId] });
    },
  });
  if (id === null) return null;
  if (!live) return { model: fixture.model, noModel: false, choose: fixture.choose };
  const model = isConversationModel(modelQ.data) ? modelQ.data : null;
  if (model === null) return null;
  return { model, noModel: false, choose: (choice) => save.mutate(choice) };
}
