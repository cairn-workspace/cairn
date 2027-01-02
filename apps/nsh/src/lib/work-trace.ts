import { reconcileTraceItems } from "./work-trace-reconcile";
import { stripStandaloneAntigravityQuotaNotice } from "../../../../packages/shared/src/models/runner-accounts";
import {
  inputRepeatFilter,
  isMainCatchUpClientMessageId,
  systemInputSourceOf,
} from "../../../../packages/shared/src/protocol/input-record";
import {
  parseLegacyQuestionAnswerPrompt,
  questionAnswerRecordPayloadSchema,
} from "../../../../packages/shared/src/protocol/question-answer-record";
import { GIT_RECEIPT_STREAM_TYPE } from "../../../../packages/shared/src/protocol/stream";
import {
  WORKSPACE_CHECKOUT_STREAM_TYPE,
  workspaceCheckoutOfStreamPayload,
} from "../../../../packages/shared/src/protocol/stream-workspace-checkout";
import { isQuotaFailure } from "./format";
import { carriesOwnerWords, extractCoordinatorBriefing, ownerWordsOfWorkerPrompt } from "../../../../packages/shared/src/protocol/task-request";
import { NEEDS_OWNER_LABEL } from "../../../../packages/shared/src/protocol/prompt-protocol-markers";
import { withoutRepliesTail } from "../../../../packages/shared/src/protocol/replies-tail";
import {
  stripWorkerHandBackLines,
  withoutPartialHandBackLine,
} from "../../../../packages/shared/src/protocol/worker-hand-back";
import { TOOL_NAMES } from "../../../../packages/shared/src/protocol/tool-names";
import type { CairnMessage, OarStreamRecord } from "../api/types";
import type { ToolId } from "../i18n/tools";
import { approvalOf } from "./approval";
import { codeCardOf, connectorCardOf } from "./code-card";
import { ownBrowserSetupCallOf } from "./own-browser-setup";
import { questionCardOf } from "./pending-question";
import { reportedTaskOf } from "./reported-tasks";
import { secretCardOf } from "./secret-card";
import { takeoverCardOf } from "./takeover-card";
import { displayRaw } from "./tool-payload";
import {
  describeTool,
  isQuotaErrorPayload,
  isSystemContinuationPromptRecord,
  stepMark,
  taskCheckoutBranch,
  traceItemOfLifecycleNotice,
} from "./work-trace-tools";
import {
  type Data,
  type StepTokenUsage,
  type SystemInputKind,
  type TraceItem,
  type TruncatedStepRecord,
  type WorkStep,
  decode,
  isImageStep,
  obj,
  shortPath,
  stepImagePath,
  str,
  usageText,
} from "./work-trace-types";
import { applyFullToolRecords, calledTool, tool } from "./work-trace-step";

export {
  applyFullToolRecords,
  calledTool,
  describeTool,
  stepMark,
  taskCheckoutBranch,
  type StepTokenUsage,
  type SystemInputKind,
  type TraceItem,
  type TruncatedStepRecord,
  type WorkStep,
  isImageStep,
  obj,
  shortPath,
  stepImagePath,
  str,
  usageText,
};

const OWNER_ASK = new RegExp(`^\\s*(\\*\\*|\`)?${NEEDS_OWNER_LABEL}(?:\\s*[:：]\\s*(\\*\\*|\`)?|(\\*\\*|\`)\\s*[:：])\\s*`);

function ownerWordsOfReply(text: string, streaming: boolean): string {
  let fenced = false;
  return stripWorkerHandBackLines(streaming ? withoutPartialHandBackLine(text) : text)
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      return fenced
        ? line
        : line.replace(OWNER_ASK, (_, opened = "", closed, closedEarly) =>
            closed || closedEarly ? "" : opened,
          );
    })
    .join("\n")
    .replace(/^(?:[ \t]*\r?\n)+/, "")
    .replace(/\s+$/, "");
}

function isNoActionNeededToolRecord(p: Data): boolean {
  const rawName = str(p.title, p.toolName, p.name, p.tool, obj(p.tool).name);
  if (!rawName) return false;
  const { name } = calledTool(rawName, decode(p.input ?? p.arguments ?? p.rawInput ?? p.args));
  return name.trim().replace(/^mcp__cairn__/i, "") === TOOL_NAMES.noActionNeeded;
}

export function extractMessageWorkSteps(msg: CairnMessage): WorkStep[] {
  if (takeoverCardOf(msg.content, msg.id) || ownBrowserSetupCallOf(msg.content)?.setup) return [];
  const steps: WorkStep[] = [];
  const calls = new Map<string, WorkStep>();
  const stored = obj(msg.content);
  if (stored.kind === "toolcall") {
    const call = obj(stored.call);
    const payload = { ...call, status: call.isError === true ? "failed" : "completed" };
    const step = tool(steps, calls, payload, msg.id, msg.id);
    if (isNoActionNeededToolRecord(payload) && step.status !== "failed" && step.status !== "stopped") return [];
    return steps;
  }
  const parts = Array.isArray(msg.content) ? msg.content : stored.parts;
  if (!Array.isArray(parts)) return steps;
  const lastCall = parts.reduce(
    (idx, b, i) => (["toolCall", "tool_call", "tool_use"].includes(str(obj(b).type)) ? i : idx),
    -1,
  );
  const noActionSteps = new Set<WorkStep>();
  let hasReplyText = false;
  for (const [i, b] of parts.entries()) {
    const p = obj(b),
      key = msg.id + "-" + i;
    if (i > lastCall && p.type === "text" && str(p.text)) hasReplyText = true;
    if (i < lastCall && p.type === "text" && str(p.text))
      steps.push({ key, kind: "note", title: "", detail: str(p.text), icon: "search" });
    if (["toolCall", "tool_call", "tool_use", "toolResult", "tool_result"].includes(str(p.type))) {
      const step = tool(steps, calls, p, msg.id, key);
      if (isNoActionNeededToolRecord(p)) noActionSteps.add(step);
    }
  }
  if (!hasReplyText && [...noActionSteps].some((step) => step.status !== "failed" && step.status !== "stopped")) {
    return [];
  }
  return steps;
}
export function messageDuration(content: unknown) {
  const call = obj(obj(content).call);
  const parts = Array.isArray(content) ? content : [call];
  const times = parts
    .flatMap((part) => [obj(part).startedAt, obj(part).endedAt])
    .filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  return times.length > 1 ? Math.max(...times) - Math.min(...times) : undefined;
}
export function visibleReply(content: unknown) {
  if (!Array.isArray(content)) return content;
  const last = content.reduce(
    (n, b, i) => (["toolCall", "tool_call", "tool_use"].includes(str(obj(b).type)) ? i : n),
    -1,
  );
  return last < 0 ? content : content.slice(last + 1);
}
const thoughtText = (p: Data): string =>
  [obj(p.content).text, p.thinking, p.text, p.content, p.delta].find((v): v is string => typeof v === "string") ?? "";

