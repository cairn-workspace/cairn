import { inputRepeatFilter } from "../../../../packages/shared/src/records/input-record";
import { GIT_RECEIPT_STREAM_TYPE } from "../../../../packages/shared/src/records/stream";
import { ownerWordsOfWorkerPrompt } from "../../../../packages/shared/src/records/task-request";
import type { CairnMessage, OarStreamRecord } from "../api/types";

type Data = Record<string, unknown>;
export interface WorkStep {
  key: string;
  kind: "thinking" | "tool" | "note";
  title: string;
  command?: string;
  description?: string;
  input?: string;
  detail: string;
  status?: string;
  icon: "terminal" | "file" | "search" | "git-branch" | "plug";
}
export interface TraceItem {
  key: string;
  kind: "assistant" | "user" | "work" | "question" | "approval" | "error";
  text: string;
  title?: string;
  durationMs?: number;
  steps?: WorkStep[];
  at?: number;
  state?: "active" | "stopped" | "failed";
}
function obj(x: unknown): Data {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Data) : {};
}
function str(...values: unknown[]): string {
  return values.find((v): v is string => typeof v === "string" && !!v.trim()) ?? "";
}
function display(x: unknown): string {
  if (x == null) return "";
  if (typeof x === "string") return x;
  if (Array.isArray(x) && x.every((v) => typeof obj(v).text === "string"))
    return x.map((v) => obj(v).text).join("\n");
  return JSON.stringify(x, null, 2) ?? "";
}
function decode(x: unknown): unknown {
  if (typeof x !== "string" || !x.trim().startsWith("{")) return x;
  try {
    return JSON.parse(x);
  } catch {
    return x;
  }
}
function describe(raw: string): [string, WorkStep["icon"]] {
  const name = raw.replace(/^mcp__cairn__/, "");
  switch (name.toLowerCase()) {
    case "bash":
    case "shell":
    case "run_command":
    case "exec_command":
      return ["Run Command", "terminal"];
    case "grep":
    case "rg":
    case "search":
      return ["Search", "search"];
    case "glob":
    case "find":
      return ["Find Files", "search"];
    case "read":
    case "read_file":
      return ["Read", "file"];
    case "write":
    case "write_file":
      return ["Write", "file"];
    case "edit":
    case "apply_patch":
      return ["Edit", "file"];
    case "dispatch_task":
      return ["Dispatch Worker", "git-branch"];
    case "call_helper":
      return ["Call Helper", "git-branch"];
    case "wait_helpers":
      return ["Wait for Helpers", "git-branch"];
    default:
      return [name || "Tool", name.startsWith("git") ? "git-branch" : "plug"];
  }
}
function tool(
  steps: WorkStep[],
  calls: Map<string, WorkStep>,
  p: Data,
  scope: string,
  key: string,
) {
  const id = str(p.toolCallId, p.tool_call_id, p.callId, p.call_id, p.tool_use_id, p.id);
  const ref = id && JSON.stringify([scope, id]);
  const input = decode(p.input ?? p.arguments ?? p.rawInput ?? p.args);
  const a = obj(input);
  const output =
    p.output ??
    p.rawOutput ??
    p.content ??
    p.text ??
    (p.result !== "ok" && p.result !== "failed" ? p.result : undefined);
  const name = str(p.title, p.toolName, p.name, p.tool, obj(p.tool).name);
  const [title, icon] = describe(name);
  let s = ref ? calls.get(ref) : undefined;
  if (!s) {
    s = { key: ref || key, kind: "tool", title, detail: "", icon };
    steps.push(s);
    if (ref) calls.set(ref, s);
  }
  if (name) {
    s.title = title;
    s.icon = icon;
  }
  const cmd = str(
    p.command,
    p.cmd,
    a.command,
    a.CommandLine,
    a.cmd,
    a.path,
    a.filePath,
    a.query,
    a.pattern,
    a.task,
    a.title,
  );
  if (cmd) s.command = cmd;
  const label = str(p.description, a.description);
  if (label) s.description = label;
  if (input != null && display(input) !== "{}") s.input = display(input);
  if (output != null) s.detail = display(output);
  const status = str(p.status, p.stage, p.result);
  const code = p.exitCode ?? obj(output).exitCode ?? obj(output).exit_code;
  if (
    p.isError === true ||
    p.result === "failed" ||
    /^(failed|error)$/.test(status) ||
    (typeof code === "number" && code !== 0)
  ) {
    s.status = "failed";
    if (typeof code === "number")
      s.detail = "Exit code: " + code + (s.detail ? "\n" + s.detail : "");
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
}
export function extractMessageWorkSteps(msg: CairnMessage): WorkStep[] {
  const steps: WorkStep[] = [];
  const calls = new Map<string, WorkStep>();
  const parts = Array.isArray(msg.content) ? msg.content : obj(msg.content).parts;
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
  return steps;
}
export function messageDuration(content: unknown) {
  if (!Array.isArray(content)) return undefined;
  const times = content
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
const isRunning = (item: TraceItem) => item.steps?.some((s) => s.status === "running") ?? false;

function workUnderway(items: TraceItem[]): TraceItem | undefined {
  const last = items.at(-1);
  if (last?.kind === "work") return last;
  const work = items[items.reduce((n, item, i) => (item.kind === "user" ? n : i), -1)];
  return work?.kind === "work" && isRunning(work) ? work : undefined;
}

export function groupOarRecords(records: OarStreamRecord[], active = false): TraceItem[] {
  const out: TraceItem[] = [];
  const calls = new Map<string, WorkStep>();
  const repeatsShownInput = inputRepeatFilter();
  let epoch = "",
    turn = 0,
    settled = false;
  for (const rec of records) {
    if (rec.kind === "user" && repeatsShownInput(rec.payload)) continue;
    if (rec.kind === "tool" && rec.payload?.type === GIT_RECEIPT_STREAM_TYPE) continue;
    const p = obj(rec.payload),
      at = rec.at,
      key = rec.sessionId + "-" + rec.runEpoch + "-" + rec.globalSeq;
    const boundary = JSON.stringify([rec.sessionId, rec.runEpoch]);
    const underway = workUnderway(out);
    const steering = !settled && underway !== undefined && isRunning(underway);
    if (epoch !== boundary || (rec.kind === "user" && !steering)) {
      calls.clear();
      turn++;
      epoch = boundary;
      settled = false;
    }
    const prev = out.at(-1);
    if (rec.kind === "lifecycle" && ["turn_ended", "turn_aborted"].includes(str(p.event)))
      settled = true;
    if (rec.kind === "lifecycle" && ["turn_started", "turn_active"].includes(str(p.event))) {
      settled = false;
      calls.clear();
      turn++;
    }
    if (
      rec.kind === "lifecycle" &&
      underway &&
      ["abort_requested", "turn_aborted", "cancelled", "stopped"].includes(str(p.event))
    )
      underway.state = "stopped";
    if (rec.kind === "tool" || rec.kind === "thinking") {
      const scope = JSON.stringify([epoch, turn, p.runtimeSessionId, p.agentPath ?? []]);
      const steps: WorkStep[] = [];
      if (rec.kind === "tool") tool(steps, calls, p, scope, key);
      else if (prev?.kind !== "work" || prev.steps?.at(-1)?.kind !== "thinking")
        steps.push({ key, kind: "thinking", title: "Thinking", detail: "", icon: "search" });
      if (prev?.kind === "work" && prev.key.startsWith(rec.sessionId + "-" + rec.runEpoch + "-")) {
        prev.steps!.push(...steps);
        prev.durationMs = Math.max(0, at - (prev.at ?? at));
      } else if (steps.length) out.push({ key, at, kind: "work", text: "", steps });
      else if (underway) underway.durationMs = Math.max(0, at - (underway.at ?? at));
      continue;
    }
    if (
      prev?.kind === "work" &&
      (rec.kind === "assistant" || rec.kind === "error" || p.event === "turn_ended")
    ) {
      prev.durationMs = Math.max(0, at - (prev.at ?? at));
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
        title: str(p.title, rec.kind === "approval" ? "等待审批" : "等待答复"),
        text: rec.kind === "user" ? ownerWordsOfWorkerPrompt(text) : text,
      });
    }
  }
  const underway = workUnderway(out);
  const rows: TraceItem[] = [];
  for (const item of out) {
    if (item.kind !== "work") {
      rows.push(item);
      continue;
    }
    const previous = rows.at(-1);
    const steps = item.steps ?? [];
    if (previous?.kind === "assistant" && steps.some((s) => s.kind === "tool")) {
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
    const live = active && !settled && item === underway && !item.state;
    if (
      prior?.kind === "work" &&
      prior.steps &&
      !prior.state &&
      prior.key.slice(0, prior.key.lastIndexOf("-")) ===
        item.key.slice(0, item.key.lastIndexOf("-"))
    ) {
      prior.steps.push(...steps);
      prior.durationMs = Math.max(0, (item.at ?? 0) + (item.durationMs ?? 0) - (prior.at ?? 0));
      prior.state = live ? "active" : item.state;
    } else if (live || steps.some((s) => s.kind !== "thinking")) {
      if (live) item.state = "active";
      rows.push(item);
    }
  }
  return rows;
}
export function groupTitle(steps: WorkStep[], active: boolean) {
  const first = steps[0],
    n = steps.length;
  if (!first) return "Thinking";
  const same = steps.every((s) => s.title === first.title);
  const running = active && steps.some((s) => s.status === "running");
  if (n === 1 && first.description) return first.description;
  if (steps.every((s) => s.status === "stopped")) return "Command stopped";
  if (same && first.title === "Run Command")
    return running
      ? n === 1
        ? "Running command"
        : "Running " + n + " commands"
      : n === 1
        ? "Ran a command"
        : "Ran " + n + " commands";
  if (same && first.title === "Search")
    return running
      ? "Searching " + n + " locations"
      : "Searched " + n + (n === 1 ? " time" : " times");
  if (same && first.title === "Read")
    return (running ? "Reading " : "Read ") + n + (n === 1 ? " file" : " files");
  return n === 1
    ? [first.title, first.command].filter(Boolean).join(" ")
    : [...new Set(steps.map((s) => s.title))].join(" · ") + " (" + n + ")";
}
export type ChildSession = {
  id: string;
  kind: string;
  runtime: string;
  parentSessionId?: string | null;
  status: string;
};
export function childrenOf(parent: string, sessions: ChildSession[]) {
  return sessions.filter((s) => s.kind === "helper" && s.parentSessionId === parent);
}
export function activityLabel(raw: unknown) {
  const p = obj(raw);
  const action: Record<string, string> = {
    dispatch_task: "正在派发任务",
    inspect_task: "正在查看任务进度",
    call_helper: "正在安排助手",
    read_repo_file: "正在读取文件",
    memory_search: "正在查找记忆",
    list_repo_tree: "正在查看项目目录",
  };
  switch (p.phase) {
    case "tool":
      return str(p.detail, action[str(p.tool)], p.tool, "Working");
    case "preparing":
      return "准备工作区";
    case "starting":
      return "连接模型";
    case "thinking":
      return "Thinking";
    case "awaiting_model":
      return "等待模型响应";
    case "retrying":
      return "正在重试 · " + String(p.attempt ?? 1);
    case "compacting":
      return "正在压缩上下文";
    default:
      return "";
  }
}
