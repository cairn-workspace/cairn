import { getLocale, t } from "../../i18n";
import { joinWords } from "../../lib/task-standing";
import { latestStep } from "../../lib/trace-text";
import { traceLocale, errorText } from "./state";
import { showToast } from "../../lib/toast";
import { childrenOf, type ChildSession } from "../../lib/work-trace";
import { formatHandoffError, normalizeHandoffTargets } from "../../lib/machine-handoff";
import { pruneActiveAccountSwitchesForSession } from "../../lib/account-switch-notice";
import { oarSessionsPath } from "../../../../../packages/shared/src/protocol/client-api/index";
import { cairnFetch, fetchOarHandoffTargets, fetchOarRecords, fetchOarSession, handoffOarSession, sendOarInput, withdrawOarInput } from "../../api/cairn-client";
import { batch, computed, signal } from "nsh";
import type { CairnTodo, HostConfig, OarHandoffTarget, OarQueuedInput, OarStreamRecord } from "../../api/types";
import { phaseTone } from "../../lib/format";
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
import { hostConfig, activeView, helperSessions, nativeAgents, helperView, oarReconnecting, pendingInputs, currentOarSession, oarRecords, oarLoading, oarError, earlierLoading, earlierError, handoffTargets, handoffTargetsLoading, handoffTargetsError, handoffBusyMachineId, handoffError, currentTodo, currentConversationId, sessionBridge, messages, activeAccountSwitches } from "./state";

interface FollowedSession {
  sessionId: string;
  hostUrl: string;
  close: () => void;
}

let recordRequest = 0;

let workerSessionId: string | null = null;
let workerLoadedEarlier = false;
let workerLiveCap = MAX_LIVE_OAR_RECORDS;
let workerLatestSeq = 0;
function saveWorkerSnapshot(hostUrl: string): void {
  const recs = oarRecords();
  if (!workerSessionId || recs.length === 0) return;
  saveCachedOarSession({
    hostUrl,
    sessionId: workerSessionId,
    records: recs,
    latestGlobalSeq: Math.max(workerLatestSeq, lastSeqIn(recs)),
    nativeAgents: nativeAgents(),
    session: currentOarSession(),
    earlierNextBeforeSeq: workerEarlierNextBeforeSeq(),
    earlierExhausted: workerEarlierExhausted(),
    loadedEarlier: workerLoadedEarlier,
  });
}
const workerEarlierNextBeforeSeq = signal<number | null>(null);
const workerEarlierExhausted = signal(false);

let workerStream: FollowedSession | null = null;

let helperStream: { close: () => void } | null = null;

let helperRequest: symbol | null = null;

let childrenTimer: ReturnType<typeof setTimeout> | null = null;

export function closeWorkerStream() {
  workerStream?.close();
  workerStream = null;
  workerLoadedEarlier = false;
  oarReconnecting.set(false);
  currentOarSession.set(null);
}

export function closeHelper() {
  helperStream?.close();
  helperStream = null;
  helperView.set(null);
}

export function scheduleChildrenRefresh(host: HostConfig) {
  if (childrenTimer) return;
  childrenTimer = setTimeout(() => {
    childrenTimer = null;
    const parent = currentTodo()?.oarSessionId;
    if (parent && activeView().kind === "worker") void loadChildren(host, parent, recordRequest, true);
  }, 1500);
}

export async function inspectHelper(session: ChildSession) {
  const host = hostConfig();
  if (
    !host ||
    session.kind !== "helper" ||
    !session.parentSessionId ||
    session.parentSessionId !== currentTodo()?.oarSessionId
  )
    return;
  closeHelper();
  const request = Symbol(session.id);
  helperRequest = request;
  helperView.set({ session, records: [], loading: true });
  const update = (patch: Partial<NonNullable<ReturnType<typeof helperView>>>) => {
    const view = helperView();
    if (view && helperRequest === request) helperView.set({ ...view, ...patch });
  };
  try {
    const data = await fetchOarRecords(host, session.id);
    if (!helperView() || helperRequest !== request) return;
    update({ loading: false, records: data.records });
    const stream = openRecordStream(host, session.id, newestSeq(data), {
      onRecords: (records) => {
        update({ records: mergeRecords(helperView()?.records ?? [], records) });
        if (changesSessionStatus(records)) scheduleChildrenRefresh(host);
      },
      onReconnecting: (reconnecting) => {
        update({ reconnecting });
        if (!reconnecting) scheduleChildrenRefresh(host);
      },
      onExpired: () => {
        const view = helperView();
        if (view && helperRequest === request) void inspectHelper(view.session);
      },
    });
    helperStream = stream;
  } catch {
    update({ loading: false, error: t("storeOar.helperLoadFailed") });
  }
}