export const worthShowing = (step: WorkStep): boolean =>
  step.kind !== "thinking" || step.underway === true || step.detail.trim() !== "" || (step.durationMs ?? 0) >= 1000;

function activeDuration(
  from: number,
  to: number,
  intervals: readonly [number, number][] | undefined,
): number {
  if (to <= from) return 0;
  if (!intervals || intervals.length === 0) return to - from;
  const clipped: [number, number][] = [];
  for (const [s, e] of intervals) {
    const cs = Math.max(from, s);
    const ce = Math.min(to, e);
    if (ce > cs) clipped.push([cs, ce]);
  }
  if (clipped.length === 0) return to - from;
  clipped.sort((a, b) => a[0] - b[0]);
  let waitMs = 0;
  let [curS, curE] = clipped[0]!;
  for (let i = 1; i < clipped.length; i++) {
    const [ns, ne] = clipped[i]!;
    if (ns <= curE) curE = Math.max(curE, ne);
    else {
      waitMs += curE - curS;
      curS = ns;
      curE = ne;
    }
  }
  waitMs += curE - curS;
  return Math.max(0, to - from - waitMs);
}

function thoughtTracker() {
  let current: { step: WorkStep; startedAt: number } | undefined;
  return {
    current: () => current?.step,
    add(p: Data, key: string, at: number): WorkStep | null {
      const text = thoughtText(p);
      if (current) {
        current.step.detail += text;
        current.step.durationMs = Math.max(0, at - current.startedAt);
        return null;
      }
      const step: WorkStep = { key, kind: "thinking", title: "Thinking", detail: text, icon: "sparkles", durationMs: 0, underway: true };
      current = { step, startedAt: at };
      return step;
    },
    settle(at: number) {
      if (!current) return;
      current.step.durationMs = Math.max(0, at - current.startedAt);
      current.step.underway = false;
      current = undefined;
    },
  };
}

const TURN_ENDS = ["turn_ended", "turn_aborted"];
const STOP_LIFECYCLE_EVENTS = ["abort_requested", "turn_aborted", "cancelled", "stopped"];

function isInternalSteerRestart(
  p: Record<string, unknown>,
  records: readonly OarStreamRecord[],
  index: number,
): boolean {
  if (p.steerRestart === true || str(p.reason) === "steer_restart") return true;
  if (str(p.reason) === "owner_abort") return false;
  const cur = records[index];
  if (!cur) return false;
  for (let i = index + 1; i < records.length; i++) {
    const next = records[i];
    if (next.sessionId !== cur.sessionId || next.runEpoch !== cur.runEpoch) break;
    const np = obj(next.payload);
    if (next.kind === "lifecycle" && str(np.event) === "input_delivery" && str(np.outcome) === "landed") {
      return true;
    }
    if (next.kind === "user") {
      return str(np.control) === "steer";
    }
  }
  return false;
}

function extractStreamTokenUsage(p: Data): StepTokenUsage | null {
  const u = obj(p.usage ?? p.tokenUsage ?? p);
  const input = Number(u.input ?? u.inputTokens ?? 0) || 0;
  const output = Number(u.output ?? u.outputTokens ?? 0) || 0;
  const cacheRead = Number(u.cacheRead ?? u.cacheReadTokens ?? 0) || 0;
  const cacheWrite = Number(u.cacheWrite ?? u.cacheWriteTokens ?? 0) || 0;
  const total = input + output + cacheRead + cacheWrite;
  return total > 0 ? { input, output, cacheRead, cacheWrite, total } : null;
}

function mergeStepTokenUsage(prev: StepTokenUsage | undefined, next: StepTokenUsage): StepTokenUsage {
  if (!prev) return { ...next };
  return {
    input: prev.input + next.input,
    output: prev.output + next.output,
    cacheRead: prev.cacheRead + next.cacheRead,
    cacheWrite: prev.cacheWrite + next.cacheWrite,
    total: prev.total + next.total,
  };
}
const endsThought = (rec: OarStreamRecord): boolean => {
  if (rec.kind === "lifecycle") return TURN_ENDS.includes(str(obj(rec.payload).event));
  if (rec.kind === "assistant") {
    const p = obj(rec.payload);
    return str(p.text, p.content, obj(p.content).text) !== "" || plainWords(p.content) !== "";
  }
  return rec.kind === "user" || rec.kind === "tool" || rec.kind === "error";
};

function appendCoalescedStep(steps: WorkStep[], step: WorkStep): WorkStep | null {
  const prev = steps.at(-1);
  if (step.kind === "thinking" && prev?.kind === "thinking") {
    if (step.detail) prev.detail = prev.detail ? `${prev.detail}\n\n${step.detail}` : step.detail;
    prev.durationMs = (prev.durationMs ?? 0) + (step.durationMs ?? 0);
    prev.underway = Boolean(prev.underway || step.underway);
    return prev;
  }
  steps.push(step);
  return null;
}

const isRunning = (item: TraceItem) => item.steps?.some((s) => s.status === "running") ?? false;

function workUnderway(items: TraceItem[]): TraceItem | undefined {
  const last = items.at(-1);
  if (last?.kind === "work") return last;
  const work = items[items.reduce((n, item, i) => (item.kind === "user" ? n : i), -1)];
  return work?.kind === "work" && isRunning(work) ? work : undefined;
}

