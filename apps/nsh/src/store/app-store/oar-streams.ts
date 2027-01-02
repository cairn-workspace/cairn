import { latestStep } from "../../lib/trace-text";
import { showToast } from "../../lib/toast";
import type { ChildSession } from "../../lib/work-trace";
import { t } from "../../i18n";
import { oarSessionsPath } from "../../../../../packages/shared/src/protocol/client-api/index";
import { cairnFetch, fetchOarRecords } from "../../api/cairn-client";
import { computed, signal } from "nsh";
import type { CairnTodo, HostConfig, OarStreamRecord } from "../../api/types";
import { phaseTone } from "../../lib/format";
import { capLiveRecords, createOarRecordBatcher, lastSeqIn, mergeRecords, openRecordStream } from "../../lib/record-stream";
import { currentConversationId, hostConfig, messages, traceLocale } from "./state";
import { rememberCoordinatorSessions, rememberedCoordinatorSessions } from "./session-sync-state";

interface FollowedSession {
  sessionId: string;
  hostUrl: string;
  close: () => void;
}

function newestSeq(page: { records: OarStreamRecord[]; latestGlobalSeq: number }) {
  return Math.max(page.latestGlobalSeq, lastSeqIn(page.records));
}

export const coordinatorSessions = signal<OarStreamRecord[][]>([]);

export const coordinatorRecords = computed(() => coordinatorSessions().flat());

let coordinatorStream: (FollowedSession & { threadId: string }) | null = null;

let coordinatorRequest = 0;

const COORDINATOR_HISTORY_READS = 6;

export function switchCoordinatorStream(threadId: string | null) {
  coordinatorRequest++;
  coordinatorStream?.close();
  coordinatorStream = null;
  coordinatorSessions.set(threadId ? (rememberedCoordinatorSessions(threadId) ?? []) : []);
}

export function closeCoordinatorStream() {
  switchCoordinatorStream(null);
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
    coordinatorSessions.update((all) => {
      const next = [
        ...all.slice(0, -1),
        capLiveRecords(mergeRecords(all.at(-1) ?? [], records)),
      ];
      rememberCoordinatorSessions(threadId, next);
      return next;
    });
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
    rememberCoordinatorSessions(threadId, loaded);
    coordinatorSessions.set(loaded);
    followCoordinatorSession(host, threadId, newest.id, latest);
  } catch {
    if (!stale()) showToast(t("storeOar.stepsLoadFailed"));
  }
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