function newestSeq(page: { records: OarStreamRecord[]; latestGlobalSeq: number }) {
  return Math.max(page.latestGlobalSeq, lastSeqIn(page.records));
}

function dropEchoedInputs(records: OarStreamRecord[]) {
  const echoed = new Set(records.map((r) => r.payload?.clientMessageId));
  if (pendingInputs().some((p) => echoed.has(p.id)))
    pendingInputs.update((prev) => prev.filter((p) => !echoed.has(p.id)));
  const session = currentOarSession();
  if (session?.queuedInputs?.some((q) => echoed.has(q.clientMessageId))) {
    currentOarSession.set({
      ...session,
      queuedInputs: session.queuedInputs.filter((q) => !echoed.has(q.clientMessageId)),
    });
  }
}

function pruneSwitchState(session: { id: string; switchingAccount?: boolean }) {
  const next = pruneActiveAccountSwitchesForSession(
    activeAccountSwitches(),
    session.id,
    Boolean(session.switchingAccount),
  );
  if (next !== activeAccountSwitches()) activeAccountSwitches.set(next);
}

export function refreshCurrentOarSession(host: HostConfig) {
  const activeSid = currentTodo()?.oarSessionId;
  if (!activeSid || activeView().kind !== "worker") return;
  void fetchOarSession(host, activeSid)
    .then((session) => {
      if (session) pruneSwitchState(session);
      if (session && currentTodo()?.oarSessionId === activeSid) currentOarSession.set(session);
    })
    .catch(() => {});
}

function receiveWorkerRecords(host: HostConfig, records: OarStreamRecord[]) {
  const agents = new Map(nativeAgents().map((path) => [path.join("\n"), path]));
  for (const r of records) {
    const path = r.payload?.agentPath;
    if (Array.isArray(path) && path.length > 0) agents.set(path.join("\n"), path.map(String));
  }
  batch(() => {
    const merged = mergeRecords(oarRecords(), records);
    const shown = workerLoadedEarlier ? merged : capLiveRecords(merged, workerLiveCap);
    const cut = cursorAfterCap(merged, shown);
    oarRecords.set(shown);
    if (cut) {
      workerEarlierNextBeforeSeq.set(cut.nextBeforeSeq);
      workerEarlierExhausted.set(cut.exhausted);
    }
    if (agents.size !== nativeAgents().length) nativeAgents.set([...agents.values()]);
    dropEchoedInputs(records);
  });
  if (changesSessionStatus(records)) {
    scheduleChildrenRefresh(host);
    const activeSid = currentTodo()?.oarSessionId;
    if (activeSid) {
      void fetchOarSession(host, activeSid)
        .then((session) => {
          if (session) pruneSwitchState(session);
          if (session && currentTodo()?.oarSessionId === activeSid) currentOarSession.set(session);
        })
        .catch(() => {});
    }
  }
}