function resumeReplayFilter(): (rec: OarStreamRecord) => boolean {
  let session = "";
  let epoch = 0;
  let replaying = false;
  return (rec) => {
    if (rec.sessionId !== session || rec.runEpoch !== epoch) {
      replaying = rec.sessionId === session;
      session = rec.sessionId;
      epoch = rec.runEpoch;
    }
    if (rec.kind === "user") replaying = false;
    return replaying && rec.kind === "tool";
  };
}

export const WORKSPACE_CHECKOUT_STEP_TITLE = "Working dir created";

export function hasCheckoutWorkStep(items: readonly TraceItem[]): boolean {
  return items.some(
    (item) =>
      item.kind === "work" &&
      Boolean(item.steps?.some((step) => step.title === WORKSPACE_CHECKOUT_STEP_TITLE)),
  );
}

function isMainCatchUpUserRecord(p: Data): boolean {
  const clientId = str(p.clientMessageId);
  return isMainCatchUpClientMessageId(clientId) || systemInputSourceOf(p) === "main-catch-up";
}

function classifyUserRecordSender(p: Data): "coordinator" | "owner" | "system" | undefined {
  if (isMainCatchUpUserRecord(p)) return "system";
  if (typeof p.origin === "string") {
    const raw = p.origin.trim();
    if (raw === "user" || raw === "owner") return "owner";
    if (raw === "coordinator" || raw === "synthetic") return "coordinator";
    if (raw === "automation" || raw === "notification" || raw === "system") return "system";
  } else if (p.origin && typeof p.origin === "object" && !Array.isArray(p.origin)) {
    const o = obj(p.origin);
    const kind = str(o.kind);
    if (kind === "automation" || kind === "notification") return "system";
    if (kind === "user") {
      const source = str(o.source);
      if (
        source === "coordinator" ||
        source === "synthetic" ||
        source === "message_task" ||
        source === "steer_task" ||
        source === "ship"
      ) {
        return "coordinator";
      }
      return "owner";
    }
  }
  const clientId = str(p.clientMessageId);
  if (
    clientId.startsWith("steer-followup-") ||
    clientId.startsWith("message_task-") ||
    clientId.startsWith("steer_task-") ||
    clientId.startsWith("ship-")
  ) {
    return "coordinator";
  }
  if (clientId.startsWith("schedule-")) return "system";
  return undefined;
}

function classifySystemInputKind(p: Data, text: string): SystemInputKind | undefined {
  if (isMainCatchUpUserRecord(p)) return "main-catch-up";
  if (classifyUserRecordSender(p) !== "system") return undefined;
  if (typeof p.origin === "string" && p.origin.trim() === "notification") return "notification";
  if (p.origin && typeof p.origin === "object" && !Array.isArray(p.origin)) {
    const o = obj(p.origin);
    if (str(o.kind) === "notification") return "notification";
    if (str(o.source) === "schedule") return "schedule";
  }
  if (str(p.clientMessageId).startsWith("schedule-")) return "schedule";
  if (/^Scheduled follow-up you set earlier:/i.test(text.trim())) return "schedule";
  return "system";
}

