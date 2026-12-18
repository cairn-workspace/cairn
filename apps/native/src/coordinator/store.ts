import type {
  ChiefGetResponse,
  ChiefThread,
  ConversationMessagesResponse,
  ProjectRecord,
} from '@cairn/shared';
import { batch, computed, effect, localeSettings, signal, untracked } from 'nsh';
import { activityStore } from '../../../web/src/api/activity.js';
import { liveTextStore, liveThinkingStore } from '../../../web/src/api/live-thinking.js';
import type { MessageRow } from '../../../web/src/api/mappers.js';
import {
  promoteStartingTasks,
  type TasksView,
  tasksFromQuery,
} from '../../../web/src/board/tasks-sections.js';
import { threadTurnInFlight } from '../../../web/src/chief/orchestration-inflight.js';
import { createOutbox, type OutboxEntry } from '../../../web/src/chief/outbox.js';
import type { SnapshotKey } from '../core/invalidation.js';
import { hostFile } from '../shell/hostStore.js';
import { readDeviceToken } from '../shell/hosts.js';
import { hostOrigin, lang } from '../shell/state.js';
import { type ConversationEvent, type Session, startSession } from './session.js';

export interface ThreadMessages {
  rows: MessageRow[];
  cursor: string | null;
  loaded: boolean;
  loadingOlder: boolean;
  olderFailed: boolean;
  error: string | null;
}

type TasksQuery = Parameters<typeof tasksFromQuery>[0];

const THREADS_INFLIGHT_POLL_MS = 3_000;
const KEEP_THREADS = 8;
const EMPTY_THREAD: ThreadMessages = {
  rows: [],
  cursor: null,
  loaded: false,
  loadingOlder: false,
  olderFailed: false,
  error: null,
};

export const session = signal<Session | null>(null);
export const threads = signal<ChiefThread[] | null>(null);
export const projects = signal<ProjectRecord[] | null>(null);
const tasksQuery = signal<TasksQuery | null>(null);
const chiefEnvs = signal<ReadonlyMap<string, ChiefGetResponse>>(new Map());
const chiefErrors = signal<ReadonlyMap<string, string>>(new Map());
const threadMessages = signal<ReadonlyMap<string, ThreadMessages>>(new Map());
export const liveTick = signal(0, { equals: false });
export const outboxTick = signal(0, { equals: false });
export const sendInFlight = signal<string | null>(null);

export const teamId = computed(() => session()?.bootstrap()?.teamId ?? null);
export const connection = computed(() => session()?.connection() ?? 'connecting');

export const tasksView = computed<TasksView>(() =>
  promoteStartingTasks(tasksFromQuery(tasksQuery() ?? undefined), threads() ?? undefined),
);

const chiefKey = (threadId: string | null) => threadId ?? '';

export function chiefEnvFor(threadId: string | null): ChiefGetResponse | null {
  return chiefEnvs().get(chiefKey(threadId)) ?? null;
}

export function chiefErrorFor(threadId: string | null): string | null {
  return chiefErrors().get(chiefKey(threadId)) ?? null;
}

export function messagesOf(threadId: string): ThreadMessages {
  return threadMessages().get(threadId) ?? EMPTY_THREAD;
}

function setThread(threadId: string, change: (current: ThreadMessages) => ThreadMessages): void {
  const map = new Map(threadMessages());
  const next = change(map.get(threadId) ?? EMPTY_THREAD);
  map.delete(threadId);
  map.set(threadId, next);
  while (map.size > KEEP_THREADS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined || oldest === followedThread) break;
    map.delete(oldest);
  }
  threadMessages.set(map);
}

const inflight = new Map<string, Promise<void>>();