export async function loadWorkerRecords(host: HostConfig, id: string) {
  const request = ++recordRequest;
  if (workerStream && (workerStream.sessionId !== id || workerStream.hostUrl !== host.url))
    closeWorkerStream();
  const switched = workerSessionId !== id;
  if (switched && workerSessionId) {
    saveWorkerSnapshot(host.url);
  }
  const cached = switched ? getCachedOarSession(host.url, id) : null;
  if (switched) {
    workerLoadedEarlier = cached?.loadedEarlier ?? false;
    workerLiveCap = Math.max(MAX_LIVE_OAR_RECORDS, cached?.records.length ?? MAX_LIVE_OAR_RECORDS);
    workerLatestSeq = cached?.latestGlobalSeq ?? 0;
    oarRecords.set(cached ? cached.records : []);
    currentOarSession.set(cached ? cached.session : null);
    if (cached) nativeAgents.set(cached.nativeAgents);
    earlierError.set(null);
    workerEarlierNextBeforeSeq.set(cached ? cached.earlierNextBeforeSeq : null);
    workerEarlierExhausted.set(cached ? cached.earlierExhausted : false);
  }
  workerSessionId = id;
  void loadChildren(host, id, request);
  oarLoading.set(oarRecords().length === 0);
  oarError.set(null);
  try {
    let streamAfterSeq = 0;
    const applyFull = (res: Awaited<ReturnType<typeof fetchOarRecords>>, replace: boolean) => {
      const cursor = resolveInitialEarlierCursor(res.records, res.nextBeforeSeq);
      streamAfterSeq = newestSeq(res);
      workerLatestSeq = streamAfterSeq;
      batch(() => {
        nativeAgents.set(res.nativeAgents);
        const nextRecords = replace ? res.records : joinNewestPage(oarRecords(), res.records);
        workerLiveCap = Math.max(MAX_LIVE_OAR_RECORDS, nextRecords.length);
        oarRecords.set(nextRecords);
        workerEarlierNextBeforeSeq.set(cursor.nextBeforeSeq);
        workerEarlierExhausted.set(cursor.exhausted);
        dropEchoedInputs(res.records);
      });
      saveWorkerSnapshot(host.url);
    };
    if (cached) {
      const [delta, sessionMeta] = await Promise.all([
        fetchIncrementalOarRecords(host, id, cached.latestGlobalSeq),
        fetchOarSession(host, id).catch(() => null),
      ]);
      if (request !== recordRequest || currentTodo()?.oarSessionId !== id) return;
      if (sessionMeta) {
        pruneSwitchState(sessionMeta);
        currentOarSession.set(sessionMeta);
      }
      if (delta.mode === "delta") {
        streamAfterSeq = Math.max(cached.latestGlobalSeq, delta.latestGlobalSeq);
        workerLatestSeq = streamAfterSeq;
        batch(() => {
          if (delta.nativeAgents.length > 0) nativeAgents.set(delta.nativeAgents);
          if (delta.records.length > 0) {
            const merged = mergeRecords(oarRecords(), delta.records);
            workerLiveCap = Math.max(MAX_LIVE_OAR_RECORDS, merged.length);
            oarRecords.set(merged);
            dropEchoedInputs(delta.records);
          }
        });
        saveWorkerSnapshot(host.url);
      } else {
        deleteCachedOarSession(host.url, id);
        workerLoadedEarlier = false;
        const res = await fetchOarRecords(host, id);
        if (request !== recordRequest || currentTodo()?.oarSessionId !== id) return;
        applyFull(res, true);
      }
    } else {
      const [res, sessionMeta] = await Promise.all([
        fetchOarRecords(host, id),
        fetchOarSession(host, id).catch(() => null),
      ]);
      if (request !== recordRequest || currentTodo()?.oarSessionId !== id) return;
      if (sessionMeta) {
        pruneSwitchState(sessionMeta);
        currentOarSession.set(sessionMeta);
      }
      applyFull(res, false);
    }
    if (workerStream) return;
    const batcher = createOarRecordBatcher((records) => receiveWorkerRecords(host, records));
    const stream = openRecordStream(host, id, streamAfterSeq, {
      onRecords: (records) => batcher.push(records),
      onReconnecting: (reconnecting) => oarReconnecting.set(reconnecting),
      onExpired: () => {
        batcher.close();
        workerStream?.close();
        workerStream = null;
        workerLoadedEarlier = false;
        deleteCachedOarSession(host.url, id);
        oarRecords.set([]);
        void loadWorkerRecords(host, id);
      },
    });
    workerStream = {
      sessionId: id,
      hostUrl: host.url,
      close: () => {
        batcher.close();
        stream.close();
      },
    };
  } catch (err) {
    if (request === recordRequest) oarError.set(errorText(err));
  } finally {
    if (request === recordRequest) oarLoading.set(false);
  }
}

export const coordinatorSessions = signal<OarStreamRecord[][]>([]);

export const coordinatorRecords = computed(() => coordinatorSessions().flat());

let coordinatorStream: (FollowedSession & { threadId: string }) | null = null;

let coordinatorRequest = 0;

const COORDINATOR_HISTORY_READS = 6;

export function closeCoordinatorStream() {
  coordinatorRequest++;
  coordinatorStream?.close();
  coordinatorStream = null;
  coordinatorSessions.set([]);
}