export function groupOarRecords(
  records: OarStreamRecord[],
  active = false,
  previous?: TraceItem[],
  asking = false,
): TraceItem[] {
  const out: TraceItem[] = [];
  const calls = new Map<string, WorkStep>();
  const repeatsShownInput = inputRepeatFilter();
  const thoughts = thoughtTracker();
  const settledAssistantItems = new WeakSet<TraceItem>();
  let epoch = "",
    turn = 0,
    settled = false,
    startedAt: number | undefined,
    lastShownUserText = "",
    awaitingSwitchReplay = false;
  let pendingCheckoutStep: WorkStep | null = null;
  let lastWorkIndex = -1;
  const seenCheckoutBranches = new Set<string>();
  const elapsed = (at: number) => (startedAt === undefined ? undefined : Math.max(0, at - startedAt));
  for (const [recIndex, rec] of records.entries()) {
    if (rec.kind === "user" && repeatsShownInput(rec.payload)) continue;
    if (rec.kind === "user") {
      const rp = obj(rec.payload);
      const rawText = str(rp.text, rp.message, rp.input, displayRaw(rp));
      const shownText = ownerWordsOfWorkerPrompt(rawText).trim();
      if (
        isSystemContinuationPromptRecord(rp, rawText) ||
        (awaitingSwitchReplay && shownText !== "" && shownText === lastShownUserText)
      ) {
        awaitingSwitchReplay = false;
        const rb = `${rec.sessionId}\0${rec.runEpoch}`;
        calls.clear();
        turn++;
        startedAt = rec.at;
        epoch = rb;
        settled = false;
        continue;
      }
    }
    if (rec.kind === "tool" && rec.payload?.type === GIT_RECEIPT_STREAM_TYPE) continue;
    if (rec.kind === "tool" && rec.payload?.type === WORKSPACE_CHECKOUT_STREAM_TYPE) {
      const checkout = workspaceCheckoutOfStreamPayload(rec.payload);
      const checkoutKey = `${rec.sessionId}-${rec.runEpoch}-${rec.globalSeq}`;
      if (checkout?.status === "failed") {
        out.push({
          key: checkoutKey,
          at: rec.at,
          kind: "error",
          text: checkout.reason || str(rec.payload.text) || "Workspace checkout failed",
        });
      } else if (checkout?.status === "ok" && checkout.branch.trim()) {
        const normalizedBranch = checkout.branch.trim();
        if (seenCheckoutBranches.has(normalizedBranch)) continue;
        seenCheckoutBranches.add(normalizedBranch);
        const checkoutStep: WorkStep = {
          key: checkoutKey,
          kind: "tool",
          icon: "git-branch",
          title: WORKSPACE_CHECKOUT_STEP_TITLE,
          command: normalizedBranch,
          ...(checkout.cwd ? { cwd: shortPath(checkout.cwd) } : {}),
          detail: [
            checkout.baseBranch ? `base: ${checkout.baseBranch}` : "",
            checkout.cwd ? shortPath(checkout.cwd) : "",
          ]
            .filter(Boolean)
            .join("\n"),
          status: "done",
        };
        const prevItem = out.at(-1);
        if (
          prevItem?.kind === "work" &&
          prevItem.key.startsWith(`${rec.sessionId}-${rec.runEpoch}-`)
        ) {
          prevItem.steps!.push(checkoutStep);
          prevItem.durationMs = elapsed(rec.at);
        } else {
          pendingCheckoutStep = checkoutStep;
        }
      }
      continue;
    }
    const p = obj(rec.payload),
      at = rec.at,
      key = rec.sessionId + "-" + rec.runEpoch + "-" + rec.globalSeq;
    if (endsThought(rec)) thoughts.settle(at);
    const boundary = `${rec.sessionId}\0${rec.runEpoch}`;
    const underway = workUnderway(out);
    const steering = rec.kind === "user" && !settled && underway !== undefined && isRunning(underway);
    if (epoch !== boundary || (rec.kind === "user" && !steering)) {
      calls.clear();
      turn++;
      startedAt = rec.kind === "user" || epoch || rec.globalSeq <= 1 ? at : undefined;
      epoch = boundary;
      settled = false;
    }
    const prev = out.at(-1);
    if (rec.kind === "lifecycle") {
      const noticeItem = traceItemOfLifecycleNotice(rec, p, key, out);
      if (noticeItem) {
        out.push(noticeItem);
        awaitingSwitchReplay = true;
        continue;
      }
    }
    if (rec.kind === "lifecycle" && TURN_ENDS.includes(str(p.event))) {
      settled = true;
      const work = lastWorkIndex >= 0 ? out[lastWorkIndex] : undefined;
      if (work && work.at === startedAt) work.durationMs = elapsed(at);
      if (prev?.kind === "assistant" && !isInternalSteerRestart(p, records, recIndex)) {
        settledAssistantItems.add(prev);
      }
    }
    if (rec.kind === "lifecycle" && ["turn_started", "turn_active"].includes(str(p.event))) {
      if (p.event === "turn_started" || settled || startedAt === undefined) startedAt = at;
      settled = false;
      calls.clear();
      turn++;
    }
    if (
      rec.kind === "lifecycle" &&
      STOP_LIFECYCLE_EVENTS.includes(str(p.event)) &&
      !isInternalSteerRestart(p, records, recIndex)
    ) {
      if (underway) underway.state = "stopped";
      if (prev?.kind === "assistant") prev.state = "stopped";
    }
    if (rec.kind === "usage") {
      const usage = extractStreamTokenUsage(p);
      if (usage) {
        const target = lastWorkIndex >= 0 ? out[lastWorkIndex] : undefined;
        if (target) target.tokenUsage = mergeStepTokenUsage(target.tokenUsage, usage);
      }
      continue;
    }
    if (rec.kind === "tool" || rec.kind === "thinking") {
      const agentPath = Array.isArray(p.agentPath) ? p.agentPath.join("\x1f") : "";
      const scope = `${epoch}\0${turn}\0${String(p.runtimeSessionId ?? "")}\0${agentPath}`;
      const steps: WorkStep[] = [];
      if (rec.kind === "tool") tool(steps, calls, p, scope, key, at, { sessionId: rec.sessionId, globalSeq: rec.globalSeq });
      else {
        const thought = thoughts.add(p, key, at);
        if (thought) steps.push(thought);
      }
      if (prev?.kind === "work" && prev.key.startsWith(rec.sessionId + "-" + rec.runEpoch + "-")) {
        for (const step of steps) appendCoalescedStep(prev.steps!, step);
        prev.durationMs = elapsed(at);
      } else if (steps.length) {
        const mergedSteps = pendingCheckoutStep ? [pendingCheckoutStep, ...steps] : steps;
        pendingCheckoutStep = null;
        lastWorkIndex = out.length;
        out.push({ key, at: startedAt, kind: "work", text: "", steps: mergedSteps, durationMs: elapsed(at) });
      } else if (underway) underway.durationMs = elapsed(at);
      continue;
    }
    if (
      prev?.kind === "work" &&
      (rec.kind === "assistant" || rec.kind === "error" || p.event === "turn_ended")
    ) {
      prev.durationMs = elapsed(at);
      if (rec.kind === "error" && !prev.state) {
        const errMsg = str(p.text, p.message, p.reason, displayRaw(p));
        if (!isQuotaErrorPayload(p, errMsg)) prev.state = "failed";
      }
      if (
        ["cancelled", "canceled", "interrupted", "stopped", "aborted"].includes(str(p.status, p.outcome)) &&
        !isInternalSteerRestart(p, records, recIndex)
      )
        prev.state = "stopped";
    }
    if (rec.kind === "assistant") {
      const text = typeof p.text === "string" ? p.text : str(p.content);
      if (!text) continue;
      if (prev?.kind === "assistant") prev.text += text;
      else out.push({ key, at, kind: "assistant", text });
    } else if (rec.kind === "approval" && p.answered === true) {
      if (p.safetyBlocked === true) {
        const blockedStep: WorkStep = {
          key,
          kind: "tool",
          icon: "terminal",
          title: str(p.title) || "Permission blocked",
          detail: str(p.safetyReason),
          status: "error",
        };
        if (prev?.kind === "work" && prev.key.startsWith(rec.sessionId + "-" + rec.runEpoch + "-")) {
          appendCoalescedStep(prev.steps!, blockedStep);
          prev.durationMs = elapsed(at);
        } else {
          const mergedSteps = pendingCheckoutStep ? [pendingCheckoutStep, blockedStep] : [blockedStep];
          pendingCheckoutStep = null;
          lastWorkIndex = out.length;
          out.push({ key, at: startedAt ?? at, kind: "work", text: "", steps: mergedSteps, durationMs: elapsed(at) });
        }
      }
      continue;
    } else if (rec.kind === "approval" && p.stage === "answered") {
      const asked = out.find((item) => item.approval?.requestId === str(p.requestId));
      if (asked?.approval) asked.approval = { ...asked.approval, answered: str(p.answerLabel, obj(p.answer).kind) };
    } else if (
      rec.kind === "user" ||
      rec.kind === "error" ||
      rec.kind === "question" ||
      rec.kind === "approval"
    ) {
      const text = str(p.text, p.message, p.question, p.input, p.reason, displayRaw(p));
      const systemKind = rec.kind === "user" ? classifySystemInputKind(p, text) : undefined;
      const isSystemInput = systemKind !== undefined;
      const parsedQa =
        rec.kind === "user" && !isSystemInput
          ? questionAnswerRecordPayloadSchema.safeParse(p.questionAnswer)
          : null;
      const questionAnswer =
        rec.kind === "user" && !isSystemInput
          ? (parsedQa?.success ? parsedQa.data : null) ??
            parseLegacyQuestionAnswerPrompt(text, str(p.clientMessageId))
          : null;
      const cleanUserText = questionAnswer
        ? questionAnswer.items
            .map((item) => [item.question, item.answerText].filter(Boolean).join("\n"))
            .filter(Boolean)
            .join("\n\n")
        : ownerWordsOfWorkerPrompt(text);
      if (rec.kind === "user") {
        const normalized = cleanUserText.trim();
        awaitingSwitchReplay = false;
        if (normalized) lastShownUserText = normalized;
      }
      const sender =
        rec.kind === "user"
          ? isSystemInput
            ? "system"
            : questionAnswer
              ? "owner"
              : classifyUserRecordSender(p)
          : undefined;
      const briefing =
        rec.kind === "user" && !isSystemInput && !questionAnswer
          ? extractCoordinatorBriefing(text)
          : undefined;
      out.push({
        key,
        at,
        kind: rec.kind,
        title: str(p.title),
        ...(sender ? { sender } : {}),
        ...(sender === "coordinator" && !carriesOwnerWords(text) ? { coordinatorOnly: true } : {}),
        ...(systemKind ? { systemKind } : {}),
        ...(briefing ? { briefing } : {}),
        ...(questionAnswer ? { questionAnswer } : {}),
        ...(rec.kind === "approval" ? { approval: approvalOf(rec.sessionId, p) } : {}),
        ...(rec.kind === "error"
          ? {
              errorInfo: {
                ...(str(p.failure) ? { failure: str(p.failure) } : {}),
                ...(str(p.code) ? { code: str(p.code) } : {}),
                ...(str(p.resetsAt) ? { resetsAt: str(p.resetsAt) } : {}),
                ...(str(p.provider, p.providerId) ? { provider: str(p.provider, p.providerId) } : {}),
                ...(str(p.model) ? { model: str(p.model) } : {}),
                rawMessage: text,
              },
            }
          : {}),
        text: rec.kind === "user" ? cleanUserText : text,
      });
    }
  }
  const underway = workUnderway(out);
  const rows: TraceItem[] = [];
  for (let outIndex = 0; outIndex < out.length; outIndex += 1) {
    const item = out[outIndex]!;
    if (item.kind === "assistant") {
      const liveAssistant = active && !settled && item === out.at(-1);
      item.text = ownerWordsOfReply(stripStandaloneAntigravityQuotaNotice(item.text), liveAssistant);
      if (liveAssistant) item.streaming = true;
      if (!item.text.trim()) continue;
    }
    if (item.kind !== "work") {
      rows.push(item);
      continue;
    }
    const live = active && !settled && item === underway && !item.state;
    if (!live) for (const step of item.steps ?? []) step.underway = false;
    const steps = (item.steps ?? []).filter(worthShowing);
    item.steps = steps;
    const previous = rows.at(-1);
    const closing = out[outIndex + 1]?.kind !== "assistant";
    const leftover = closing && previous?.kind === "assistant" && steps.every((s) => s.kind === "thinking");
    if (leftover && !live) continue;
    let report: TraceItem | undefined;
    if (previous?.kind === "assistant" && !settledAssistantItems.has(previous) && !leftover && steps.length > 0) {
      rows.pop();
      if (steps.find((step) => step.kind === "tool")?.tool === "askUser") {
        report = previous;
      } else {
        steps.unshift({
          key: previous.key,
          kind: "note",
          title: "",
          detail: previous.text,
          icon: "search",
        });
      }
    }
    const prior = rows.at(-1);
    if (
      prior?.kind === "work" &&
      prior.steps &&
      !prior.state &&
      prior.key.slice(0, prior.key.lastIndexOf("-")) ===
        item.key.slice(0, item.key.lastIndexOf("-"))
    ) {
      for (const s of steps) appendCoalescedStep(prior.steps, s);
      prior.durationMs =
        prior.at === undefined || item.at === undefined || item.durationMs === undefined
          ? undefined
          : item.at + item.durationMs - prior.at;
      prior.state = live ? "active" : item.state;
    } else if (live || steps.length > 0) {
      if (live) item.state = "active";
      rows.push(item);
    }
    // What is written right before a question is what the question is about, so it stays in the conversation.
    if (report) rows.push(report);
  }
  const thisTurn = rows.slice(rows.findLastIndex((row) => row.kind === "user") + 1);
  const wantsApproval = !settled && thisTurn.some((row) => row.approval && !row.approval.answered);
  const asked = thisTurn.findLast((row) => row.kind === "work");
  if ((asking || wantsApproval) && asked && !asked.state) asked.state = "waiting";
  return previous ? reconcileTraceItems(previous, rows) : rows;
}
export interface PlacedWork {
  key: string;
  steps: WorkStep[];
  durationMs: number;
  state?: TraceItem["state"];
  tokenUsage?: StepTokenUsage;
}

