import { cairnTool } from "./tool-words";
import { inputRepeatFilter } from "../../../../packages/shared/src/records/input-record";
import { GIT_RECEIPT_STREAM_TYPE } from "../../../../packages/shared/src/records/stream";
import { ownerWordsOfWorkerPrompt } from "../../../../packages/shared/src/records/task-request";
import { NEEDS_OWNER_LABEL } from "../../../../packages/shared/src/protocol/prompt-protocol-markers";
import { withoutRepliesTail } from "../../../../packages/shared/src/protocol/replies-tail";
import {
  stripWorkerHandBackLines,
  withoutPartialHandBackLine,
} from "../../../../packages/shared/src/protocol/worker-hand-back";
import { unwrapCairnToolCall } from "../../../../packages/shared/src/tool-call";
import type { CairnMessage, OarStreamRecord } from "../api/types";
import { type QuestionCard, questionCardOf } from "./pending-question";
import { secretCardOf } from "./secret-card";
import { threadReportOf } from "./thread-reports";
import { isSpokenId } from "./spoken-message";

type Data = Record<string, unknown>;
export interface WorkStep {
  key: string;
  kind: "thinking" | "tool" | "note" | "question";
  title: string;
  command?: string;
  description?: string;
  input?: string;
  detail: string;
  status?: string;
  exitCode?: number;
  cwd?: string;
  durationMs?: number;
  underway?: boolean;
  internal?: boolean;
  count?: number;
  question?: QuestionCard;
  icon: "terminal" | "file" | "search" | "git-branch" | "plug" | "message" | "globe" | "lightbulb";
}
export interface StepTokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

const compact = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n));

export function usageText(usage: StepTokenUsage): string {
  const cached = usage.cacheRead + usage.cacheWrite;
  return [
    `${compact(usage.total)} tokens`,
    `输入 ${compact(usage.input)}`,
    `输出 ${compact(usage.output)}`,
    ...(cached > 0 ? [`缓存 ${compact(cached)}`] : []),
  ].join(" · ");
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

export function stepImagePath(step: WorkStep): string | null {
  if (step.kind !== "tool" || step.title !== "Read") return null;
  const raw = (step.input ?? "").split("\n")[0]?.trim() || (step.command ?? "").trim();
  return IMAGE_EXT_RE.test(raw) ? raw : null;
}

export function isImageStep(step: WorkStep): boolean {
  return stepImagePath(step) !== null;
}

export interface TraceItem {
  key: string;
  kind: "assistant" | "user" | "work" | "question" | "approval" | "error";
  text: string;
  title?: string;
  durationMs?: number;
  tokenUsage?: StepTokenUsage;
  steps?: WorkStep[];
  at?: number;
  spoken?: boolean;
  state?: "active" | "stopped" | "failed";
}
export function obj(x: unknown): Data {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Data) : {};
}
export function str(...values: unknown[]): string {
  return values.find((v): v is string => typeof v === "string" && !!v.trim()) ?? "";
}
const isDiff = (x: unknown) => obj(obj(x).value ?? x).type === "diff";
function display(x: unknown): string {
  if (x == null) return "";
  if (typeof x === "string") return x;
  if (Array.isArray(x) && x.some(isDiff)) return display(x.filter((v) => !isDiff(v)));
  if (Array.isArray(x) && !x.length) return "";
  if (Array.isArray(x) && x.every((v) => typeof obj(v).text === "string"))
    return x.map((v) => obj(v).text).join("\n");
  return JSON.stringify(x, null, 2) ?? "";
}
function decode(x: unknown): unknown {
  if (typeof x !== "string" || !x.trim().startsWith("{")) return x;
  try {
    return JSON.parse(x);
  } catch {
    return fieldsOfCutJson(x) ?? x;
  }
}
function fieldsOfCutJson(text: string): Data | null {
  const fields: Data = {};
  for (const [, key, raw] of text.matchAll(/"(\w+)"\s*:\s*"((?:[^"\\]|\\.)*)/g)) {
    try {
      fields[key] = JSON.parse(`"${raw}"`);
    } catch {
      return null;
    }
  }
  return Object.keys(fields).length ? fields : null;
}
const FILE_TOOLS = ["Read", "Write", "Edit"];
const PATH_KEYS = [
  "path", "Path", "file_path", "filePath", "AbsolutePath", "TargetFile", "target_file", "notebook_path",
  "DirectoryPath", "file",
];
const pathOf = (a: Data) => str(...PATH_KEYS.map((key) => a[key]));

