import {
  extractBoardMentions,
  type PostTodoBoardMessageBody,
  type PostTodoBoardMessageResponse,
  postTodoBoardMessageResponseSchema,
  type TodoBoardMember,
  type TodoBoardMessage,
  type TodoBoardResponse,
  type TodoSwarmSummary,
  todoBoardResponseSchema,
} from '@cairn/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';
import { resolveScenario } from '../fixtures/scenario.js';
import { api } from './client.js';
import { useLiveData } from './provider.js';
import {
  mergeBoardMessage,
  patchTodoSwarmSummary,
  todoBoardQueryKey,
} from './team-stream-cache.js';

const fixtureBoardOverrides = new Map<string, TodoBoardResponse>();
const fixtureBoardListeners = new Set<() => void>();
let fixtureBoardVersion = 0;

function subscribeFixtureBoards(listener: () => void): () => void {
  fixtureBoardListeners.add(listener);
  return () => fixtureBoardListeners.delete(listener);
}

function fixtureBoardSnapshot(): number {
  return fixtureBoardVersion;
}

function emitFixtureBoardChange(): void {
  fixtureBoardVersion += 1;
  for (const listener of fixtureBoardListeners) listener();
}

function fixtureBoardKey(search: string, todoId: string): string {
  return `${search}::${todoId}`;
}

export function useFixtureSwarmSummary(
  todoId: string,
  fallback: TodoSwarmSummary | null | undefined,
): TodoSwarmSummary | null | undefined {
  const { live } = useLiveData();
  const { search } = useLocation();
  useSyncExternalStore(subscribeFixtureBoards, fixtureBoardSnapshot, fixtureBoardSnapshot);
  if (live) return fallback;
  const override = fixtureBoardOverrides.get(fixtureBoardKey(search, todoId));
  return override?.summary ?? fallback;
}

async function fetchTodoBoard(
  todoId: string,
  since = 0,
  limit = 200,
  signal?: AbortSignal,
): Promise<TodoBoardResponse> {
  const qs = new URLSearchParams({ since: String(since), limit: String(limit) });
  const raw = await api.get<unknown>(
    `/api/todos/${encodeURIComponent(todoId)}/board?${qs.toString()}`,
    signal,
  );
  return todoBoardResponseSchema.parse(raw);
}

async function postTodoBoardMessage(
  todoId: string,
  body: PostTodoBoardMessageBody,
): Promise<PostTodoBoardMessageResponse> {
  const raw = await api.post<unknown>(`/api/todos/${encodeURIComponent(todoId)}/board`, body);
  return postTodoBoardMessageResponseSchema.parse(raw);
}

function emptyBoard(todoId: string): TodoBoardResponse {
  return {
    todoId,
    head: 0,
    summary: null,
    members: [],
    messages: [],
  };
}

function appendFixtureMessage(
  search: string,
  todoId: string,
  base: TodoBoardResponse,
  body: PostTodoBoardMessageBody,
): PostTodoBoardMessageResponse {
  const mentions = extractBoardMentions(body.body, body.mentions);
  const nextSeq = base.head + 1;
  const now = Date.now();
  const message: TodoBoardMessage = {
    id: `fixture-board-msg-${nextSeq}`,
    seq: nextSeq,
    todoId,
    senderKind: 'owner',
    senderName: 'owner',
    sessionId: null,
    mentions,
    statusTag: body.statusTag ?? 'note',
    body: body.body.trim(),
    attachmentIds: body.attachmentIds ?? [],
    createdAt: now,
  };
  const members: TodoBoardMember[] = base.members.map((member) =>
    mentions.includes(member.name.toLowerCase()) ? { ...member, state: 'working' } : member,
  );
  const prevSummary = base.summary;
  const stage = mentions.includes('verifier')
    ? 'verifying'
    : mentions.includes('author')
      ? 'authoring'
      : (prevSummary?.stage ?? 'authoring');
  const summary: TodoSwarmSummary = {
    stage,
    ...(prevSummary?.tier !== undefined ? { tier: prevSummary.tier } : {}),
    messageCount: base.messages.length + 1,
    bounceRound: prevSummary?.bounceRound ?? 0,
    ...(prevSummary?.maxBounceRounds !== undefined
      ? { maxBounceRounds: prevSummary.maxBounceRounds }
      : {}),
    lastSeq: nextSeq,
    lastActivityAt: now,
    ...(prevSummary?.verifierSessionId !== undefined
      ? { verifierSessionId: prevSummary.verifierSessionId }
      : {}),
    members,
  };
  const nextBoard = mergeBoardMessage(base, todoId, {
    message,
    head: nextSeq,
    summary,
    members,
  });
  fixtureBoardOverrides.set(fixtureBoardKey(search, todoId), nextBoard);
  emitFixtureBoardChange();
  return { message, head: nextSeq, summary, members };
}

export function useTodoBoard(todoId: string | null, enabled = true) {
  const { live } = useLiveData();
  const { search } = useLocation();
  useSyncExternalStore(subscribeFixtureBoards, fixtureBoardSnapshot, fixtureBoardSnapshot);
  const query = useQuery<TodoBoardResponse>({
    queryKey: todoBoardQueryKey(todoId ?? ''),
    queryFn: ({ signal }) => fetchTodoBoard(todoId ?? '', 0, 200, signal),
    enabled: live && enabled && todoId !== null && todoId !== '',
    staleTime: 10_000,
  });
  if (!live) {
    const key = todoId !== null ? fixtureBoardKey(search, todoId) : '';
    const seeded =
      todoId !== null
        ? (fixtureBoardOverrides.get(key) ??
          resolveScenario(new URLSearchParams(search)).swarmBoards?.[todoId] ??
          emptyBoard(todoId))
        : undefined;
    return {
      data: seeded,
      isPending: false,
      isError: false,
      isFetching: false,
      refetch: () => Promise.resolve({ data: seeded }),
    };
  }
  return query;
}

export function usePostTodoBoardMessage(todoId: string, teamId?: string) {
  const { live } = useLiveData();
  const { search } = useLocation();
  const qc = useQueryClient();
  return useMutation<PostTodoBoardMessageResponse, Error, PostTodoBoardMessageBody>({
    mutationFn: async (body) => {
      if (!live) {
        const key = fixtureBoardKey(search, todoId);
        const current =
          fixtureBoardOverrides.get(key) ??
          resolveScenario(new URLSearchParams(search)).swarmBoards?.[todoId] ??
          emptyBoard(todoId);
        return appendFixtureMessage(search, todoId, current, body);
      }
      return postTodoBoardMessage(todoId, body);
    },
    onSuccess: (result) => {
      if (!live) return;
      qc.setQueryData<TodoBoardResponse>(todoBoardQueryKey(todoId), (current) =>
        mergeBoardMessage(current, todoId, {
          message: result.message,
          head: result.head,
          summary: result.summary,
          members: result.members,
        }),
      );
      if (teamId !== undefined) {
        patchTodoSwarmSummary(qc, teamId, todoId, result.summary);
      }
    },
  });
}