const momentOf = (value: unknown): number =>
  typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;

function plainWords(content: unknown): string {
  if (typeof content === "string") return Object.keys(obj(decode(content))).length > 0 ? "" : content.trim();
  if (!Array.isArray(content) || content.some((part) => obj(part).type !== "text")) return "";
  return content.map((part) => str(obj(part).text)).join("\n").trim();
}

export const isStoredCall = (msg: CairnMessage): boolean => obj(msg.content).kind === "toolcall";

export function placeCoordinatorWork(
  messages: CairnMessage[],
  records: OarStreamRecord[],
  running: boolean,
  asking = false,
): { before: Map<string, PlacedWork>; trailing?: PlacedWork; folded: Set<string> } {
  const spans = new Map<WorkStep, { turn: number; startedAt: number; endedAt: number }>();
  const turnStarts: number[] = [];
  const usageByTurn = new Map<number, StepTokenUsage>();
  const stoppedTurns = new Set<number>();
  const noActionStepsByTurn = new Map<number, Set<WorkStep>>();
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
  for (let recIndex = 0; recIndex < records.length; recIndex++) {
    const rec = records[recIndex];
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
    if (rec.kind === "lifecycle" && STOP_LIFECYCLE_EVENTS.includes(str(p.event))) {
      if (isInternalSteerRestart(p, records, recIndex)) {
        settleOpen("done");
      } else {
        stoppedTurns.add(turn);
        settleOpen("stopped");
      }
    } else if (rec.kind === "lifecycle" && TURN_ENDS.includes(str(p.event))) {
      const wasStopped =
        /^(cancelled|canceled|interrupted|stopped|aborted)$/.test(str(p.status, p.outcome)) &&
        !isInternalSteerRestart(p, records, recIndex);
      if (wasStopped) stoppedTurns.add(turn);
      settleOpen(wasStopped ? "stopped" : "done");
    }
    if (rec.kind === "usage" && !housekeeping) {
      const usage = extractStreamTokenUsage(p);
      if (usage) usageByTurn.set(turn, mergeStepTokenUsage(usageByTurn.get(turn), usage));
      continue;
    }
    if (rec.kind === "thinking" && !housekeeping) {
      const step = thoughts.add(p, `${session}-${rec.globalSeq}`, rec.at) ?? thoughts.current();
      if (step) spans.set(step, { turn, startedAt: spans.get(step)?.startedAt ?? rec.at, endedAt: rec.at });
      continue;
    }
    if (
      rec.kind !== "tool" ||
      housekeeping ||
      p.type === GIT_RECEIPT_STREAM_TYPE ||
      p.type === WORKSPACE_CHECKOUT_STREAM_TYPE
    )
      continue;
    const added: WorkStep[] = [];
    const step = tool(added, calls, p, JSON.stringify([session, p.agentPath ?? []]), `${session}-${rec.globalSeq}`, rec.at, { sessionId: rec.sessionId, globalSeq: rec.globalSeq });
    if (added.length > 0) open.push(step);
    if (isNoActionNeededToolRecord(p)) {
      let turnSteps = noActionStepsByTurn.get(turn);
      if (!turnSteps) {
        turnSteps = new Set();
        noActionStepsByTurn.set(turn, turnSteps);
      }
      turnSteps.add(step);
    }
    spans.set(step, { turn, startedAt: spans.get(step)?.startedAt ?? rec.at, endedAt: rec.at });
  }
  if (!running) {
    settleOpen("stopped");
    const last = thoughts.current();
    if (last) last.underway = false;
  }

  const toolStartsByTurn = new Map<number, number[]>();
  for (const [step, span] of spans) {
    if (step.kind !== "tool") continue;
    let list = toolStartsByTurn.get(span.turn);
    if (!list) {
      list = [];
      toolStartsByTurn.set(span.turn, list);
    }
    list.push(span.startedAt);
  }
  for (const list of toolStartsByTurn.values()) list.sort((a, b) => a - b);
  const asked: number[] = [];
  for (const m of messages) {
    if (m.role !== "user") continue;
    const t = momentOf(m.createdAt);
    if (Number.isFinite(t)) asked.push(t);
  }
  asked.sort((a, b) => a - b);
  const firstAfter = (sorted: number[], target: number): number => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const firstAtOrAfter = (sorted: number[], target: number): number => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const workFollows = (at: number, spokenIn: number) => {
    const starts = toolStartsByTurn.get(spokenIn);
    if (!starts || starts.length === 0) return false;
    const askIdx = firstAfter(asked, at);
    const nextAsk = askIdx < asked.length ? asked[askIdx] : Number.POSITIVE_INFINITY;
    const sIdx = firstAtOrAfter(starts, at);
    return sIdx < starts.length && starts[sIdx] < nextAsk;
  };
  const spokenByTurn = new Map<number, Map<string, number>>();
  for (const run of spoken) {
    let byText = spokenByTurn.get(run.turn);
    if (!byText) {
      byText = new Map();
      spokenByTurn.set(run.turn, byText);
    }
    const key = withoutRepliesTail(run.text).trim();
    if (!byText.has(key)) byText.set(key, run.startedAt);
  }
  const folded = new Set<string>();
  const proseFolded = new Set<string>();
  const msgMeta = messages.map((m) => {
    const at = momentOf(m.createdAt);
    const skip = isStoredCall(m) || Boolean(reportedTaskOf(m.content, m.id)) || !Number.isFinite(at);
    const words = !skip && m.role === "assistant" ? plainWords(m.content) : "";
    const spokenIn = Number.isFinite(at) ? firstAfter(turnStarts, at) : 0;
    const saidAt = words ? (spokenByTurn.get(spokenIn)?.get(words) ?? at) : at;
    const isProseFold = Boolean(words && workFollows(saidAt, spokenIn));
    if (isProseFold) proseFolded.add(m.id);
    const isQuestion = !skip && m.role === "assistant" && questionCardOf(m.content) !== null;
    return { m, at, skip, words, spokenIn, saidAt, isProseFold, isQuestion };
  });
  const workTurns = new Set<number>();
  for (const [step, span] of spans) {
    if (step.kind !== "card" && step.kind !== "note") {
      workTurns.add(span.turn);
    }
  }
  const isMidTurnCard = (idx: number): boolean => {
    const cur = msgMeta[idx];
    if (!cur || !cur.isQuestion) return false;
    if (!workTurns.has(cur.spokenIn)) return false;
    const card = questionCardOf(cur.m.content);
    if (!card || card.status === "cancelled") return false;
    const turnEnd = turnStarts[cur.spokenIn] ?? Number.POSITIVE_INFINITY;
    for (let j = idx + 1; j < msgMeta.length; j++) {
      const nxt = msgMeta[j]!;
      if (nxt.skip) continue;
      if (nxt.m.role === "user" || nxt.at >= turnEnd) return false;
      if (
        nxt.m.role === "assistant" &&
        !nxt.isProseFold &&
        !questionCardOf(nxt.m.content) &&
        !secretCardOf(nxt.m.content) &&
        !codeCardOf(nxt.m.content)
      ) {
        return true;
      }
    }
    return false;
  };
  const rows: { id: string; at: number }[] = [];
  for (let i = 0; i < msgMeta.length; i++) {
    const entry = msgMeta[i]!;
    if (entry.skip) continue;
    if (entry.isProseFold) {
      folded.add(entry.m.id);
      spans.set(
        { key: entry.m.id, kind: "note", title: "", detail: entry.words, icon: "search" },
        { turn: entry.spokenIn, startedAt: entry.saidAt, endedAt: entry.saidAt },
      );
    } else if (isMidTurnCard(i)) {
      folded.add(entry.m.id);
      spans.set(
        { key: entry.m.id, kind: "card", title: "", detail: "", icon: "message", cardMessageId: entry.m.id },
        { turn: entry.spokenIn, startedAt: entry.at, endedAt: entry.at },
      );
    } else {
      rows.push({ id: entry.m.id, at: entry.at });
    }
  }
  const rowTimes = rows.map((row) => row.at);
  const answers: { id: string; at: number }[] = [];
  const answerById = new Map<string, number>();
  for (const m of messages) {
    if (m.role !== "assistant" || folded.has(m.id) || isStoredCall(m)) continue;
    const at = momentOf(m.createdAt);
    if (!Number.isFinite(at)) continue;
    answers.push({ id: m.id, at });
    answerById.set(m.id, at);
  }
  const answerTimes = answers.map((answer) => answer.at);
  const lastAnswerOfTurn = (n: number) => {
    const start = turnStarts[n - 1] ?? Number.POSITIVE_INFINITY;
    const end = turnStarts[n] ?? Number.POSITIVE_INFINITY;
    const idx = firstAtOrAfter(answerTimes, end) - 1;
    if (idx < 0 || answerTimes[idx] < start) return undefined;
    return answers[idx];
  };
  const workBegan = (span: { turn: number; startedAt: number }) => {
    const turnFloor = turnStarts[span.turn - 1] ?? span.startedAt;
    const idx = firstAfter(answerTimes, span.startedAt) - 1;
    const prevAnswer = idx >= 0 ? answerTimes[idx] : Number.NEGATIVE_INFINITY;
    return Math.max(turnFloor, prevAnswer);
  };
  const before = new Map<string, PlacedWork>();
  let trailing: PlacedWork | undefined;
  let last: { group: PlacedWork; turn: number; endedAt: number } | undefined;
  const cards = new Set<ToolId | undefined>(
    messages.flatMap((m): ToolId[] => (questionCardOf(m.content) ? ["askUser"] : secretCardOf(m.content) ? ["requestSecret"] : codeCardOf(m.content) ? ["requestCode"] : connectorCardOf(m.content) ? ["requestConnector"] : [])),
  );
  const waitIntervalsByTurn = new Map<number, [number, number][]>();
  for (const [step, span] of spans) {
    if (cards.has(step.tool) && span.endedAt > span.startedAt) {
      let list = waitIntervalsByTurn.get(span.turn);
      if (!list) {
        list = [];
        waitIntervalsByTurn.set(span.turn, list);
      }
      list.push([span.startedAt, span.endedAt]);
    }
  }
  const silentTurns = new Set<number>();
  for (const [turnNum, turnSteps] of noActionStepsByTurn) {
    const closedSilently = [...turnSteps].some((step) => step.status !== "failed" && step.status !== "stopped");
    if (closedSilently && lastAnswerOfTurn(turnNum) === undefined) {
      silentTurns.add(turnNum);
    }
  }
  const firstShown = rows[0]?.at ?? Number.NEGATIVE_INFINITY;
  const inOrder = [...spans].sort(([, a], [, b]) => a.startedAt - b.startedAt);
  const firstKeyBySlot = new Map<string, string>();
  for (const [step, span] of inOrder) {
    if (silentTurns.has(span.turn)) continue;
    if (span.endedAt < firstShown) continue;
    if (step.kind === "thinking" && !step.underway && (lastAnswerOfTurn(span.turn)?.at ?? Number.POSITIVE_INFINITY) <= span.startedAt) continue;
    if (cards.has(step.tool)) continue;
    const nextIdx = step.status === "running" || step.underway ? rows.length : firstAfter(rowTimes, span.endedAt);
    const next = nextIdx < rows.length ? rows[nextIdx] : undefined;
    const slotId = next ? next.id : "__trailing__";
    if (!firstKeyBySlot.has(slotId)) firstKeyBySlot.set(slotId, step.key);
    if (!worthShowing(step)) continue;
    const group = next ? before.get(next.id) : trailing;
    if (group) {
      const mergedInto = appendCoalescedStep(group.steps, step);
      if (mergedInto) {
        const mergedSpan = spans.get(mergedInto);
        if (mergedSpan) mergedSpan.endedAt = Math.max(mergedSpan.endedAt, span.endedAt);
      }
      const from = last?.group === group && last.turn === span.turn ? last.endedAt : workBegan(span);
      group.durationMs += activeDuration(from, span.endedAt, waitIntervalsByTurn.get(span.turn));
      last = { group, turn: span.turn, endedAt: Math.max(from, span.endedAt) };
      if (step.status === "stopped") group.state = "stopped";
      continue;
    }
    const created: PlacedWork = {
      key: firstKeyBySlot.get(slotId) ?? step.key,
      steps: [step],
      durationMs: activeDuration(workBegan(span), span.endedAt, waitIntervalsByTurn.get(span.turn)),
    };
    last = { group: created, turn: span.turn, endedAt: span.endedAt };
    if (step.status === "stopped") created.state = "stopped";
    if (next) before.set(next.id, created);
    else trailing = created;
  }
  const usageAppliedTurns = new Set<number>();
  const applyTurnMetadata = (group: PlacedWork) => {
    const finalSpan = group.steps.length > 0 ? spans.get(group.steps.at(-1)!) : undefined;
    if (!finalSpan) return;
    if (stoppedTurns.has(finalSpan.turn)) group.state = "stopped";
    if (!usageAppliedTurns.has(finalSpan.turn)) {
      const usage = usageByTurn.get(finalSpan.turn);
      if (usage) {
        group.tokenUsage = usage;
        usageAppliedTurns.add(finalSpan.turn);
      }
    }
  };
  for (const [id, group] of before) {
    const answerAt = answerById.get(id);
    const finalSpan = group.steps.length > 0 ? spans.get(group.steps.at(-1)!) : undefined;
    if (answerAt !== undefined && finalSpan && answerAt < (turnStarts[finalSpan.turn] ?? Number.POSITIVE_INFINITY))
      group.durationMs += activeDuration(finalSpan.endedAt, answerAt, waitIntervalsByTurn.get(finalSpan.turn));
    applyTurnMetadata(group);
  }
  if (trailing) {
    applyTurnMetadata(trailing);
    if (running && trailing.state !== "stopped") trailing.state = "active";
  }
  const latest = trailing ?? [...before.values()].at(-1);
  if (asking && latest && !latest.state) latest.state = "waiting";
  return trailing ? { before, trailing, folded } : { before, folded };
}