const COORDINATOR_THINKING_BATCH_MS = 80;

export function createCoordinatorChunkBatcher(
  onFlush: (records: OarStreamRecord[]) => void,
  delayMs = COORDINATOR_THINKING_BATCH_MS,
) {
  return createOarRecordBatcher(onFlush, delayMs);
}

function followCoordinatorSession(host: HostConfig, threadId: string, sessionId: string, afterSeq: number) {
  coordinatorStream?.close();
  const batcher = createCoordinatorChunkBatcher((records) => {
    coordinatorSessions.update((all) => [
      ...all.slice(0, -1),
      capLiveRecords(mergeRecords(all.at(-1) ?? [], records)),
    ]);
  });
  const stream = openRecordStream(host, sessionId, afterSeq, {
    onRecords: (records) => batcher.push(records),
    onReconnecting: () => {},
    onExpired: () => {
      closeCoordinatorStream();
      void loadCoordinatorRecords(host, threadId);
    },
  });
  coordinatorStream = {
    threadId,
    sessionId,
    hostUrl: host.url,
    close: () => {
      batcher.close();
      stream.close();
    },
  };
}

export async function loadCoordinatorRecords(host: HostConfig, threadId: string) {
  const request = ++coordinatorRequest;
  const stale = () => request !== coordinatorRequest || currentConversationId() !== threadId;
  try {
    const { sessions } = await cairnFetch<{ sessions?: ChildSession[] }>(
      host,
      oarSessionsPath({ kind: "coordinator", parentChiefThreadId: threadId, limit: 100 }),
    );
    if (stale() || !Array.isArray(sessions)) return;
    const own = sessions.filter((s) => s.parentChiefThreadId === threadId);
    const newest = own[0];
    if (!newest || newest.id === coordinatorStream?.sessionId) return;
    const oldestMessage = Math.min(...messages().map((m) => new Date(m.createdAt ?? Date.now()).getTime()));
    const loaded: OarStreamRecord[][] = [];
    let latest = 0;
    let reads = 0;
    for (const session of own) {
      let page = await fetchOarRecords(host, session.id);
      if (stale()) return;
      if (session === newest) latest = newestSeq(page);
      let records = page.records;
      reads++;
      while (reads < COORDINATOR_HISTORY_READS && records[0] && records[0].globalSeq > 1 && records[0].at > oldestMessage) {
        page = await fetchOarRecords(host, session.id, undefined, records[0].globalSeq);
        if (stale()) return;
        if (page.records.length === 0) break;
        records = mergeRecords(page.records, records);
        reads++;
      }
      loaded.unshift(records);
      if (reads >= COORDINATOR_HISTORY_READS || (records[0] && records[0].at <= oldestMessage)) break;
    }
    coordinatorSessions.set(loaded);
    followCoordinatorSession(host, threadId, newest.id, latest);
  } catch {
    if (!stale()) showToast(t("storeOar.stepsLoadFailed"));
  }
}

async function loadChildren(host: HostConfig, parent: string, request: number, quiet = false) {
  try {
    const { sessions } = await cairnFetch<{ sessions: ChildSession[] }>(
      host,
      oarSessionsPath({ kind: "helper", parentSessionId: parent, limit: 200 }),
    );
    if (recordRequest !== request || currentTodo()?.oarSessionId !== parent || !Array.isArray(sessions))
      return;
    const children = childrenOf(parent, sessions);
    helperSessions.set(children);
    const view = helperView();
    const session = children.find((s) => s.id === view?.session.id);
    if (view && session && session.status !== view.session.status) helperView.set({ ...view, session });
  } catch {
    if (!quiet && recordRequest === request && currentTodo()?.oarSessionId === parent)
      showToast(t("storeOar.helpersListFailed"));
  }
}

let handoffSessionId: string | null = null;

let handoffRequest = 0;

export function resetHandoffState() {
  handoffRequest += 1;
  handoffSessionId = null;
  batch(() => {
    handoffTargets.set([]);
    handoffTargetsLoading.set(false);
    handoffTargetsError.set(null);
    handoffBusyMachineId.set(null);
    handoffError.set(null);
  });
}