export function shortPath(path: string): string {
  const inWorkspace = /\/\.cairn\/workspaces\/[^/]+\/(.+)$/.exec(path)?.[1];
  if (inWorkspace) return inWorkspace;
  const parts = path.split("/");
  if (path.length <= 60 || parts.length <= 3) return path;
  const tail = parts.slice(-3).join("/");
  return "…/" + (tail.length > 48 ? parts.slice(-2).join("/") : tail);
}

function fileInput(title: string, a: Data): string | undefined {
  const path = pathOf(a);
  if (!(path || a.Content || a.content || a.CodeContent) || !FILE_TOOLS.includes(title)) return undefined;
  const marked = (mark: string, text: string) =>
    text ? text.split("\n").map((line) => mark + line) : [];
  const before = str(a.old_string, a.oldText, a.Target, a.TargetContent);
  const after = str(a.new_string, a.newText, a.Replacement, a.ReplacementContent);
  const written = str(a.content, a.CodeContent, a.Content);
  return [
    ...(path ? [shortPath(path)] : []),
    ...marked("- ", before),
    ...marked("+ ", after),
    ...(written ? [written] : []),
  ].join("\n");
}

const askedQuestions = (a: Data): Data[] =>
  Array.isArray(a.questions) ? a.questions.map(obj) : a.question && a.options ? [a] : [];

function askedInput(a: Data): string | undefined {
  const questions = askedQuestions(a).filter((q) => str(q.question));
  if (!questions.length) return undefined;
  return questions
    .map((q) =>
      [
        str(q.question),
        ...(Array.isArray(q.options) ? q.options : []).map((option, i) => {
          const o = obj(option);
          return `${i + 1}. ` + [str(option, o.label), str(o.description)].filter(Boolean).join(" — ");
        }),
      ].join("\n"),
    )
    .join("\n\n");
}

export function describeTool(name: string): [string, WorkStep["icon"]] {
  switch (name.toLowerCase()) {
    case "bash":
    case "shell":
    case "run_command":
    case "exec_command":
      return ["Run Command", "terminal"];
    case "grep":
    case "rg":
    case "search":
    case "grep_search":
    case "codebase_search":
      return ["Search", "search"];
    case "glob":
    case "find":
    case "find_by_name":
    case "list_dir":
    case "ls":
      return ["Find Files", "search"];
    case "read":
    case "read_file":
    case "view_file":
    case "read_repo_file":
      return ["Read", "file"];
    case "write":
    case "write_file":
    case "write_to_file":
    case "create_file":
      return ["Write", "file"];
    case "edit":
    case "apply_patch":
    case "edit_file":
    case "multiedit":
    case "multi_edit":
    case "replace_file_content":
    case "multi_replace_file_content":
      return ["Edit", "file"];
    case "webfetch":
    case "web_fetch":
    case "read_url_content":
      return ["Open Web Page", "globe"];
    case "websearch":
    case "web_search":
    case "search_web":
      return ["Search the Web", "globe"];
    case "ask_user":
    case "askuserquestion":
      return ["Ask a Question", "message"];
    case "request_secret":
      return ["Request a Key", "message"];
    case "request_approval":
      return ["Request Approval", "message"];
    case "toolsearch":
    case "tool_search":
    case "mcp_search_tools":
    case "查找合适的工具":
      return ["Find Tools", "search"];
    case "call_helper":
      return ["Call Helper", "git-branch"];
    case "wait_helpers":
      return ["Wait for Helpers", "git-branch"];
    default:
      return [name || "Tool", cairnTool(name)?.icon ?? (name.startsWith("git") ? "git-branch" : "plug")];
  }
}
const TOOL_MANUAL = /\/antigravity-cli\/mcp\//;
const began = new WeakMap<WorkStep, number>();
const COMMAND_REPORT = /^Command exited with code (-?\d+)\.(?:\s*\n\s*Command output:[ \t]*(?:\n|$)|\s*$)/;