export type ChildSession = {
  id: string;
  kind: string;
  runtime: string;
  parentSessionId?: string | null;
  parentChiefThreadId?: string | null;
  status: string;
};
export function childrenOf(parent: string, sessions: ChildSession[]) {
  return sessions.filter((s) => s.kind === "helper" && s.parentSessionId === parent);
}

export type WorkTraceSource =
  | { kind: "placed"; work: PlacedWork }
  | { kind: "oar"; item: TraceItem }
  | { kind: "message"; msg: CairnMessage; state?: TraceItem["state"] };

export interface WorkTraceProjection {
  steps: WorkStep[];
  durationMs?: number;
  state?: TraceItem["state"];
  tokenUsage?: StepTokenUsage;
}

export function projectWorkTrace(source: WorkTraceSource): WorkTraceProjection {
  if (source.kind === "placed") {
    return {
      steps: source.work.steps,
      durationMs: source.work.durationMs,
      state: source.work.state,
      tokenUsage: source.work.tokenUsage,
    };
  }
  if (source.kind === "oar") {
    return {
      steps: source.item.steps ?? [],
      durationMs: source.item.durationMs,
      state: source.item.state,
      tokenUsage: source.item.tokenUsage,
    };
  }
  return {
    steps: extractMessageWorkSteps(source.msg),
    durationMs: messageDuration(source.msg.content),
    state: source.state,
  };
}