function once(key: string, run: () => Promise<void>): Promise<void> {
  const running = inflight.get(key);
  if (running !== undefined) return running;
  const started = run().finally(() => inflight.delete(key));
  inflight.set(key, started);
  return started;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function refreshThreads(): Promise<void> {
  const s = session();
  const team = teamId();
  if (s === null || team === null) return Promise.resolve();
  return once('threads', async () => {
    const rows = await s.client.getJson<ChiefThread[]>(`/api/teams/${team}/chief/threads`);
    threads.set(rows);
  }).catch(() => undefined);
}

export function refreshProjects(): Promise<void> {
  const s = session();
  const team = teamId();
  if (s === null || team === null) return Promise.resolve();
  return once('projects', async () => {
    const rows = await s.client.getJson<ProjectRecord[]>(
      `/api/projects?teamId=${encodeURIComponent(team)}&includeArchived=1`,
    );
    projects.set(rows);
  }).catch(() => undefined);
}

export function refreshTasks(): Promise<void> {
  const s = session();
  const team = teamId();
  if (s === null || team === null) return Promise.resolve();
  return once('tasks', async () => {
    const data = await s.client.getJson<TasksQuery>(
      `/api/tasks?teamId=${encodeURIComponent(team)}&sectioned=1`,
    );
    tasksQuery.set(data);
  }).catch(() => undefined);
}

export function refreshChief(threadId: string | null): Promise<void> {
  const s = session();
  const team = teamId();
  if (s === null || team === null) return Promise.resolve();
  const key = chiefKey(threadId);
  return once(`chief:${key}`, async () => {
    try {
      const env = await s.client.getJson<ChiefGetResponse>(
        `/api/teams/${team}/chief${threadId === null ? '' : `?threadId=${encodeURIComponent(threadId)}`}`,
      );
      batch(() => {
        chiefEnvs.set(new Map(chiefEnvs()).set(key, env));
        if (chiefErrors().has(key)) {
          const errors = new Map(chiefErrors());
          errors.delete(key);
          chiefErrors.set(errors);
        }
      });
    } catch (error) {
      chiefErrors.set(new Map(chiefErrors()).set(key, errorText(error)));
    }
  });
}

function mergeNewest(
  current: ThreadMessages,
  page: MessageRow[],
  nextCursor: string | null,
): ThreadMessages {
  const first = page[0];
  if (first === undefined) return { ...current, rows: [], cursor: null, loaded: true, error: null };
  const at = current.rows.findIndex((row) => row.id === first.id);
  if (at < 0) return { ...current, rows: page, cursor: nextCursor, loaded: true, error: null };
  return { ...current, rows: [...current.rows.slice(0, at), ...page], loaded: true, error: null };
}

export function refreshMessages(threadId: string): Promise<void> {
  const s = session();
  if (s === null) return Promise.resolve();
  return once(`messages:${threadId}`, async () => {
    try {
      const page = await s.client.getJson<ConversationMessagesResponse>(
        `/api/conversations/${encodeURIComponent(threadId)}/messages`,
      );
      const cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
      setThread(threadId, (current) => mergeNewest(current, page.messages as MessageRow[], cursor));
    } catch (error) {
      setThread(threadId, (current) => ({ ...current, error: errorText(error) }));
    }
  });
}

export function loadOlder(threadId: string): void {
  const s = session();
  const current = messagesOf(threadId);
  if (s === null || current.cursor === null || current.loadingOlder) return;
  const cursor = current.cursor;
  setThread(threadId, (thread) => ({ ...thread, loadingOlder: true, olderFailed: false }));
  void s.client
    .getJson<ConversationMessagesResponse>(
      `/api/conversations/${encodeURIComponent(threadId)}/messages?before=${encodeURIComponent(cursor)}`,
    )
    .then(
      (page) =>
        setThread(threadId, (thread) => {
          const known = new Set(thread.rows.map((row) => row.id));
          const older = (page.messages as MessageRow[]).filter((row) => !known.has(row.id));
          return {
            ...thread,
            rows: [...older, ...thread.rows],
            cursor: typeof page.nextCursor === 'string' ? page.nextCursor : null,
            loadingOlder: false,
          };
        }),
      () =>
        setThread(threadId, (thread) => ({ ...thread, loadingOlder: false, olderFailed: true })),
    );
}

function cacheMessage(threadId: string, row: MessageRow): void {
  setThread(threadId, (thread) => {
    const at = thread.rows.findIndex((existing) => existing.id === row.id);
    if (at >= 0) {
      const rows = thread.rows.slice();
      rows[at] = row;
      return { ...thread, rows };
    }
    return { ...thread, rows: [...thread.rows, row] };
  });
}

export function upsertThread(thread: ChiefThread): void {
  const current = threads() ?? [];
  const at = current.findIndex((row) => row.id === thread.id);
  threads.set(
    at < 0 ? [...current, thread] : current.map((row) => (row.id === thread.id ? thread : row)),
  );
}

export const outbox = createOutbox({
  reconnect: (retry) => {
    let was = connection() === 'live';
    const timer = setInterval(() => {
      const now = connection() === 'live';
      if (now && !was) retry();
      was = now;
    }, 1_000);
    return () => clearInterval(timer);
  },
});
outbox.subscribe(() => outboxTick.set(0));
liveTextStore.subscribe(() => liveTick.set(0));
liveThinkingStore.subscribe(() => liveTick.set(0));
activityStore.subscribe(() => liveTick.set(0));

export function deliver(
  entry: OutboxEntry,
  signal?: AbortSignal,
): Promise<{ threadId: string; messageId: string | null }> {
  const s = session();
  const team = teamId();
  if (s === null || team === null) return Promise.reject(new Error('not connected'));
  const tz = untracked(localeSettings).timeZone;
  const body = {
    content: entry.text,
    ...(entry.projectId != null ? { projectId: entry.projectId } : {}),
    clientMessageId: entry.key,
    ...(tz ? { tz } : {}),
  };
  const path =
    entry.threadId === null
      ? `/api/teams/${team}/chief/threads`
      : `/api/conversations/${encodeURIComponent(entry.threadId)}/messages`;
  sendInFlight.set(entry.key);
  return s.client
    .sendJson<{ thread: ChiefThread; message?: MessageRow }>('POST', path, body, signal)
    .then((result) => {
      upsertThread(result.thread);
      if (result.message !== undefined) cacheMessage(result.thread.id, result.message);
      return { threadId: result.thread.id, messageId: result.message?.id ?? null };
    })
    .finally(() => {
      if (sendInFlight() === entry.key) sendInFlight.set(null);
    });
}

let followedThread: string | null = null;
let unfollow: (() => void) | null = null;

function onConversationEvent(threadId: string, event: ConversationEvent): void {
  switch (event.type) {
    case 'text_delta':
      liveTextStore.append(threadId, String(event.text ?? ''));
      return;
    case 'thinking_delta':
      liveThinkingStore.append(threadId, String(event.text ?? ''));
      return;
    case 'activity': {
      const activity = event.activity as Parameters<typeof activityStore.set>[1] & {
        resetLive?: boolean;
      };
      if (activity.resetLive === true) {
        liveTextStore.clear(threadId);
        liveThinkingStore.clear(threadId);
      }
      activityStore.set(threadId, activity);
      return;
    }
    case 'message': {
      const row = event.message as MessageRow;
      const target = typeof event.conversationId === 'string' ? event.conversationId : threadId;
      if (row.role === 'assistant' && textBody(row.content))
        liveTextStore.noteSettled(threadId, row.id);
      cacheMessage(target, row);
      const clientMessageId = event.clientMessageId;
      if (row.role === 'user' && typeof clientMessageId === 'string')
        outbox.land(clientMessageId, row.id);
      void refreshThreads();
      return;
    }
    case 'step': {
      const status = (event.step as { status?: string } | undefined)?.status;
      if (status === 'done' || status === 'failed' || status === 'stopped') {
        liveTextStore.clear(threadId);
        liveThinkingStore.clear(threadId);
        activityStore.clear(threadId);
        void refreshThreads();
        void refreshMessages(threadId);
      }
      return;
    }
    default:
      return;
  }
}

function textBody(content: unknown): boolean {
  if (typeof content === 'string') return content.trim() !== '' && !content.startsWith('{');
  return false;
}

export function followThread(threadId: string | null): void {
  if (threadId === followedThread) return;
  unfollow?.();
  unfollow = null;
  followedThread = threadId;
  const s = session();
  if (threadId === null || s === null) return;
  unfollow = s.follow(threadId, {
    onEvent: (event) => onConversationEvent(threadId, event),
    onResync: () => {
      liveTextStore.clear(threadId);
      liveThinkingStore.clear(threadId);
      activityStore.clear(threadId);
    },
  });
}

function onInvalidate(keys: readonly SnapshotKey[]): void {
  for (const key of keys) {
    if (key === 'bootstrap') {
      void refreshThreads();
      void refreshProjects();
      void refreshTasks();
      for (const threadKey of chiefEnvs().keys())
        void refreshChief(threadKey === '' ? null : threadKey);
      if (followedThread !== null) void refreshMessages(followedThread);
    } else if (key === 'chiefThreads') void refreshThreads();
    else if (key === 'chief') {
      for (const threadKey of chiefEnvs().keys())
        void refreshChief(threadKey === '' ? null : threadKey);
    } else if (key === 'projects') void refreshProjects();
    else if (key === 'tasks' || key === 'todos') void refreshTasks();
    else if (key.startsWith('messages:')) {
      const id = key.slice('messages:'.length);
      if (id === followedThread) void refreshMessages(id);
    }
  }
}

let pollTimer: ReturnType<typeof setInterval> | null = null;

export function connectTo(origin: string | null, deviceToken: string | null): void {
  session()?.stop();
  unfollow?.();
  unfollow = null;
  followedThread = null;
  if (pollTimer !== null) clearInterval(pollTimer);
  pollTimer = null;
  batch(() => {
    threads.set(null);
    projects.set(null);
    tasksQuery.set(null);
    chiefEnvs.set(new Map());
    threadMessages.set(new Map());
    session.set(origin === null ? null : startSession({ origin, deviceToken }));
  });
  const s = session();
  if (s === null) return;
  s.onInvalidate(onInvalidate);
  pollTimer = setInterval(() => {
    if ((threads() ?? []).some(threadTurnInFlight)) void refreshThreads();
  }, THREADS_INFLIGHT_POLL_MS);
}

export function seedFromBootstrap(): void {
  const boot = session()?.bootstrap();
  if (boot === null || boot === undefined) return;
  batch(() => {
    if (threads() === null) threads.set(boot.chiefThreads);
    if (projects() === null) projects.set(boot.projects);
  });
  void refreshThreads();
  void refreshProjects();
  void refreshTasks();
}

const opening = new Set<string>();

export function openChannel(projectId: string): Promise<void> {
  const s = session();
  const team = teamId();
  if (s === null || team === null || opening.has(projectId)) return Promise.resolve();
  opening.add(projectId);
  const tz = untracked(localeSettings).timeZone;
  return s.client
    .sendJson<ChiefThread>(
      'POST',
      `/api/teams/${team}/chief/channels/${encodeURIComponent(projectId)}`,
      {
        ...(tz ? { tz } : {}),
      },
    )
    .then(upsertThread, () => undefined)
    .finally(() => opening.delete(projectId));
}

const hostKey = computed(() => {
  const origin = hostOrigin();
  return origin === null ? '' : `${origin}\n${readDeviceToken(hostFile(), origin, null) ?? ''}`;
});

export function startCoordinatorData(): void {
  effect(() => {
    const key = hostKey();
    untracked(() => {
      if (key === '') return connectTo(null, null);
      const [origin, token] = key.split('\n');
      connectTo(origin ?? null, token === '' || token === undefined ? null : token);
    });
  });
  effect(() => {
    const boot = session()?.bootstrap();
    if (boot == null) return;
    untracked(() => {
      if (boot.user.locale === 'zh' || boot.user.locale === 'en') lang.set(boot.user.locale);
      seedFromBootstrap();
    });
  });
}
