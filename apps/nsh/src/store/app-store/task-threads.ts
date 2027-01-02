import { oarSessionsPath } from "../../../../../packages/shared/src/protocol/client-api/index";
import { evalReadOnly } from "../../lib/eval-readonly";
import { isOfflineRetryableError } from "../../lib/offline-outbox";
import { enqueueOfflineMessage, flushOfflineOutboxForHost, hasPendingOutboxForScope } from "./outbox";
import { batch, signal, untracked } from "nsh"; import { getLocale, t } from "../../i18n"; import { joinWords } from "../../lib/task-standing";
import {
  cairnFetch,
  fetchDesignPages,
  fetchMessages,
  fetchOarHandoffTargets,
  fetchOarRecords,
  fetchOarSession,
  handoffOarSession,
  newClientMessageId,
  sendOarInput,
  sendTodoMessage,
  stopOarSession,
  withdrawOarInput,
} from "../../api/cairn-client";
import type {
  CairnArtifact,
  CairnMessage,
  CairnOarSession,
  HostConfig,
  CairnTodo,
  MessageArrival,
  OarHandoffTarget,
  OarQueuedInput,
  OarStreamRecord,
} from "../../api/types";
import { formatHandoffError, normalizeHandoffTargets } from "../../lib/machine-handoff";
import { phrase } from "../../lib/phrase";
import {
  clearCachedOarSessions,
  deleteCachedOarSession,
  fetchIncrementalOarRecords,
  getCachedOarSession,
  saveCachedOarSession,
} from "../../lib/oar-session-cache";
import {
  capLiveRecords,
  cursorAfterCap,
  lastSeqIn,
  MAX_LIVE_OAR_RECORDS,
  changesSessionStatus,
  createOarRecordBatcher,
  hasMoreEarlierRecords,
  joinNewestPage,
  mergeRecords,
  openRecordStream,
  resolveInitialEarlierCursor,
  resolveNextEarlierCursor,
} from "../../lib/record-stream";
import { showToast } from "../../lib/toast";
import { pruneActiveAccountSwitchesForSession } from "../../lib/account-switch-notice";
import { childrenOf, type ChildSession } from "../../lib/work-trace";
import { allTodos, errorText, hostConfig, prepareScopedAttachmentsForSend, taskAttachmentScope, sessionBridge, activeAccountSwitches, pendingInputs } from "./state";

export interface TaskThreadHelperView {
  session: ChildSession;
  records: OarStreamRecord[];
  loading: boolean;
  reconnecting?: boolean;
  error?: string;
}

export interface TaskThreadState {
  todoId: string;
  sessionId: string | null;
  buildId: string | null;
  records: OarStreamRecord[];
  recordsLoading: boolean;
  recordsError: string | null;
  reconnecting: boolean;
  earlierLoading: boolean;
  earlierError: string | null;
  earlierNextBeforeSeq: number | null;
  earlierExhausted: boolean;
  session: CairnOarSession | null;
  messages: CairnMessage[];
  messagesLoading: boolean;
  messagesError: string | null;
  artifacts: CairnArtifact[];
  sending: boolean;
  helperSessions: ChildSession[];
  nativeAgents: string[][];
  helperView: TaskThreadHelperView | null;
  handoffTargets: OarHandoffTarget[];
  handoffTargetsLoading: boolean;
  handoffTargetsError: string | null;
  handoffBusyMachineId: string | null;
  handoffError: string | null;
}

interface FollowedThreadStream {
  sessionId: string;
  hostUrl: string;
  close: () => void;
}

const MESSAGE_PAGE = 40;
const LEGACY_REFRESH_DELAY_MS = 1_200;

const rawTaskThreads = signal<Record<string, TaskThreadState>>({});
const threadSignals = new Map<string, ReturnType<typeof signal<TaskThreadState>>>();
const threadStore = new Map<string, TaskThreadState>();
const threadLoadedEarlier = new Set<string>();

function ensureThreadSignal(todoId: string) {
  let sig = threadSignals.get(todoId);
  if (!sig) {
    sig = signal<TaskThreadState>(threadStore.get(todoId) ?? emptyTaskThread(todoId));
    threadSignals.set(todoId, sig);
  }
  return sig;
}

function syncAllThreadsMap(nextMap: Record<string, TaskThreadState>) {
  const prevKeys = new Set(threadStore.keys());
  const nextKeys = Object.keys(nextMap);
  let structuralChange = nextKeys.length !== prevKeys.size;
  batch(() => {
    for (const key of prevKeys) {
      if (!(key in nextMap)) {
        structuralChange = true;
        threadStore.delete(key);
        const sig = threadSignals.get(key);
        if (sig) sig.set(emptyTaskThread(key));
      }
    }
    for (const key of nextKeys) {
      const val = nextMap[key]!;
      const prev = threadStore.get(key);
      if (prev === undefined) structuralChange = true;
      if (prev !== val) {
        threadStore.set(key, val);
        const sig = threadSignals.get(key);
        if (sig) sig.set(val);
      }
    }
    if (structuralChange) {
      rawTaskThreads.set(Object.fromEntries(threadStore));
    }
  });
}

function readTaskThreadsSnapshot(): Record<string, TaskThreadState> {
  return Object.fromEntries(threadStore);
}