export async function loadHandoffTargets(sessionId: string, offlineMachineId?: string | null) {
  const host = hostConfig();
  if (!host || !sessionId) return;
  const request = ++handoffRequest;
  const switchedSession = handoffSessionId !== sessionId;
  handoffSessionId = sessionId;
  batch(() => {
    if (switchedSession) {
      handoffTargets.set([]);
      handoffError.set(null);
      handoffBusyMachineId.set(null);
    }
    handoffTargetsLoading.set(true);
    handoffTargetsError.set(null);
  });
  try {
    const raw = await fetchOarHandoffTargets(host, sessionId);
    if (request !== handoffRequest || handoffSessionId !== sessionId) return;
    handoffTargets.set(normalizeHandoffTargets(raw, offlineMachineId));
  } catch (err) {
    if (request !== handoffRequest || handoffSessionId !== sessionId) return;
    handoffTargetsError.set(
      t("storeOar.handoffTargetsFailed", { message: errorText(err) }),
    );
  } finally {
    if (request === handoffRequest) handoffTargetsLoading.set(false);
  }
}

export async function runMachineHandoff(
  sessionId: string,
  target: OarHandoffTarget,
): Promise<boolean> {
  const host = hostConfig();
  if (!host || !sessionId || handoffBusyMachineId() !== null) return false;
  handoffBusyMachineId.set(target.machineId);
  handoffError.set(null);
  try {
    await handoffOarSession(host, sessionId, { machineId: target.machineId });
    handoffBusyMachineId.set(null);
    const prefix = t("storeOar.handoffPrefix");
    const suffix = t("storeOar.handoffSuffix");
    showToast(getLocale().startsWith("zh") ? joinWords(prefix, target.name, suffix) : `${prefix} ${target.name} ${suffix}`);
    await sessionBridge.refreshBootstrapQuiet();
    if (currentTodo()?.oarSessionId === sessionId) {
      await loadWorkerRecords(host, sessionId);
    }
    return true;
  } catch (err) {
    const message = formatHandoffError(target.name, err);
    handoffBusyMachineId.set(null);
    handoffError.set(message);
    showToast(message);
    void loadHandoffTargets(sessionId, currentTodo()?.execution?.machineId);
    return false;
  }
}

export const hasEarlierRecords = () =>
  hasMoreEarlierRecords(oarRecords(), workerEarlierNextBeforeSeq(), workerEarlierExhausted());

const MAX_COMPACT_SKIP_PAGES = 2;

export async function loadEarlierRecords(): Promise<boolean> {
  const host = hostConfig();
  const id = workerSessionId;
  let cursor = workerEarlierNextBeforeSeq() ?? oarRecords()[0]?.globalSeq ?? 1;
  if (!host || !id || workerEarlierExhausted() || cursor <= 1 || earlierLoading()) return false;
  earlierLoading.set(true);
  earlierError.set(null);
  try {
    let addedAny = false;
    for (let attempt = 0; attempt < MAX_COMPACT_SKIP_PAGES; attempt += 1) {
      const page = await fetchOarRecords(host, id, undefined, cursor);
      if (workerSessionId !== id) return false;
      const currentRecords = oarRecords();
      const next = resolveNextEarlierCursor({
        requestedBeforeSeq: cursor,
        prevRecords: currentRecords,
        pageRecords: page.records,
        serverNextBeforeSeq: page.nextBeforeSeq,
      });
      batch(() => {
        if (next.advanced) {
          workerLoadedEarlier = true;
          oarRecords.set(next.merged);
        }
        workerEarlierNextBeforeSeq.set(next.nextBeforeSeq);
        workerEarlierExhausted.set(next.exhausted);
        earlierError.set(null);
      });
      if (next.advanced) {
        addedAny = true;
        break;
      }
      if (next.exhausted || next.nextBeforeSeq === null) break;
      cursor = next.nextBeforeSeq;
    }
    return addedAny;
  } catch (err) {
    if (workerSessionId === id) {
      earlierError.set(errorText(err) || t("storeOar.earlierLoadFailed"));
    }
    return false;
  } finally {
    earlierLoading.set(false);
  }
}

export function getWorkerSessionId(): string | null {
  return workerSessionId;
}

export function resetWorkerRecordState() {
  workerLiveCap = MAX_LIVE_OAR_RECORDS;
  workerLatestSeq = 0;
  clearCachedOarSessions();
  recordRequest++;
  workerSessionId = null;
  workerLoadedEarlier = false;
  earlierError.set(null);
  workerEarlierNextBeforeSeq.set(null);
  workerEarlierExhausted.set(false);
}