function tool(
  steps: WorkStep[],
  calls: Map<string, WorkStep>,
  p: Data,
  scope: string,
  key: string,
  at?: number,
): WorkStep {
  const id = callIdOf(p);
  const ref = id && JSON.stringify([scope, id]);
  const rawName = str(p.title, p.toolName, p.name, p.tool, obj(p.tool).name);
  const { name, arguments: input } = calledTool(
    rawName,
    decode(p.input ?? p.arguments ?? p.rawInput ?? p.args),
  );
  const a = { ...obj(input) };
  const output =
    p.output ??
    p.rawOutput ??
    p.content ??
    p.text ??
    (p.result !== "ok" && p.result !== "failed" ? p.result : undefined);
  if (Array.isArray(output) && !pathOf(a)) {
    const diff = obj(output.find(isDiff));
    a.path = str(obj(diff.value ?? diff).path);
  }
  const [title, icon] = describeTool(name);
  let s = ref ? calls.get(ref) : undefined;
  if (!s) {
    s = { key: ref || key, kind: "tool", title, detail: "", internal: ACP_INTERNAL_TOOL_RE.test(rawName) || undefined, icon };
    if (at !== undefined) began.set(s, at);
    steps.push(s);
    if (ref) calls.set(ref, s);
  }
  if (name) {
    s.title = title;
    s.icon = icon;
    if (ACP_INTERNAL_TOOL_RE.test(rawName)) s.internal = true;
  }
  const cmd = str(
    p.command,
    p.cmd,
    a.command,
    a.CommandLine,
    a.cmd,
    shortPath(pathOf(a)),
    a.query,
    a.Query,
    a.pattern,
    a.Pattern,
    a.url,
    a.Url,
    a.task,
    str(...askedQuestions(a).map((q) => q.question)),
    a.title,
  );
  if (cmd) s.command = cmd;
  if (TOOL_MANUAL.test(pathOf(a))) {
    [s.title, s.icon] = describeTool("tool_search");
    s.command = pathOf(a).split("/").at(-1)?.replace(/\.\w+$/, "");
  }
  const cwd = str(p.cwd, a.cwd, a.Cwd, a.workdir);
  if (cwd && !/\/\.cairn\/workspaces\/[^/]+\/?$/.test(cwd)) s.cwd = shortPath(cwd);
  const label = str(p.description, a.description, a.toolSummary);
  if (label) s.description = label;
  if (input != null && display(input) !== "{}") s.input = fileInput(s.title, a) ?? askedInput(a) ?? display(input);
  if (output != null) s.detail = display(output);
  const status = str(p.status, p.stage, p.result);
  const report = s.title === "Run Command" ? COMMAND_REPORT.exec(s.detail) : null;
  if (report) s.detail = s.detail.slice(report[0].length);
  const code =
    p.exitCode ?? obj(output).exitCode ?? obj(output).exit_code ?? (report ? Number(report[1]) : undefined);
  if (
    p.isError === true ||
    p.result === "failed" ||
    /^(failed|error)$/.test(status) ||
    (typeof code === "number" && code !== 0)
  ) {
    s.status = "failed";
    if (typeof code === "number") s.exitCode = code;
  } else if (/^(cancelled|stopped|interrupted)$/.test(status)) s.status = "stopped";
  else if (!s.status || s.status === "running") {
    if (
      p.stage === "ended" ||
      p.result === "ok" ||
      /^(done|completed)$/.test(status) ||
      p.type === "toolResult" ||
      p.type === "tool_result" ||
      (output != null && !status)
    )
      s.status = "done";
    else s.status = "running";
  }
  const start = began.get(s);
  if (at !== undefined && start !== undefined && s.status !== "running" && at > start) s.durationMs ??= at - start;
  return s;
}
export function calledTool(name: string, input: unknown): { name: string; arguments: unknown } {
  const call = unwrapCairnToolCall({ name, arguments: input });
  if (call.name === "DeferExecuteTool") {
    const deferred = obj(call.arguments);
    return str(deferred.toolName) ? calledTool(str(deferred.toolName), deferred.params) : call;
  }
  if (call.name !== "call_mcp_tool") return call;
  const wrapped = obj(call.arguments);
  const inner = str(wrapped.ToolName, wrapped.toolName, wrapped.tool_name);
  return inner ? { name: inner, arguments: wrapped.Arguments ?? wrapped.arguments } : call;
}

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
    .replace(/\s+$/, "");
}