export const taskThreads: typeof rawTaskThreads = Object.assign(
  () => {
    rawTaskThreads();
    return readTaskThreadsSnapshot();
  },
  {
    set(value: Record<string, TaskThreadState>) {
      syncAllThreadsMap(value);
    },
    update(fn: (prev: Record<string, TaskThreadState>) => Record<string, TaskThreadState>) {
      const next = fn(readTaskThreadsSnapshot());
      if (next !== undefined) syncAllThreadsMap(next);
    },
  },
) as typeof rawTaskThreads;

const threadStreams = new Map<string, FollowedThreadStream>();
const threadRequests = new Map<string, number>();
const threadHelperStreams = new Map<string, { close: () => void }>();
const threadHelperRequests = new Map<string, symbol>();
const threadChildrenTimers = new Map<string, ReturnType<typeof setTimeout>>();
const threadHandoffRequests = new Map<string, number>();
const threadHandoffSessions = new Map<string, string | null>();
const threadLiveCaps = new Map<string, number>();
const threadLatestSeqs = new Map<string, number>();
function saveThreadSnapshot(hostUrl: string, todoId: string, cur: TaskThreadState | undefined): void {
  if (!cur?.sessionId || cur.records.length === 0) return;
  saveCachedOarSession({
    hostUrl,
    sessionId: cur.sessionId,
    records: cur.records,
    latestGlobalSeq: Math.max(threadLatestSeqs.get(todoId) ?? 0, lastSeqIn(cur.records)),
    nativeAgents: cur.nativeAgents,
    session: cur.session,
    earlierNextBeforeSeq: cur.earlierNextBeforeSeq,
    earlierExhausted: cur.earlierExhausted,
    loadedEarlier: threadLoadedEarlier.has(todoId),
  });
}

export function emptyTaskThread(todoId: string): TaskThreadState {
  return {
    todoId,
    sessionId: null,
    buildId: null,
    records: [],
    recordsLoading: false,
    recordsError: null,
    reconnecting: false,
    earlierLoading: false,
    earlierError: null,
    earlierNextBeforeSeq: null,
    earlierExhausted: false,
    session: null,
    messages: [],
    messagesLoading: false,
    messagesError: null,
    artifacts: [],
    sending: false,
    helperSessions: [],
    nativeAgents: [],
    helperView: null,
    handoffTargets: [],
    handoffTargetsLoading: false,
    handoffTargetsError: null,
    handoffBusyMachineId: null,
    handoffError: null,
  };
}

export function taskThreadOf(todoId: string): TaskThreadState {
  return ensureThreadSignal(todoId)() ?? emptyTaskThread(todoId);
}

function patchThread(todoId: string, updater: (prev: TaskThreadState) => TaskThreadState) {
  const existed = threadStore.has(todoId);
  const prev = threadStore.get(todoId) ?? emptyTaskThread(todoId);
  const next = updater(prev);
  if (next === prev && existed) return;
  threadStore.set(todoId, next);
  const sig = threadSignals.get(todoId);
  if (sig) sig.set(next);
  if (!existed) {
    rawTaskThreads.set(Object.fromEntries(threadStore));
  }
}

function currentThreadState(todoId: string): TaskThreadState | undefined {
  return threadStore.get(todoId) ?? untracked(() => rawTaskThreads()[todoId]);
}

function newestSeq(page: { records: OarStreamRecord[]; latestGlobalSeq: number }) {
  return Math.max(page.latestGlobalSeq, lastSeqIn(page.records));
}

function closeThreadStream(todoId: string) {
  const existing = threadStreams.get(todoId);
  if (existing) {
    existing.close();
    threadStreams.delete(todoId);
  }
}

function clearThreadChildrenTimer(todoId: string) {
  const timer = threadChildrenTimers.get(todoId);
  if (timer) {
    clearTimeout(timer);
    threadChildrenTimers.delete(todoId);
  }
}

export function closeTaskThreadHelper(todoId: string) {
  threadHelperStreams.get(todoId)?.close();
  threadHelperStreams.delete(todoId);
  threadHelperRequests.delete(todoId);
  if (threadStore.get(todoId)?.helperView) {
    patchThread(todoId, (prev) => ({ ...prev, helperView: null }));
  }
}

function scheduleThreadChildrenRefresh(host: HostConfig, todoId: string) {
  if (threadChildrenTimers.has(todoId)) return;
  const timer = setTimeout(() => {
    threadChildrenTimers.delete(todoId);
    const cur = threadStore.get(todoId);
    const todo = allTodos().find((t) => t.id === todoId);
    const sid = todo?.oarSessionId;
    const req = threadRequests.get(todoId);
    if (cur && sid && req !== undefined) void loadThreadChildren(host, todoId, sid, req, true);
  }, 1500);
  threadChildrenTimers.set(todoId, timer);
}

async function loadThreadChildren(host: HostConfig, todoId: string, parent: string, request: number, quiet = false) {
  try {
    const { sessions } = await cairnFetch<{ sessions: ChildSession[] }>(
      host,
      oarSessionsPath({ kind: "helper", parentSessionId: parent, limit: 200 }),
    );
    if (threadRequests.get(todoId) !== request || !Array.isArray(sessions)) return;
    if (allTodos().find((t) => t.id === todoId)?.oarSessionId !== parent) return;
    const children = childrenOf(parent, sessions);
    patchThread(todoId, (prev) => {
      const view = prev.helperView;
      const updated = children.find((s) => s.id === view?.session.id);
      const nextHelperView = view && updated && updated.status !== view.session.status ? { ...view, session: updated } : view;
      return { ...prev, helperSessions: children, helperView: nextHelperView };
    });
  } catch {
    if (!quiet && threadRequests.get(todoId) === request && allTodos().find((t) => t.id === todoId)?.oarSessionId === parent) {
      showToast(t("storeOar.helpersListFailed"));
    }
  }
}

