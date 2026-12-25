import { GIT_RECEIPT_STREAM_TYPE } from "../../../../packages/shared/src/records/stream";
import { withoutRepliesTail } from "../../../../packages/shared/src/protocol/replies-tail";
import type { CairnMessage, OarStreamRecord } from "../api/types";
import { questionCardOf } from "./pending-question";
import { secretCardOf } from "./secret-card";
import { threadReportOf } from "./thread-reports";
import { coalesceFindTools, decode, endsThought, isStoredCall, obj, resumeReplayFilter, str, thoughtTracker, tool, type TraceItem, TURN_ENDS, type WorkStep, worthShowing } from "./work-trace";

export interface PlacedWork {
  key: string;
  steps: WorkStep[];
  durationMs: number;
  state?: TraceItem["state"];
}

const momentOf = (value: unknown): number =>
  typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;

function plainWords(content: unknown): string {
  if (typeof content === "string") return Object.keys(obj(decode(content))).length > 0 ? "" : content.trim();
  if (!Array.isArray(content) || content.some((part) => obj(part).type !== "text")) return "";
  return content.map((part) => str(obj(part).text)).join("\n").trim();
}

export function placeCoordinatorWork(
  messages: CairnMessage[],
  records: OarStreamRecord[],
  running: boolean,
): { before: Map<string, PlacedWork>; trailing?: PlacedWork; folded: Set<string> } {
  const spans = new Map<WorkStep, { turn: number; startedAt: number; endedAt: number }>();
  const turnStarts: number[] = [];
  const spoken: { turn: number; startedAt: number; text: string; open: boolean }[] = [];
  let turn = 0;
  let open: WorkStep[] = [];
  const calls = new Map<string, WorkStep>();
  const thoughts = thoughtTracker();
  const isReplay = resumeReplayFilter();
  const settleOpen = (status: "done" | "stopped") => {
    for (const step of open) if (step.status === "running") step.status = status;
    open = [];
    calls.clear();
  };
  let housekeeping = false;
  let boundary = "";
  for (const rec of records) {
    const p = obj(rec.payload);
    const session = `${rec.sessionId}-${rec.runEpoch}`;
    if (endsThought(rec)) thoughts.settle(rec.at);
    if (session !== boundary) {
      settleOpen("stopped");
      boundary = session;
    }
    if (rec.kind === "user") {
      turn++;
      turnStarts.push(rec.at);
      housekeeping = JSON.stringify(p).includes("[memory_flush]");
    }
    if (isReplay(rec)) continue;
    const speech = spoken.at(-1);
    if (rec.kind === "assistant") {
      if (speech?.open) speech.text += typeof p.text === "string" ? p.text : "";
      else spoken.push({ turn, startedAt: rec.at, text: typeof p.text === "string" ? p.text : "", open: true });
    } else if (speech && ["tool", "thinking", "user"].includes(rec.kind)) speech.open = false;
    if (rec.kind === "lifecycle" && TURN_ENDS.includes(str(p.event)))
      settleOpen(
        p.event === "turn_aborted" || /^(cancelled|canceled|interrupted|stopped|aborted)$/.test(str(p.status, p.outcome))
          ? "stopped"
          : "done",
      );
    if (rec.kind === "thinking" && !housekeeping) {
      const step = thoughts.add(p, `${session}-${rec.globalSeq}`, rec.at) ?? thoughts.current();
      if (step) spans.set(step, { turn, startedAt: spans.get(step)?.startedAt ?? rec.at, endedAt: rec.at });
      continue;
    }
    if (rec.kind !== "tool" || housekeeping || p.type === GIT_RECEIPT_STREAM_TYPE) continue;
    const added: WorkStep[] = [];
    const step = tool(added, calls, p, JSON.stringify([session, p.agentPath ?? []]), `${session}-${rec.globalSeq}`, rec.at);
    if (added.length > 0) open.push(step);
    spans.set(step, { turn, startedAt: spans.get(step)?.startedAt ?? rec.at, endedAt: rec.at });
  }
  if (!running) {
    settleOpen("stopped");
    const last = thoughts.current();
    if (last) last.underway = false;
  }

  const toolStarts = [...spans].filter(([step]) => step.kind === "tool").map(([, span]) => span);
  const asked = messages.filter((m) => m.role === "user").map((m) => momentOf(m.createdAt));
  const workFollows = (at: number, spokenIn: number) => {
    const nextAsk = Math.min(...asked.filter((moment) => moment > at));
    return toolStarts.some((span) => span.turn === spokenIn && span.startedAt >= at && span.startedAt < nextAsk);
  };
  const messageTimes = messages.filter((m) => !isStoredCall(m)).map((m) => momentOf(m.createdAt)).filter(Number.isFinite);
  const firstShown = messageTimes.length > 0 ? Math.min(...messageTimes) : Number.NEGATIVE_INFINITY;
  const cards = new Set(
    messages.flatMap((m) => (questionCardOf(m.content) ? ["Ask a Question"] : secretCardOf(m.content) ? ["Request a Key"] : [])),
  );
  const visibleWorkSpans = [...spans].filter(
    ([step, span]) => span.endedAt >= firstShown && !cards.has(step.title) && worthShowing(step),
  );
  const folded = new Set<string>();
  const rows: { id: string; at: number; report: boolean; reply: boolean }[] = [];
  for (const m of messages) {
    const at = momentOf(m.createdAt);
    if (isStoredCall(m) || !Number.isFinite(at)) continue;
    const words = m.role === "assistant" ? plainWords(m.content) : "";
    const spokenIn = turnStarts.filter((start) => start <= at).length;
    const saidAt = spoken.find((run) => run.turn === spokenIn && withoutRepliesTail(run.text).trim() === words)?.startedAt ?? at;
    if (words && workFollows(saidAt, spokenIn)) {
      folded.add(m.id);
      spans.set(
        { key: m.id, kind: "note", title: "", detail: words, icon: "search" },
        { turn: spokenIn, startedAt: saidAt, endedAt: saidAt },
      );
      continue;
    }
    const q = m.role === "assistant" ? questionCardOf(m.content) : null;
    if (q) {
      const priorUsers = asked.filter((moment) => moment <= at);
      const laterUsers = asked.filter((moment) => moment > at);
      const prevUserAt = priorUsers.length > 0 ? Math.max(...priorUsers) : Number.NEGATIVE_INFINITY;
      const nextUserAt = laterUsers.length > 0 ? Math.min(...laterUsers) : Number.POSITIVE_INFINITY;
      const hasWorkInWindow = visibleWorkSpans.some(([, span]) => span.endedAt >= prevUserAt && span.startedAt < nextUserAt);
      if (hasWorkInWindow) {
        folded.add(m.id);
        spans.set(
          { key: m.id, kind: "question", title: "", detail: "", question: q, icon: "message" },
          { turn: spokenIn, startedAt: at, endedAt: at },
        );
        continue;
      }
    }
    rows.push({ id: m.id, at, report: threadReportOf(m) !== null, reply: m.role === "assistant" });
  }
  const lastRowOfTurn = (n: number) =>
    rows.findLast((row) => row.reply && !row.report && row.at >= (turnStarts[n - 1] ?? Number.POSITIVE_INFINITY) && row.at < (turnStarts[n] ?? Number.POSITIVE_INFINITY));
  const before = new Map<string, PlacedWork>();
  let trailing: PlacedWork | undefined;
  let last: { group: PlacedWork; turn: number; endedAt: number } | undefined;
  const inOrder = [...spans].sort(([, a], [, b]) => a.startedAt - b.startedAt);
  for (const [step, span] of inOrder) {
    if (span.endedAt < firstShown) continue;
    if (step.kind === "thinking" && !step.underway && (lastRowOfTurn(span.turn)?.at ?? Number.POSITIVE_INFINITY) <= span.startedAt && !(running && span.turn === turn)) continue;
    if (step.kind !== "question" && (cards.has(step.title) || !worthShowing(step))) continue;
    const next = step.status === "running" || step.underway ? undefined : rows.find((row) => row.at > span.endedAt);
    const group = next ? before.get(next.id) : trailing;
    if (group) {
      group.steps.push(step);
      if (step.kind === "question") {
        last = undefined;
      } else {
        const from = last?.group === group && last.turn === span.turn ? last.endedAt : span.startedAt;
        group.durationMs += Math.max(0, span.endedAt - from);
        last = { group, turn: span.turn, endedAt: Math.max(from, span.endedAt) };
      }
      if (step.status === "stopped") group.state = "stopped";
      continue;
    }
    const created: PlacedWork = {
      key: step.key,
      steps: [step],
      durationMs: step.kind === "question" ? 0 : span.endedAt - span.startedAt,
    };
    last = step.kind === "question" ? undefined : { group: created, turn: span.turn, endedAt: span.endedAt };
    if (step.status === "stopped") created.state = "stopped";
    if (next) before.set(next.id, created);
    else trailing = created;
  }
  for (const group of before.values()) group.steps = coalesceFindTools(group.steps);
  if (trailing) {
    trailing.steps = coalesceFindTools(trailing.steps);
    if (running) trailing.state = "active";
  }
  return trailing ? { before, trailing, folded } : { before, folded };
}