export type ConversationTimelineInput =
  | { mode: "worker"; records: OarStreamRecord[]; active: boolean; asking?: boolean; previous?: TraceItem[] }
  | { mode: "coordinator"; messages: CairnMessage[]; records: OarStreamRecord[]; running: boolean; asking?: boolean };

export type ConversationTimelineProjection =
  | { mode: "worker"; items: TraceItem[] }
  | { mode: "coordinator"; before: Map<string, PlacedWork>; trailing?: PlacedWork; folded: Set<string> };

export function projectConversationTimeline(input: Extract<ConversationTimelineInput, { mode: "worker" }>): Extract<ConversationTimelineProjection, { mode: "worker" }>;
export function projectConversationTimeline(input: Extract<ConversationTimelineInput, { mode: "coordinator" }>): Extract<ConversationTimelineProjection, { mode: "coordinator" }>;
export function projectConversationTimeline(input: ConversationTimelineInput): ConversationTimelineProjection;
export function projectConversationTimeline(input: ConversationTimelineInput): ConversationTimelineProjection {
  if (input.mode === "worker") {
    return { mode: "worker", items: groupOarRecords(input.records, input.active, input.previous, input.asking) };
  }
  return {
    mode: "coordinator",
    ...placeCoordinatorWork(input.messages, input.records, input.running, input.asking),
  };
}