function dropEchoedInputs(records: OarStreamRecord[]) {
  const echoed = new Set(records.map((r) => r.payload?.clientMessageId));
  if (pendingInputs().some((p) => echoed.has(p.id))) pendingInputs.update((prev) => prev.filter((p) => !echoed.has(p.id)));
}

function receiveThreadRecords(host: HostConfig, todoId: string, sessionId: string, records: OarStreamRecord[]) {
  if (!threadStore.get(todoId) || threadStore.get(todoId)?.sessionId !== sessionId) return;
  const echoed = new Set(records.map((r) => r.payload?.clientMessageId));
  dropEchoedInputs(records);
  patchThread(todoId, (prev) => {
    const agents = new Map(prev.nativeAgents.map((path) => [path.join("\n"), path]));
    for (const r of records) {
      const path = r.payload?.agentPath;
      if (Array.isArray(path) && path.length > 0) agents.set(path.join("\n"), path.map(String));
    }
    const nextSession =
      prev.session?.queuedInputs?.some((q) => echoed.has(q.clientMessageId))
        ? { ...prev.session, queuedInputs: prev.session.queuedInputs.filter((q) => !echoed.has(q.clientMessageId)) }
        : prev.session;
    const merged = mergeRecords(prev.records, records);
    const shown = threadLoadedEarlier.has(todoId) ? merged : capLiveRecords(merged, Math.max(MAX_LIVE_OAR_RECORDS, threadLiveCaps.get(todoId) ?? MAX_LIVE_OAR_RECORDS));
    const cut = cursorAfterCap(merged, shown);
    return {
      ...prev,
      session: nextSession,
      records: shown,
      ...(cut ? { earlierNextBeforeSeq: cut.nextBeforeSeq, earlierExhausted: cut.exhausted } : {}),
      nativeAgents: agents.size !== prev.nativeAgents.length ? [...agents.values()] : prev.nativeAgents,
    };
  });
  if (changesSessionStatus(records)) {
    scheduleThreadChildrenRefresh(host, todoId);
    void fetchOarSession(host, sessionId)
      .then((session) => {
        if (session) pruneSwitchState(session);
        if (session && threadStore.get(todoId)?.sessionId === sessionId) {
          patchThread(todoId, (prev) => ({ ...prev, session }));
        }
      })
      .catch(() => {});
  }
}

