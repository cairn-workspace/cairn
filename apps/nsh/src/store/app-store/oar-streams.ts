import { computed, signal } from "nsh";
import { cairnFetch, fetchOarRecords } from "../../api/cairn-client";
import type { HostConfig, OarStreamRecord } from "../../api/types";
import { mergeRecords, openRecordStream } from "../../lib/record-stream";
import { showToast } from "../../lib/toast";
import { latestStep } from "../../lib/trace-text";
import type { ChildSession } from "../../lib/work-trace";
import { currentConversationId, hostConfig, messages, traceLocale } from "./state";

interface FollowedSession {
  sessionId: string;
  hostUrl: string;
  close: () => void;
}

function newestSeq(page: { records: OarStreamRecord[]; latestGlobalSeq: number }) {
  return Math.max(page.latestGlobalSeq, page.records.at(-1)?.globalSeq ?? 0);
}

const coordinatorSessions = signal<OarStreamRecord[][]>([]);

export const coordinatorRecords = computed(() => coordinatorSessions().flat());

let coordinatorStream: (FollowedSession & { threadId: string }) | null = null;

let coordinatorRequest = 0;

const COORDINATOR_HISTORY_READS = 6;
const COORDINATOR_EARLIER_READS = 40;

export function closeCoordinatorStream() {
  coordinatorRequest++;
  coordinatorStream?.close();
  coordinatorStream = null;
  coordinatorSessions.set([]);
}

function followCoordinatorSession(host: HostConfig, threadId: string, sessionId: string, afterSeq: number) {
  coordinatorStream?.close();
  const stream = openRecordStream(host, sessionId, afterSeq, {
    onRecords: (records) =>
      coordinatorSessions.update((all) => [...all.slice(0, -1), mergeRecords(all.at(-1) ?? [], records)]),
    onReconnecting: () => {},
    onExpired: () => {
      closeCoordinatorStream();
      void loadCoordinatorRecords(host, threadId);
    },
  });
  coordinatorStream = { threadId, sessionId, hostUrl: host.url, close: stream.close };
}

export async function loadCoordinatorRecords(host: HostConfig, threadId: string, opts?: { earlier: boolean }) {
  const request = ++coordinatorRequest;
  const mostReads = opts?.earlier ? COORDINATOR_EARLIER_READS : COORDINATOR_HISTORY_READS;
  const stale = () => request !== coordinatorRequest || currentConversationId() !== threadId;
  try {
    const { sessions } = await cairnFetch<{ sessions?: ChildSession[] }>(host, "/api/oar/sessions?kind=coordinator&limit=1000");
    if (stale() || !Array.isArray(sessions)) return;
    const own = sessions.filter((s) => s.parentChiefThreadId === threadId);
    const newest = own[0];
    if (!newest) return;
    const following = newest.id === coordinatorStream?.sessionId;
    if (following && !opts?.earlier) return;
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
      while (reads < mostReads && records[0] && records[0].globalSeq > 1 && records[0].at > oldestMessage) {
        page = await fetchOarRecords(host, session.id, undefined, records[0].globalSeq);
        if (stale()) return;
        if (page.records.length === 0) break;
        records = mergeRecords(page.records, records);
        reads++;
      }
      loaded.unshift(records);
      if (reads >= mostReads || (records[0] && records[0].at <= oldestMessage)) break;
    }
    if (following) {
      const live = coordinatorSessions().at(-1) ?? [];
      coordinatorSessions.set([...loaded.slice(0, -1), mergeRecords(loaded.at(-1) ?? [], live)]);
      return;
    }
    coordinatorSessions.set(loaded);
    followCoordinatorSession(host, threadId, newest.id, latest);
  } catch {
    if (!stale()) showToast("读取主对话的步骤失败");
  }
}

export const taskSteps = signal<Record<string, string>>({});
const taskStreams = new Map<string, () => void>();
const TASK_STEP_RECORDS = 60;

export function followTaskSteps(sessionIds: string[]) {
  const host = hostConfig();
  const wanted = new Set(host ? sessionIds : []);
  for (const [id, close] of taskStreams) {
    if (wanted.has(id)) continue;
    close();
    taskStreams.delete(id);
  }
  if (!host) return;
  for (const id of wanted) if (!taskStreams.has(id)) void followTaskStep(host, id);
}

async function followTaskStep(host: HostConfig, id: string) {
  let records: OarStreamRecord[] = [];
  let closed = false;
  let stream: { close: () => void } | null = null;
  const close = () => {
    closed = true;
    stream?.close();
  };
  const receive = (fresh: OarStreamRecord[]) => {
    records = mergeRecords(records, fresh).slice(-TASK_STEP_RECORDS);
    const step = latestStep(records, traceLocale());
    if (step && taskSteps()[id] !== step) taskSteps.update((all) => ({ ...all, [id]: step }));
  };
  taskStreams.set(id, close);
  try {
    const page = await fetchOarRecords(host, id, TASK_STEP_RECORDS);
    if (closed) return;
    receive(page.records);
    stream = openRecordStream(host, id, newestSeq(page), {
      onRecords: receive,
      onReconnecting: () => {},
      onExpired: () => void followTaskStep(host, id),
    });
  } catch {
    if (taskStreams.get(id) === close) taskStreams.delete(id);
  }
}