export type CoordinatorTimelineRow<M> =
  | { kind: "work"; key: string; work: PlacedWork; beforeMessageId?: string; beforeMsgIdx?: number }
  | { kind: "message"; key: string; msg: M; msgIdx: number };

export function interleaveCoordinatorWork<M>(
  messages: readonly M[],
  before: ReadonlyMap<string, PlacedWork>,
  trailing?: PlacedWork,
  opts?: { idOf?: (item: M) => string; keyOf?: (item: M) => string },
): CoordinatorTimelineRow<M>[] {
  const idOf = opts?.idOf ?? ((item: M) => (item as { id: string }).id);
  const keyOf = opts?.keyOf ?? ((item: M) => `msg:${idOf(item)}`);
  const rows: CoordinatorTimelineRow<M>[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    const msgId = idOf(msg);
    const placed = before.get(msgId);
    if (placed) {
      rows.push({
        kind: "work",
        key: `work:${placed.key}`,
        work: placed,
        beforeMessageId: msgId,
        beforeMsgIdx: i,
      });
    }
    rows.push({
      kind: "message",
      key: keyOf(msg),
      msg,
      msgIdx: i,
    });
  }
  if (trailing) {
    rows.push({
      kind: "work",
      key: `work:${trailing.key}`,
      work: trailing,
    });
  }
  return rows;
}

/**
 * One notice per quota stop. A failed try after "continue" replaces the notice before it, an account switch explains
 * itself, and the live notice at the end of a task stands for the last one.
 */
export function oneQuotaNotice<T>(
  items: readonly T[],
  roleOf: (item: T) => "quota" | "switch" | "progress" | "other",
  liveNotice = false,
): T[] {
  let covered = liveNotice;
  const out: T[] = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    const role = roleOf(item);
    if (role === "quota" && covered) continue;
    if (role === "quota" || role === "switch") covered = true;
    else if (role === "progress") covered = false;
    out.push(item);
  }
  return out.reverse();
}

export function quotaRoleOf(item: TraceItem): "quota" | "switch" | "progress" | "other" {
  if (item.kind === "error") return isQuotaFailure(item.text, item.errorInfo) ? "quota" : "other";
  if (item.kind === "account_switch") return "switch";
  return item.kind === "assistant" || item.kind === "work" ? "progress" : "other";
}