export async function ensureTaskThreadLoaded(todoId: string, opts?: { force?: boolean }): Promise<void> {
  if (evalReadOnly()) return;
  const host = hostConfig();
  if (!host) return;
  const todo = allTodos().find((t) => t.id === todoId);
  const current = threadStore.get(todoId);

  if (todo?.oarSessionId) {
    const sid = todo.oarSessionId;
    const existingStream = threadStreams.get(todoId);
    if (
      !opts?.force &&
      !current?.recordsError &&
      ((existingStream && existingStream.sessionId === sid && existingStream.hostUrl === host.url) ||
        (current?.sessionId === sid && current.recordsLoading))
    ) {
      return;
    }
    const request = (threadRequests.get(todoId) ?? 0) + 1;
    threadRequests.set(todoId, request);
    if (existingStream && (existingStream.sessionId !== sid || existingStream.hostUrl !== host.url)) {
      closeThreadStream(todoId);
    }
    const switchedSession = current?.sessionId !== sid;
    if (switchedSession && current?.sessionId) {
      saveThreadSnapshot(host.url, todoId, current);
    }
    const cached = switchedSession ? getCachedOarSession(host.url, sid) : null;
    if (switchedSession) {
      if (cached?.loadedEarlier) threadLoadedEarlier.add(todoId);
      else threadLoadedEarlier.delete(todoId);
      threadLiveCaps.set(todoId, Math.max(MAX_LIVE_OAR_RECORDS, cached?.records.length ?? MAX_LIVE_OAR_RECORDS));
      if (cached) threadLatestSeqs.set(todoId, cached.latestGlobalSeq);
      else threadLatestSeqs.delete(todoId);
      closeTaskThreadHelper(todoId);
    }
    patchThread(todoId, (prev) => ({
      ...prev,
      sessionId: sid,
      buildId: null,
      records: cached ? cached.records : switchedSession ? [] : prev.records,
      session: cached ? cached.session : switchedSession ? null : prev.session,
      helperSessions: switchedSession ? [] : prev.helperSessions,
      nativeAgents: cached ? cached.nativeAgents : switchedSession ? [] : prev.nativeAgents,
      recordsLoading: cached ? false : switchedSession ? true : prev.records.length === 0,
      recordsError: null,
      earlierError: switchedSession ? null : prev.earlierError,
      earlierNextBeforeSeq: cached ? cached.earlierNextBeforeSeq : switchedSession ? null : prev.earlierNextBeforeSeq,
      earlierExhausted: cached ? cached.earlierExhausted : switchedSession ? false : prev.earlierExhausted,
      reconnecting: switchedSession ? false : prev.reconnecting,
      messagesLoading: false,
    }));
    void loadThreadChildren(host, todoId, sid, request);
    try {
      let streamAfterSeq = 0;
      const applyFull = (
        res: Awaited<ReturnType<typeof fetchOarRecords>>,
        sessionMeta: CairnOarSession | null,
        pages: Awaited<ReturnType<typeof fetchDesignPages>>,
        replace: boolean,
      ) => {
        const cursor = resolveInitialEarlierCursor(res.records, res.nextBeforeSeq);
        streamAfterSeq = newestSeq(res);
        threadLatestSeqs.set(todoId, streamAfterSeq);
        dropEchoedInputs(res.records);
        patchThread(todoId, (prev) => {
          const nextRecords = replace ? res.records : joinNewestPage(prev.records, res.records);
          threadLiveCaps.set(todoId, Math.max(MAX_LIVE_OAR_RECORDS, nextRecords.length));
          return {
            ...prev,
            session: sessionMeta ?? prev.session,
            artifacts: pages,
            nativeAgents: res.nativeAgents,
            records: nextRecords,
            earlierNextBeforeSeq: cursor.nextBeforeSeq,
            earlierExhausted: cursor.exhausted,
            recordsLoading: false,
            recordsError: null,
          };
        });
        saveThreadSnapshot(host.url, todoId, currentThreadState(todoId));
      };
      if (cached) {
        const [delta, sessionMeta, pages] = await Promise.all([
          fetchIncrementalOarRecords(host, sid, cached.latestGlobalSeq),
          fetchOarSession(host, sid).catch(() => null),
          fetchDesignPages(host, "todos", todoId).catch(() => []),
        ]);
        if (threadRequests.get(todoId) !== request) return;
        if (allTodos().find((t) => t.id === todoId)?.oarSessionId !== sid) return;
        if (sessionMeta) pruneSwitchState(sessionMeta);
        if (delta.mode === "delta") {
          streamAfterSeq = Math.max(cached.latestGlobalSeq, delta.latestGlobalSeq);
          threadLatestSeqs.set(todoId, streamAfterSeq);
          dropEchoedInputs(delta.records);
          patchThread(todoId, (prev) => {
            const nextRecords = delta.records.length > 0 ? mergeRecords(prev.records, delta.records) : prev.records;
            threadLiveCaps.set(todoId, Math.max(MAX_LIVE_OAR_RECORDS, nextRecords.length));
            return {
              ...prev,
              session: sessionMeta ?? prev.session,
              artifacts: pages,
              nativeAgents: delta.nativeAgents.length > 0 ? delta.nativeAgents : prev.nativeAgents,
              records: nextRecords,
              recordsLoading: false,
              recordsError: null,
            };
          });
          saveThreadSnapshot(host.url, todoId, currentThreadState(todoId));
        } else {
          deleteCachedOarSession(host.url, sid);
          threadLoadedEarlier.delete(todoId);
          const res = await fetchOarRecords(host, sid);
          if (threadRequests.get(todoId) !== request) return;
          if (allTodos().find((t) => t.id === todoId)?.oarSessionId !== sid) return;
          applyFull(res, sessionMeta, pages, true);
        }
      } else {
        const [res, sessionMeta, pages] = await Promise.all([
          fetchOarRecords(host, sid),
          fetchOarSession(host, sid).catch(() => null),
          fetchDesignPages(host, "todos", todoId).catch(() => []),
        ]);
        if (threadRequests.get(todoId) !== request) return;
        if (allTodos().find((t) => t.id === todoId)?.oarSessionId !== sid) return;
        if (sessionMeta) pruneSwitchState(sessionMeta);
        applyFull(res, sessionMeta, pages, false);
      }
      if (threadStreams.has(todoId)) return;
      const batcher = createOarRecordBatcher((records) => receiveThreadRecords(host, todoId, sid, records));
      const stream = openRecordStream(host, sid, streamAfterSeq, {
        onRecords: (records) => batcher.push(records),
        onReconnecting: (reconnecting) => {
          if (currentThreadState(todoId)?.sessionId === sid) {
            patchThread(todoId, (prev) => ({ ...prev, reconnecting }));
          }
        },
        onExpired: () => {
          batcher.close();
          closeThreadStream(todoId);
          threadLoadedEarlier.delete(todoId);
          deleteCachedOarSession(host.url, sid);
          if (currentThreadState(todoId)) {
            patchThread(todoId, (prev) => ({ ...prev, records: [] }));
            void ensureTaskThreadLoaded(todoId, { force: true });
          }
        },
      });
      threadStreams.set(todoId, {
        sessionId: sid,
        hostUrl: host.url,
        close: () => {
          batcher.close();
          stream.close();
        },
      });
    } catch (err) {
      if (threadRequests.get(todoId) === request) {
        patchThread(todoId, (prev) => ({ ...prev, recordsLoading: false, recordsError: errorText(err) }));
      }
    }
    return;
  }

  closeThreadStream(todoId);
  const buildId = todo?.latestBuildId ?? null;
  if (!buildId) {
    patchThread(todoId, (prev) => ({
      ...prev,
      sessionId: null,
      buildId: null,
      records: [],
      recordsLoading: false,
      recordsError: null,
      messages: [],
      messagesLoading: false,
      messagesError: null,
    }));
    return;
  }

  if (!opts?.force && current?.buildId === buildId && !current.messagesError && (current.messages.length > 0 || current.messagesLoading)) {
    return;
  }
  const request = (threadRequests.get(todoId) ?? 0) + 1;
  threadRequests.set(todoId, request);
  patchThread(todoId, (prev) => ({
    ...prev,
    sessionId: null,
    buildId,
    records: [],
    recordsLoading: false,
    recordsError: null,
    messagesLoading: prev.buildId !== buildId || prev.messages.length === 0,
    messagesError: null,
  }));
  try {
    const res = await fetchMessages(host, buildId, MESSAGE_PAGE);
    if (threadRequests.get(todoId) !== request) return;
    patchThread(todoId, (prev) => ({
      ...prev,
      messages: res.messages,
      messagesLoading: false,
      messagesError: null,
    }));
  } catch (err) {
    if (threadRequests.get(todoId) === request) {
      patchThread(todoId, (prev) => ({ ...prev, messagesLoading: false, messagesError: errorText(err) }));
    }
  }
}

