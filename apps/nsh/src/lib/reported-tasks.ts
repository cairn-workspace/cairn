import type { CairnMessage } from "../api/types";
const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (...vals: unknown[]): string => {
  for (const v of vals) if (typeof v === "string" && v.trim()) return v.trim();
  return "";
};

export type ThreadReportPhase = "done" | "failed" | "review" | "needs-you" | "working";

export interface ThreadReportItem {
  id: string;
  todoId: string;
  phase: ThreadReportPhase;
  seqNum: number;
  title: string;
  line?: string;
  verified?: boolean;
  buildId?: string;
  wakeStepId?: string;
  fromThreadId?: string;
}

export interface PlacedReports {
  forReply: Map<string, ThreadReportItem[]>;
  standaloneBefore: Map<string, ThreadReportItem[]>;
  trailing: ThreadReportItem[];
  ids: Set<string>;
}

const VALID_PHASES: ReadonlySet<string> = new Set(["done", "failed", "review", "needs-you", "working"]);

export function reportedTaskOf(content: unknown, id = ""): ThreadReportItem | null {
  const rec = obj(content);
  if (rec.kind !== "thread-report") return null;
  const todoId = str(rec.todoId);
  const phase = str(rec.phase);
  const title = str(rec.title);
  const seqNum = typeof rec.seqNum === "number" && Number.isFinite(rec.seqNum) ? rec.seqNum : 0;
  if (!todoId || !VALID_PHASES.has(phase) || !title) return null;
  const line = str(rec.line);
  const buildId = str(rec.buildId);
  const wakeStepId = str(rec.wakeStepId);
  const fromThreadId = str(rec.fromThreadId);
  return {
    id: id || todoId,
    todoId,
    phase: phase as ThreadReportPhase,
    seqNum,
    title,
    ...(line ? { line } : {}),
    ...(typeof rec.verified === "boolean" ? { verified: rec.verified } : {}),
    ...(buildId ? { buildId } : {}),
    ...(wakeStepId ? { wakeStepId } : {}),
    ...(fromThreadId ? { fromThreadId } : {}),
  };
}

function dedupeReports(items: ThreadReportItem[]): ThreadReportItem[] {
  const byTodo = new Map<string, ThreadReportItem>();
  const order: string[] = [];
  for (const item of items) {
    if (!byTodo.has(item.todoId)) order.push(item.todoId);
    byTodo.set(item.todoId, item);
  }
  return order.map((todoId) => byTodo.get(todoId)!);
}

function defaultIsAssistantReply(msg: CairnMessage): boolean {
  return msg.role === "assistant" && typeof msg.content === "string" && msg.content.trim().length > 0;
}

export function placeReportedTasks(
  messages: CairnMessage[],
  isAssistantReply: (msg: CairnMessage) => boolean = defaultIsAssistantReply,
): PlacedReports {
  const forReply = new Map<string, ThreadReportItem[]>();
  const standaloneBefore = new Map<string, ThreadReportItem[]>();
  const ids = new Set<string>();
  let waiting: ThreadReportItem[] = [];
  for (const msg of messages) {
    const report = reportedTaskOf(msg.content, msg.id);
    if (report) {
      waiting.push(report);
      ids.add(msg.id);
      continue;
    }
    if (waiting.length > 0) {
      const batch = dedupeReports(waiting);
      if (isAssistantReply(msg)) {
        forReply.set(msg.id, batch);
      } else {
        standaloneBefore.set(msg.id, batch);
      }
      waiting = [];
    }
  }
  return { forReply, standaloneBefore, trailing: dedupeReports(waiting), ids };
}

