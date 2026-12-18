import type { ConversationModel } from '@cairn/shared';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../api/client.js';
import { oarSessionQuery } from '../api/runner-accounts.js';
import { prefetchNewestPage } from './newest-page.js';
import { sharedStreamCache } from './stream-cache.js';

const MODEL_STALE_MS = 30_000;

export function prefetchWorkerSession(
  queryClient: QueryClient,
  input: {
    teamId: string | undefined;
    todoId: string | null;
    sessionId: string | null;
  },
): void {
  sharedStreamCache().warm?.();
  if (input.sessionId !== null) {
    prefetchNewestPage(input.sessionId);
    void queryClient.prefetchQuery(oarSessionQuery(input.sessionId));
  }
  if (input.teamId !== undefined && input.todoId !== null) {
    const todoId = input.todoId;
    void queryClient.prefetchQuery({
      queryKey: ['task-model', input.teamId, todoId],
      queryFn: () => api.get<ConversationModel>(`/api/todos/${encodeURIComponent(todoId)}/model`),
      staleTime: MODEL_STALE_MS,
    });
  }
}

export function prefetchHelperSession(
  queryClient: QueryClient,
  input: {
    teamId: string | undefined;
    helperSessionId: string;
  },
): void {
  sharedStreamCache().warm?.();
  prefetchNewestPage(input.helperSessionId);
  void queryClient.prefetchQuery(oarSessionQuery(input.helperSessionId));
  if (input.teamId !== undefined) {
    const helperSessionId = input.helperSessionId;
    void queryClient.prefetchQuery({
      queryKey: ['session-model', input.teamId, helperSessionId],
      queryFn: () =>
        api.get<ConversationModel>(
          `/api/oar/sessions/${encodeURIComponent(helperSessionId)}/model`,
        ),
      staleTime: MODEL_STALE_MS,
    });
  }
}