export function reloadTaskThread(todoId: string): Promise<void> {
  return ensureTaskThreadLoaded(todoId, { force: true });
}

const MAX_COMPACT_SKIP_PAGES = 2;

export function hasEarlierTaskThreadRecords(todoId: string): boolean {
  const cur = taskThreadOf(todoId);
  if (!threadStore.has(todoId)) return false;
  return hasMoreEarlierRecords(cur.records, cur.earlierNextBeforeSeq, cur.earlierExhausted);
}

export async function loadEarlierTaskThreadRecords(todoId: string): Promise<boolean> {
  if (evalReadOnly()) return false;
  const host = hostConfig();
  const cur = threadStore.get(todoId);
  const sid = cur?.sessionId;
  let cursor = cur?.earlierNextBeforeSeq ?? cur?.records[0]?.globalSeq ?? 1;
  if (!host || !sid || cur?.earlierExhausted || cursor <= 1 || cur?.earlierLoading) return false;
  patchThread(todoId, (prev) => ({ ...prev, earlierLoading: true, earlierError: null }));
  try {
    let addedAny = false;
    for (let attempt = 0; attempt < MAX_COMPACT_SKIP_PAGES; attempt += 1) {
      const page = await fetchOarRecords(host, sid, undefined, cursor);
      const latest = currentThreadState(todoId);
      if (!latest || latest.sessionId !== sid) return false;
      const next = resolveNextEarlierCursor({
        requestedBeforeSeq: cursor,
        prevRecords: latest.records,
        pageRecords: page.records,
        serverNextBeforeSeq: page.nextBeforeSeq,
      });
      if (next.advanced) threadLoadedEarlier.add(todoId);
      patchThread(todoId, (prev) => ({
        ...prev,
        records: next.advanced ? next.merged : prev.records,
        earlierNextBeforeSeq: next.nextBeforeSeq,
        earlierExhausted: next.exhausted,
        earlierError: null,
      }));
      if (next.advanced) {
        addedAny = true;
        break;
      }
      if (next.exhausted || next.nextBeforeSeq === null) break;
      cursor = next.nextBeforeSeq;
    }
    return addedAny;
  } catch (err) {
    if (threadStore.get(todoId)?.sessionId === sid) {
      patchThread(todoId, (prev) => ({ ...prev, earlierError: errorText(err) || t("storeOar.earlierLoadFailed") }));
    }
    return false;
  } finally {
    if (threadStore.get(todoId)) {
      patchThread(todoId, (prev) => ({ ...prev, earlierLoading: false }));
    }
  }
}

export async function inspectTaskThreadHelper(todoId: string, session: ChildSession): Promise<void> {
  if (evalReadOnly()) return;
  const host = hostConfig();
  const todo = allTodos().find((t) => t.id === todoId);
  if (!host || session.kind !== "helper" || !session.parentSessionId || session.parentSessionId !== todo?.oarSessionId) {
    return;
  }
  closeTaskThreadHelper(todoId);
  const request = Symbol(session.id);
  threadHelperRequests.set(todoId, request);
  patchThread(todoId, (prev) => ({ ...prev, helperView: { session, records: [], loading: true } }));
  const update = (patch: Partial<TaskThreadHelperView>) => {
    const cur = threadStore.get(todoId)?.helperView;
    if (cur && threadHelperRequests.get(todoId) === request) {
      patchThread(todoId, (prev) => (prev.helperView ? { ...prev, helperView: { ...prev.helperView, ...patch } } : prev));
    }
  };
  try {
    const data = await fetchOarRecords(host, session.id);
    if (!threadStore.get(todoId)?.helperView || threadHelperRequests.get(todoId) !== request) return;
    update({ loading: false, records: data.records });
    const stream = openRecordStream(host, session.id, newestSeq(data), {
      onRecords: (records) => {
        const prev = threadStore.get(todoId)?.helperView?.records ?? [];
        update({ records: mergeRecords(prev, records) });
        if (changesSessionStatus(records)) scheduleThreadChildrenRefresh(host, todoId);
      },
      onReconnecting: (reconnecting) => {
        update({ reconnecting });
        if (!reconnecting) {
          scheduleThreadChildrenRefresh(host, todoId);
          void flushOfflineOutboxForHost(host);
        }
      },
      onExpired: () => {
        const view = threadStore.get(todoId)?.helperView;
        if (view && threadHelperRequests.get(todoId) === request) void inspectTaskThreadHelper(todoId, view.session);
      },
    });
    threadHelperStreams.set(todoId, stream);
  } catch {
    update({ loading: false, error: t("storeOar.helperLoadFailed") });
  }
}