export function extractMessageWorkSteps(msg: CairnMessage): WorkStep[] {
  const steps: WorkStep[] = [];
  const calls = new Map<string, WorkStep>();
  const stored = obj(msg.content);
  if (stored.kind === "toolcall") {
    const call = obj(stored.call);
    tool(steps, calls, { ...call, status: call.isError === true ? "failed" : "completed" }, msg.id, msg.id);
    return steps;
  }
  const parts = Array.isArray(msg.content) ? msg.content : stored.parts;
  if (!Array.isArray(parts)) return steps;
  const lastCall = parts.reduce(
    (idx, b, i) => (["toolCall", "tool_call", "tool_use"].includes(str(obj(b).type)) ? i : idx),
    -1,
  );
  for (const [i, b] of parts.entries()) {
    const p = obj(b),
      key = msg.id + "-" + i;
    if (i < lastCall && p.type === "text" && str(p.text))
      steps.push({ key, kind: "note", title: "", detail: str(p.text), icon: "search" });
    if (["toolCall", "tool_call", "tool_use", "toolResult", "tool_result"].includes(str(p.type)))
      tool(steps, calls, p, msg.id, key);
  }
  return coalesceFindTools(steps);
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

const ACP_INTERNAL_TOOL_RE = /^正在使用\s*mcp__acp_[0-9a-f]+__/i;

export const worthShowing = (step: WorkStep): boolean => {
  if (step.kind === "tool" && step.status !== "failed" && step.internal === true)
    return false;
  return step.kind !== "thinking" || step.underway === true || step.detail.trim() !== "" || (step.durationMs ?? 0) >= 1000;
};

function mergeStepField(batch: WorkStep[], pick: (step: WorkStep) => string | undefined): string {
  const entries = batch
    .map((step, index) => ({ index, text: (pick(step) ?? "").trim() }))
    .filter((entry) => entry.text !== "");
  if (entries.length === 0) return "";
  if (entries.length === 1) return entries[0]!.text;
  return entries.map((entry) => `#${entry.index + 1}\n${entry.text}`).join("\n---\n");
}

function coalesceFindTools(steps: WorkStep[]): WorkStep[] {
  const out: WorkStep[] = [];
  for (let i = 0; i < steps.length; ) {
    const step = steps[i]!;
    if (step.kind !== "tool" || step.title !== "Find Tools") {
      out.push(step);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < steps.length && steps[j]!.kind === "tool" && steps[j]!.title === "Find Tools") j++;
    if (j - i === 1) {
      out.push(step);
      i = j;
      continue;
    }
    const batch = steps.slice(i, j);
    const failed = batch.filter((s) => s.status === "failed");
    const status =
      failed.length > 0
        ? "failed"
        : batch.some((s) => s.status === "running")
          ? "running"
          : batch.some((s) => s.status === "stopped")
            ? "stopped"
            : "done";
    const exitCode = failed.find((s) => typeof s.exitCode === "number")?.exitCode;
    const durations = batch.map((s) => s.durationMs).filter((ms): ms is number => typeof ms === "number");
    const durationMs = durations.length > 0 ? durations.reduce((sum, ms) => sum + ms, 0) : undefined;
    const queries = [...new Set(batch.map((s) => s.command?.trim() ?? "").filter(Boolean))];
    const descriptions = batch.map((s) => s.description?.trim() ?? "");
    const sharedDescription =
      descriptions.every(Boolean) && descriptions.every((d) => d === descriptions[0]) ? descriptions[0] : undefined;
    const mergedInput = mergeStepField(batch, (s) => s.input);
    const mergedDetail = mergeStepField(batch, (s) => s.detail);
    out.push({
      key: step.key,
      kind: "tool",
      title: "Find Tools",
      icon: step.icon,
      count: batch.length,
      status,
      detail: mergedDetail,
      ...(mergedInput ? { input: mergedInput } : {}),
      ...(queries.length > 0 ? { command: queries.join(", ") } : {}),
      ...(sharedDescription ? { description: sharedDescription } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
    i = j;
  }
  return out;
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
      const step: WorkStep = { key, kind: "thinking", title: "Thinking", detail: text, icon: "lightbulb", durationMs: 0, underway: true };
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

export function checkoutBranch(records: OarStreamRecord[]): string {
  if ((records[0]?.globalSeq ?? 0) > 1) return "";
  const receipt = records.find((rec) => rec.kind === "tool" && obj(rec.payload).type === GIT_RECEIPT_STREAM_TYPE);
  return str(obj(obj(receipt?.payload).output).branch);
}

const TURN_ENDS = ["turn_ended", "turn_aborted"];
const endsThought = (rec: OarStreamRecord): boolean =>
  rec.kind === "lifecycle" ? TURN_ENDS.includes(str(obj(rec.payload).event)) : !["thinking", "usage", "raw"].includes(rec.kind);

const isRunning = (item: TraceItem) => item.steps?.some((s) => s.status === "running") ?? false;

function workUnderway(items: TraceItem[]): TraceItem | undefined {
  const last = items.at(-1);
  if (last?.kind === "work") return last;
  const work = items[items.reduce((n, item, i) => (item.kind === "user" ? n : i), -1)];
  return work?.kind === "work" && isRunning(work) ? work : undefined;
}

export const callIdOf = (p: Data): string =>
  str(p.toolCallId, p.tool_call_id, p.callId, p.call_id, p.tool_use_id, p.id);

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

export function groupOarRecords(records: OarStreamRecord[], active = false): TraceItem[] {
  const out: TraceItem[] = [];
  const calls = new Map<string, WorkStep>();
  const repeatsShownInput = inputRepeatFilter();
  const thoughts = thoughtTracker();
  let epoch = "",
    turn = 0,
    settled = false,
    startedAt: number | undefined;
  const elapsed = (at: number) => (startedAt === undefined ? undefined : Math.max(0, at - startedAt));
  for (const rec of records) {
    if (rec.kind === "user" && repeatsShownInput(rec.payload)) continue;
    if (rec.kind === "tool" && rec.payload?.type === GIT_RECEIPT_STREAM_TYPE) continue;
    const p = obj(rec.payload),
      at = rec.at,
      key = rec.sessionId + "-" + rec.runEpoch + "-" + rec.globalSeq;
    if (endsThought(rec)) thoughts.settle(at);
    const boundary = JSON.stringify([rec.sessionId, rec.runEpoch]);
    const underway = workUnderway(out);
    const steering = !settled && underway !== undefined && isRunning(underway);
    if (epoch !== boundary || (rec.kind === "user" && !steering)) {
      calls.clear();
      turn++;
      startedAt = rec.kind === "user" || epoch || rec.globalSeq <= 1 ? at : undefined;
      epoch = boundary;
      settled = false;
    }
    const prev = out.at(-1);
    if (rec.kind === "lifecycle" && TURN_ENDS.includes(str(p.event))) {
      settled = true;
      const work = out[out.reduce((n, item, i) => (item.kind === "work" ? i : n), -1)];
      if (work && work.at === startedAt) work.durationMs = elapsed(at);
    }
    if (rec.kind === "lifecycle" && ["turn_started", "turn_active"].includes(str(p.event))) {
      if (p.event === "turn_started" || settled || startedAt === undefined) startedAt = at;
      settled = false;
      calls.clear();
      turn++;
    }
    if (
      rec.kind === "lifecycle" &&
      ["abort_requested", "turn_aborted", "cancelled", "stopped"].includes(str(p.event))
    ) {
      const target = underway ?? out[out.reduce((n, item, i) => (item.kind === "work" ? i : n), -1)];
      if (target && (target === underway || target.at === startedAt)) target.state = "stopped";
    }
    if (rec.kind === "usage") {
      const u = obj(p.usage ?? p.tokenUsage ?? p);
      const input = Number(u.input ?? u.inputTokens ?? 0) || 0;
      const output = Number(u.output ?? u.outputTokens ?? 0) || 0;
      const cacheRead = Number(u.cacheRead ?? u.cacheReadTokens ?? 0) || 0;
      const cacheWrite = Number(u.cacheWrite ?? u.cacheWriteTokens ?? 0) || 0;
      const total = input + output + cacheRead + cacheWrite;
      if (total > 0) {
        const target = out[out.reduce((n, item, i) => (item.kind === "work" ? i : n), -1)];
        if (target) {
          const prevU = target.tokenUsage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
          target.tokenUsage = {
            input: prevU.input + input,
            output: prevU.output + output,
            cacheRead: prevU.cacheRead + cacheRead,
            cacheWrite: prevU.cacheWrite + cacheWrite,
            total: prevU.total + total,
          };
        }
      }
      continue;
    }
    if (rec.kind === "tool" || rec.kind === "thinking") {
      const scope = JSON.stringify([epoch, turn, p.runtimeSessionId, p.agentPath ?? []]);
      const steps: WorkStep[] = [];
      if (rec.kind === "tool") tool(steps, calls, p, scope, key, at);
      else {
        const thought = thoughts.add(p, key, at);
        if (thought) steps.push(thought);
      }
      if (prev?.kind === "work" && prev.key.startsWith(rec.sessionId + "-" + rec.runEpoch + "-")) {
        prev.steps!.push(...steps);
        prev.durationMs = elapsed(at);
      } else if (steps.length) out.push({ key, at: startedAt, kind: "work", text: "", steps, durationMs: elapsed(at) });
      else if (underway) underway.durationMs = elapsed(at);
      continue;
    }
    if (
      prev?.kind === "work" &&
      (rec.kind === "assistant" || rec.kind === "error" || p.event === "turn_ended")
    ) {
      prev.durationMs = elapsed(at);
      if (rec.kind === "error" && !prev.state) prev.state = "failed";
      if (["cancelled", "interrupted", "stopped"].includes(str(p.status, p.outcome)))
        prev.state = "stopped";
    }
    if (rec.kind === "assistant") {
      const text = typeof p.text === "string" ? p.text : str(p.content);
      if (!text) continue;
      if (prev?.kind === "assistant") prev.text += text;
      else out.push({ key, at, kind: "assistant", text });
    } else if (
      rec.kind === "user" ||
      rec.kind === "error" ||
      rec.kind === "question" ||
      rec.kind === "approval"
    ) {
      const text = str(p.text, p.message, p.question, p.input, p.reason, display(p));
      out.push({
        key,
        at,
        kind: rec.kind,
        title: str(p.title),
        text: rec.kind === "user" ? ownerWordsOfWorkerPrompt(text) : text,
        ...(rec.kind === "user" && isSpokenId(p.clientMessageId) ? { spoken: true } : {}),
      });
    }
  }
  const hasQuestionRow = out.some((item) => item.kind === "question");
  const underway = workUnderway(out);
  const rows: TraceItem[] = [];
  for (const item of out) {
    if (item.kind === "assistant") {
      item.text = ownerWordsOfReply(item.text, active && item === out.at(-1));
      if (!item.text.trim()) continue;
    }
    if (item.kind !== "work") {
      rows.push(item);
      continue;
    }
    const live = active && !settled && item === underway && !item.state;
    if (!live) for (const step of item.steps ?? []) step.underway = false;
    const steps = coalesceFindTools(
      (item.steps ?? []).filter((step) => worthShowing(step) && !(hasQuestionRow && step.title === "Ask a Question")),
    );
    item.steps = steps;
    const previous = rows.at(-1);
    const closing = out[out.indexOf(item) + 1]?.kind !== "assistant";
    const leftover = closing && previous?.kind === "assistant" && steps.every((s) => s.kind === "thinking");
    if (leftover && !live) continue;
    if (previous?.kind === "assistant" && !leftover && steps.length > 0) {
      steps.unshift({
        key: previous.key,
        kind: "note",
        title: "",
        detail: previous.text,
        icon: "search",
      });
      rows.pop();
    }
    const prior = rows.at(-1);
    if (
      prior?.kind === "work" &&
      prior.steps &&
      !prior.state &&
      prior.key.slice(0, prior.key.lastIndexOf("-")) ===
        item.key.slice(0, item.key.lastIndexOf("-"))
    ) {
      prior.steps = coalesceFindTools([...prior.steps, ...steps]);
      prior.durationMs =
        prior.at === undefined || item.at === undefined || item.durationMs === undefined
          ? undefined
          : item.at + item.durationMs - prior.at;
      prior.state = live ? "active" : item.state;
    } else if (live || steps.length > 0) {
      if (live) item.state = "active";
      rows.push(item);
    }
  }
  return rows;
}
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

export const isStoredCall = (msg: CairnMessage): boolean => obj(msg.content).kind === "toolcall";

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