export const taskSteps = signal<Record<string, string>>({});
export function liveStep(todo: CairnTodo): string {
  return phaseTone(todo.phase) === "running" && !todo.waitingOn && !todo.quotaWait ? (taskSteps()[todo.oarSessionId ?? ""] ?? "") : "";
}
const taskStreams = new Map<string, () => void>();
const TASK_STEP_RECORDS = 60;

export function followTaskSteps(sessionIds: string[]) {
  const host = hostConfig();
  const wanted = new Set(host ? sessionIds : []);
  const removedIds: string[] = [];
  for (const [id, close] of taskStreams) {
    if (wanted.has(id)) continue;
    close();
    taskStreams.delete(id);
    removedIds.push(id);
  }
  const currentSteps = taskSteps();
  const staleStepKeys = Object.keys(currentSteps).filter((id) => !wanted.has(id));
  if (removedIds.length > 0 || staleStepKeys.length > 0) {
    taskSteps.update((all) => {
      const next = { ...all };
      let changed = false;
      for (const id of new Set([...removedIds, ...staleStepKeys])) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : all;
    });
  }
  if (!host) return;
  for (const id of wanted) if (!taskStreams.has(id)) void followTaskStep(host, id);
}

async function followTaskStep(host: HostConfig, id: string) {
  let records: OarStreamRecord[] = [];
  let closed = false;
  let stream: { close: () => void } | null = null;
  const receive = (fresh: OarStreamRecord[]) => {
    if (closed) return;
    records = mergeRecords(records, fresh).slice(-TASK_STEP_RECORDS);
    const step = latestStep(records, traceLocale());
    if (step && taskSteps()[id] !== step) taskSteps.update((all) => ({ ...all, [id]: step }));
  };
  const batcher = createOarRecordBatcher(receive, 250);
  const close = () => {
    if (closed) return;
    closed = true;
    batcher.close();
    stream?.close();
    stream = null;
  };
  taskStreams.set(id, close);
  try {
    const page = await fetchOarRecords(host, id, TASK_STEP_RECORDS);
    if (closed) return;
    receive(page.records);
    stream = openRecordStream(host, id, newestSeq(page), {
      onRecords: (fresh) => batcher.push(fresh),
      onReconnecting: () => {},
      onExpired: () => {
        if (taskStreams.get(id) !== close) return;
        close();
        taskStreams.delete(id);
        void followTaskStep(host, id);
      },
    });
  } catch {
    close();
    if (taskStreams.get(id) === close) taskStreams.delete(id);
  }
}

export function patchCurrentOarQueued(sessionId: string, updater: (items: OarQueuedInput[]) => OarQueuedInput[]) {
  currentOarSession.update((cur) => {
    if (!cur || cur.id !== sessionId) return cur;
    return { ...cur, queuedInputs: updater(cur.queuedInputs ?? []) };
  });
}

export async function sendQueuedOarInput(sessionId: string, item: Pick<OarQueuedInput, "clientMessageId" | "text">): Promise<void> {
  const host = hostConfig();
  if (!host) return;
  patchCurrentOarQueued(sessionId, (prev) => prev.filter((q) => q.clientMessageId !== item.clientMessageId));
  pendingInputs.update((prev) =>
    prev.some((p) => p.id === item.clientMessageId) ? prev : [...prev, { sessionId, id: item.clientMessageId, text: item.text }],
  );
  try {
    await sendOarInput(host, sessionId, item.text, item.clientMessageId, "interrupt");
  } catch (err) {
    pendingInputs.update((prev) => prev.filter((p) => p.id !== item.clientMessageId));
    showToast(t("storeOar.sendFailed", { message: errorText(err) }));
  }
  refreshCurrentOarSession(host);
}

export async function withdrawQueuedOarInput(sessionId: string, clientMessageId: string): Promise<void> {
  const host = hostConfig();
  if (!host) return;
  patchCurrentOarQueued(sessionId, (prev) => prev.filter((q) => q.clientMessageId !== clientMessageId));
  try {
    await withdrawOarInput(host, sessionId, clientMessageId);
  } catch (err) {
    showToast(t("storeOar.withdrawFailed", { message: errorText(err) }));
  }
  refreshCurrentOarSession(host);
}