export function resetTaskThreadHandoffState(todoId: string): void {
  threadHandoffRequests.set(todoId, (threadHandoffRequests.get(todoId) ?? 0) + 1);
  threadHandoffSessions.delete(todoId);
  const cur = threadStore.get(todoId);
  if (!cur) return;
  if (
    cur.handoffTargets.length === 0 &&
    !cur.handoffTargetsLoading &&
    !cur.handoffTargetsError &&
    !cur.handoffBusyMachineId &&
    !cur.handoffError
  ) {
    return;
  }
  patchThread(todoId, (prev) => ({
    ...prev,
    handoffTargets: [],
    handoffTargetsLoading: false,
    handoffTargetsError: null,
    handoffBusyMachineId: null,
    handoffError: null,
  }));
}

export async function loadTaskThreadHandoffTargets(
  todoId: string,
  sessionId: string,
  offlineMachineId?: string | null,
): Promise<void> {
  const host = hostConfig();
  if (!host || !sessionId) return;
  const request = (threadHandoffRequests.get(todoId) ?? 0) + 1;
  threadHandoffRequests.set(todoId, request);
  const switchedSession = threadHandoffSessions.get(todoId) !== sessionId;
  threadHandoffSessions.set(todoId, sessionId);
  patchThread(todoId, (prev) => ({
    ...prev,
    handoffTargets: switchedSession ? [] : prev.handoffTargets,
    handoffError: switchedSession ? null : prev.handoffError,
    handoffBusyMachineId: switchedSession ? null : prev.handoffBusyMachineId,
    handoffTargetsLoading: true,
    handoffTargetsError: null,
  }));
  try {
    const raw = await fetchOarHandoffTargets(host, sessionId);
    if (threadHandoffRequests.get(todoId) !== request || threadHandoffSessions.get(todoId) !== sessionId) return;
    patchThread(todoId, (prev) => ({ ...prev, handoffTargets: normalizeHandoffTargets(raw, offlineMachineId) }));
  } catch (err) {
    if (threadHandoffRequests.get(todoId) !== request || threadHandoffSessions.get(todoId) !== sessionId) return;
    patchThread(todoId, (prev) => ({ ...prev, handoffTargetsError: t("storeOar.handoffTargetsFailed", { message: errorText(err) }) }));
  } finally {
    if (threadHandoffRequests.get(todoId) === request && threadStore.get(todoId)) {
      patchThread(todoId, (prev) => ({ ...prev, handoffTargetsLoading: false }));
    }
  }
}

export async function runTaskThreadMachineHandoff(
  todoId: string,
  sessionId: string,
  target: OarHandoffTarget,
): Promise<boolean> {
  const host = hostConfig();
  const cur = threadStore.get(todoId);
  if (!host || !sessionId || cur?.handoffBusyMachineId) return false;
  patchThread(todoId, (prev) => ({ ...prev, handoffBusyMachineId: target.machineId, handoffError: null }));
  try {
    await handoffOarSession(host, sessionId, { machineId: target.machineId });
    patchThread(todoId, (prev) => ({ ...prev, handoffBusyMachineId: null }));
    showToast(getLocale().startsWith("zh") ? joinWords(t("storeOar.handoffPrefix"), target.name, t("storeOar.handoffSuffix")) : `${t("storeOar.handoffPrefix")} ${target.name} ${t("storeOar.handoffSuffix")}`);
    await sessionBridge.refreshBootstrapQuiet();
    if (allTodos().find((t) => t.id === todoId)?.oarSessionId === sessionId) {
      await ensureTaskThreadLoaded(todoId, { force: true });
    }
    return true;
  } catch (err) {
    const message = formatHandoffError(target.name, err);
    patchThread(todoId, (prev) => ({ ...prev, handoffBusyMachineId: null, handoffError: message }));
    showToast(message);
    void loadTaskThreadHandoffTargets(todoId, sessionId, allTodos().find((t) => t.id === todoId)?.execution?.machineId);
    return false;
  }
}

function patchThreadQueued(todoId: string, sessionId: string, updater: (items: OarQueuedInput[]) => OarQueuedInput[]) {
  if (!threadStore.has(todoId)) return;
  patchThread(todoId, (prev) => {
    if (!prev.session || prev.session.id !== sessionId) return prev;
    return { ...prev, session: { ...prev.session, queuedInputs: updater(prev.session.queuedInputs ?? []) } };
  });
}

function pruneSwitchState(session: CairnOarSession) {
  const next = pruneActiveAccountSwitchesForSession(
    activeAccountSwitches(),
    session.id,
    Boolean(session.switchingAccount),
  );
  if (next !== activeAccountSwitches()) activeAccountSwitches.set(next);
}

export function refreshTaskThreadSession(host: HostConfig, todoId: string, sessionId: string) {
  void fetchOarSession(host, sessionId)
    .then((session) => {
      if (session) pruneSwitchState(session);
      if (session && threadStore.get(todoId)?.sessionId === sessionId) {
        patchThread(todoId, (prev) => ({ ...prev, session }));
      }
    })
    .catch(() => {});
}

export type TaskSendOutcome = "sent" | "waits-for-connection";

export async function sendToTask(
  host: HostConfig,
  todoId: string,
  todo: CairnTodo | undefined,
  content: string,
  arrival?: MessageArrival,
  noteIds?: readonly string[],
): Promise<TaskSendOutcome> {
  const sessionId = todo?.oarSessionId ?? null;
  const scope = { kind: "worker" as const, todoId, oarSessionId: sessionId };
  const clientMessageId = newClientMessageId();
  const message = { host, clientMessageId, scope, content, arrival, noteIds };
  if (hasPendingOutboxForScope(host, scope)) {
    enqueueOfflineMessage(message);
    void flushOfflineOutboxForHost(host);
    return "waits-for-connection";
  }
  const queued = Boolean(sessionId) && arrival === "queue";
  if (sessionId && queued) {
    patchThreadQueued(todoId, sessionId, (prev) => [...prev, { clientMessageId, text: content, at: Date.now() }]);
  } else if (sessionId) {
    pendingInputs.update((prev) => [...prev, { sessionId, id: clientMessageId, text: content }]);
  }
  let serverQueued = false;
  try {
    if (sessionId) {
      const result = await sendOarInput(host, sessionId, content, clientMessageId, arrival);
      serverQueued = Boolean(result?.queued);
    } else {
      await sendTodoMessage(host, todoId, content, clientMessageId);
    }
  } catch (err) {
    if (sessionId && queued) {
      patchThreadQueued(todoId, sessionId, (prev) => prev.filter((q) => q.clientMessageId !== clientMessageId));
    } else if (sessionId) {
      pendingInputs.update((prev) => prev.filter((p) => p.id !== clientMessageId));
    }
    if (!isOfflineRetryableError(err)) throw err;
    enqueueOfflineMessage({ ...message, error: errorText(err) });
    return "waits-for-connection";
  }
  if (sessionId && !queued && serverQueued) {
    pendingInputs.update((prev) => prev.filter((p) => p.id !== clientMessageId));
    patchThreadQueued(todoId, sessionId, (prev) =>
      prev.some((q) => q.clientMessageId === clientMessageId)
        ? prev
        : [...prev, { clientMessageId, text: content, at: Date.now() }],
    );
  }
  if (sessionId && (queued || serverQueued)) refreshTaskThreadSession(host, todoId, sessionId);
  return "sent";
}

export async function sendTaskThreadMessage(todoId: string, raw: string, arrival?: MessageArrival): Promise<boolean> {
  const host = hostConfig();
  if (!host) return false;
  if (threadStore.get(todoId)?.sending) return false;
  const prepared = prepareScopedAttachmentsForSend(taskAttachmentScope(todoId), raw);
  if (!prepared.ok) return false;
  const { content, restore: restoreAttachments } = prepared;
  patchThread(todoId, (prev) => ({ ...prev, sending: true }));
  try {
    const todo = allTodos().find((t) => t.id === todoId);
    const outcome = await sendToTask(host, todoId, todo, content, arrival);
    if (outcome === "sent" && !todo?.oarSessionId)
      setTimeout(() => void ensureTaskThreadLoaded(todoId, { force: true }), LEGACY_REFRESH_DELAY_MS);
    return true;
  } catch (err) {
    restoreAttachments();
    showToast(t("storeOar.sendFailed", { message: errorText(err) }));
    return false;
  } finally {
    if (threadStore.get(todoId)) {
      patchThread(todoId, (prev) => ({ ...prev, sending: false }));
    }
  }
}

export async function stopTaskThreadRun(todoId: string): Promise<void> {
  const host = hostConfig();
  if (!host) return;
  const sid = allTodos().find((t) => t.id === todoId)?.oarSessionId;
  if (!sid) return;
  try {
    await stopOarSession(host, sid);
    await ensureTaskThreadLoaded(todoId, { force: true });
  } catch (err) {
    showToast(t("storeOar.stopFailed", { message: errorText(err) }));
  }
}

export function updateTaskThreadSession(sessionId: string, session: CairnOarSession): void {
  pruneSwitchState(session);
  const all = readTaskThreadsSnapshot();
  let changed = false;
  const next: Record<string, TaskThreadState> = { ...all };
  for (const [todoId, thread] of Object.entries(all)) {
    if (thread.sessionId === sessionId) {
      next[todoId] = { ...thread, session };
      changed = true;
    }
  }
  if (changed) taskThreads.set(next);
}

export function syncOpenTaskThreads(todoIds: readonly string[]): void {
  for (const todoId of todoIds) {
    const todo = allTodos().find((t) => t.id === todoId);
    const cur = threadStore.get(todoId);
    if (!todo) continue;
    if (todo.oarSessionId && todo.oarSessionId !== cur?.sessionId) {
      void ensureTaskThreadLoaded(todoId, { force: true });
    } else if (!todo.oarSessionId && todo.latestBuildId && todo.latestBuildId !== cur?.buildId) {
      void ensureTaskThreadLoaded(todoId, { force: true });
    }
  }
}

export function reloadErroredTaskThreads(todoIds: readonly string[]): void {
  for (const todoId of todoIds) {
    const cur = threadStore.get(todoId);
    if (cur?.recordsError || cur?.messagesError) {
      void ensureTaskThreadLoaded(todoId, { force: true });
    }
  }
}

export async function sendQueuedTaskThreadInput(
  todoId: string,
  item: Pick<OarQueuedInput, "clientMessageId" | "text"> & { at?: number },
): Promise<void> {
  const host = hostConfig();
  const sessionId = allTodos().find((t) => t.id === todoId)?.oarSessionId;
  if (!host || !sessionId) return;
  patchThreadQueued(todoId, sessionId, (prev) => prev.filter((q) => q.clientMessageId !== item.clientMessageId));
  pendingInputs.update((prev) =>
    prev.some((p) => p.id === item.clientMessageId) ? prev : [...prev, { sessionId, id: item.clientMessageId, text: item.text }],
  );
  try {
    const result = await sendOarInput(host, sessionId, item.text, item.clientMessageId, "interrupt");
    if (result?.queued) {
      pendingInputs.update((prev) => prev.filter((p) => p.id !== item.clientMessageId));
      patchThreadQueued(todoId, sessionId, (prev) =>
        prev.some((q) => q.clientMessageId === item.clientMessageId)
          ? prev
          : [...prev, { clientMessageId: item.clientMessageId, text: item.text, at: item.at ?? Date.now() }],
      );
      if (result.reason) showToast(result.reason);
    }
  } catch (err) {
    pendingInputs.update((prev) => prev.filter((p) => p.id !== item.clientMessageId));
    showToast(t("storeOar.sendFailed", { message: errorText(err) }));
  }
  refreshTaskThreadSession(host, todoId, sessionId);
}

export async function withdrawQueuedTaskThreadInput(todoId: string, clientMessageId: string): Promise<void> {
  const host = hostConfig();
  const sessionId = allTodos().find((t) => t.id === todoId)?.oarSessionId;
  if (!host || !sessionId) return;
  patchThreadQueued(todoId, sessionId, (prev) => prev.filter((q) => q.clientMessageId !== clientMessageId));
  try {
    await withdrawOarInput(host, sessionId, clientMessageId);
  } catch (err) {
    showToast(t("storeOar.withdrawFailed", { message: errorText(err) }));
  }
  refreshTaskThreadSession(host, todoId, sessionId);
}

export function refreshOpenTaskThreadChildren(host: HostConfig, todoIds: readonly string[]): void {
  if (evalReadOnly()) return;
  for (const todoId of todoIds) {
    const sid = threadStore.get(todoId)?.sessionId;
    if (sid) {
      scheduleThreadChildrenRefresh(host, todoId);
      refreshTaskThreadSession(host, todoId, sid);
    }
  }
}

export function loadedSessionOf(todoId: string): string | null {
  return threadStore.get(todoId)?.sessionId ?? null;
}

export function clearTaskThreadRecords(todoId: string): void {
  if (threadStore.has(todoId)) patchThread(todoId, (prev) => ({ ...prev, records: [], recordsLoading: false }));
}

export function disposeTaskThread(todoId: string): void {
  const host = hostConfig();
  if (host) saveThreadSnapshot(host.url, todoId, threadStore.get(todoId));
  threadLiveCaps.delete(todoId);
  threadLatestSeqs.delete(todoId);
  threadRequests.set(todoId, (threadRequests.get(todoId) ?? 0) + 1);
  closeThreadStream(todoId);
  clearThreadChildrenTimer(todoId);
  threadHelperStreams.get(todoId)?.close();
  threadHelperStreams.delete(todoId);
  threadHelperRequests.delete(todoId);
  threadHandoffRequests.set(todoId, (threadHandoffRequests.get(todoId) ?? 0) + 1);
  threadHandoffSessions.delete(todoId);
  threadLoadedEarlier.delete(todoId);
  const sig = threadSignals.get(todoId);
  threadSignals.delete(todoId);
  if (sig) sig.set(emptyTaskThread(todoId));
  if (threadStore.delete(todoId)) {
    rawTaskThreads.set(Object.fromEntries(threadStore));
  }
}

export function disposeAllTaskThreads(): void {
  for (const todoId of new Set([
    ...threadStore.keys(),
    ...threadSignals.keys(),
    ...threadStreams.keys(),
    ...threadHelperStreams.keys(),
    ...threadChildrenTimers.keys(),
  ])) {
    threadRequests.set(todoId, (threadRequests.get(todoId) ?? 0) + 1);
    closeThreadStream(todoId);
    clearThreadChildrenTimer(todoId);
    threadHelperStreams.get(todoId)?.close();
  }
  threadStreams.clear();
  threadHelperStreams.clear();
  threadHelperRequests.clear();
  threadChildrenTimers.clear();
  threadHandoffSessions.clear();
  threadLoadedEarlier.clear();
  threadLiveCaps.clear();
  threadLatestSeqs.clear();
  clearCachedOarSessions();
  batch(() => {
    const dropped = [...threadSignals];
    threadSignals.clear();
    threadStore.clear();
    for (const [id, sig] of dropped) sig.set(emptyTaskThread(id));
    rawTaskThreads.set({});
  });
}
