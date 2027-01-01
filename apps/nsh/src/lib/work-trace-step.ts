import {
  OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY,
  OAR_TOOL_PAYLOAD_TRUNCATED_KEY,
} from "../../../../packages/shared/src/protocol/stream";
import { isCairnMcpServerName, unwrapCairnToolCall } from "../../../../packages/shared/src/tools/tool-call";
import type { OarStreamRecord } from "../api/types";
import { t } from "../i18n";
import { type ToolId, undoes } from "../i18n/tools";
import { approvalOf } from "./approval";
import { codeCardOf, connectorCardOf } from "./code-card";
import { ownBrowserSetupCallOf } from "./own-browser-setup";
import { questionCardOf } from "./pending-question";
import { reportedTaskOf } from "./reported-tasks";
import { secretCardOf } from "./secret-card";
import { takeoverCardOf } from "./takeover-card";
import { displayRaw, formatToolOutput } from "./tool-payload";
import {
  type DescribedTool,
  describeTool,
  formatFileInput,
  formatMcpServer,
  parseExternalMcpName,
  toolNameInApp,
} from "./work-trace-tools";
import {
  type Data,
  type WorkStep,
  decode,
  isDiff,
  obj,
  pathOf,
  shortPath,
  str,
} from "./work-trace-types";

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

const DISPATCH_CLIP_CHARS = 240;

function clipDispatchText(text: string, max = DISPATCH_CLIP_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function dispatchInput(tool: ToolId | undefined, a: Data): string | undefined {
  if (tool !== "dispatchTask") return undefined;
  const heading = str(a.title);
  const todoRef = str(a.todoId, a.sourceTodoId, a.supersedesTodoId);
  const meta = [str(a.projectId), str(a.machineId), str(a.model), todoRef ? `todo:${todoRef}` : ""].filter(Boolean).join(" · ");
  const body = str(a.briefing, a.prompt);
  if (!heading && !meta && !body) return undefined;
  return [heading, meta, body ? clipDispatchText(body) : ""].filter(Boolean).join("\n");
}

function mcpInput(a: Data): string | undefined {
  const entries = Object.entries(a).filter(([, v]) => v !== undefined && v !== null && v !== "");
  if (entries.length === 0) return undefined;
  return entries
    .map(([key, value]) => {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        return `${key}: ${String(value)}`;
      }
      if (Array.isArray(value) && value.every((item) => typeof item !== "object" || item === null)) {
        return `${key}: ${value.map((item) => String(item)).join(", ")}`;
      }
      return `${key}: ${JSON.stringify(value)}`;
    })
    .join("\n");
}

const COMMAND_REPORT = /^Command exited with code (-?\d+)\.(?:\s*\n\s*Command output:[ \t]*(?:\n|$)|\s*$)/;

interface ToolPayload {
  name: string;
  server?: string;
  input: unknown;
  args: Data;
  rawInput: string;
  output: unknown;
  details: Map<boolean, string>;
}

const toolPayloads = new WeakMap<Data, ToolPayload>();

/** What a tool record says, read once: a live conversation is grouped again for every new word. */
function toolPayloadOf(p: Data): ToolPayload {
  const known = toolPayloads.get(p);
  if (known) return known;
  const rawName = str(p.title, p.toolName, p.name, p.tool, obj(p.tool).name);
  const { name, server, arguments: input } = calledTool(
    rawName,
    decode(p.input ?? p.arguments ?? p.rawInput ?? p.args),
  );
  const args = { ...obj(input) };
  const output =
    p.output ??
    p.rawOutput ??
    p.content ??
    p.text ??
    (p.result !== "ok" && p.result !== "failed" ? p.result : undefined);
  if (Array.isArray(output) && !pathOf(args)) {
    const diff = obj(output.find(isDiff));
    args.path = str(obj(diff.value ?? diff).path);
  }
  const read: ToolPayload = {
    name,
    ...(server ? { server } : {}),
    input,
    args,
    rawInput: input != null ? displayRaw(input) : "{}",
    output,
    details: new Map(),
  };
  toolPayloads.set(p, read);
  return read;
}

function outputOf(payload: ToolPayload, preserveRawText: boolean): string {
  let text = payload.details.get(preserveRawText);
  if (text === undefined) {
    text = formatToolOutput(payload.output, { preserveRawText });
    payload.details.set(preserveRawText, text);
  }
  return text;
}

export function tool(
  steps: WorkStep[],
  calls: Map<string, WorkStep>,
  p: Data,
  scope: string,
  key: string,
  at?: number,
  recordRef?: { sessionId: string; globalSeq: number },
  existing?: WorkStep,
): WorkStep {
  const id = callIdOf(p);
  const ref = id && JSON.stringify([scope, id]);
  const payload = toolPayloadOf(p);
  const { name, server, input, args: a, output, rawInput: raw } = payload;
  const serverLabel = server ? formatMcpServer(server) : undefined;
  const called: DescribedTool = serverLabel ? { title: serverLabel, icon: "plug" } : describeTool(name, a);
  let s = existing ?? (ref ? calls.get(ref) : undefined);
  if (!s) {
    s = { key: ref || key, kind: "tool", ...called, ...(serverLabel ? { mcpServer: serverLabel } : {}), detail: "" };
    steps.push(s);
    if (ref) calls.set(ref, s);
  }
  if (name && !undoes(s.tool, called.tool)) {
    s.tool = called.tool;
    s.title = called.title;
    s.icon = called.icon;
    if (serverLabel) s.mcpServer = serverLabel;
  }
  const shortName = server ? toolNameInApp(server, name) : name;
  if (shortName !== name) s.fullToolName = name;
  const cmd = serverLabel
    ? shortName
    : str(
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
  const cwd = str(p.cwd, a.cwd, a.Cwd, a.workdir);
  if (cwd && !/\/\.cairn\/workspaces\/[^/]+\/?$/.test(cwd)) s.cwd = shortPath(cwd);
  const label = str(p.description, p.toolSummary, a.description, a.toolSummary);
  if (label) s.description = label;
  if (typeof p.durationMs === "number" && Number.isFinite(p.durationMs) && p.durationMs >= 0) {
    s.durationMs = p.durationMs;
  } else if (
    typeof p.startedAt === "number" &&
    Number.isFinite(p.startedAt) &&
    typeof p.endedAt === "number" &&
    Number.isFinite(p.endedAt)
  ) {
    s.durationMs = Math.max(0, p.endedAt - p.startedAt);
  } else if (typeof at === "number" && Number.isFinite(at)) {
    if (s.startedAt === undefined) s.startedAt = at;
    else if (at >= s.startedAt) s.durationMs = at - s.startedAt;
  }
  if (raw !== "{}") {
    const formatted =
      formatFileInput(s.tool, a) ??
      askedInput(a) ??
      dispatchInput(s.tool, a) ??
      (server ? mcpInput(a) : undefined);
    s.input = formatted ?? raw;
    if ((s.tool === "dispatchTask" || Boolean(server)) && formatted && formatted !== raw) {
      s.copyInput = raw;
    }
  }
  if (output != null) s.detail = outputOf(payload, s.tool === "run");
  const status = str(p.status, p.stage, p.result);
  const report = s.tool === "run" ? COMMAND_REPORT.exec(s.detail) : null;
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
  if (recordRef && p[OAR_TOOL_PAYLOAD_TRUNCATED_KEY] === true) {
    const rawOriginal = p[OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY];
    const originalChars =
      typeof rawOriginal === "number" && Number.isFinite(rawOriginal) && rawOriginal > 0
        ? Math.floor(rawOriginal)
        : 0;
    const hasInput = raw !== "{}";
    const hasOutput = output != null;
    const list = s.truncatedRecords ?? (s.truncatedRecords = []);
    if (!list.some((item) => item.sessionId === recordRef.sessionId && item.globalSeq === recordRef.globalSeq)) {
      list.push({
        sessionId: recordRef.sessionId,
        globalSeq: recordRef.globalSeq,
        originalChars,
        ...(hasInput ? { hasInput: true } : {}),
        ...(hasOutput ? { hasOutput: true } : {}),
      });
    }
  }
  return s;
}
export function applyFullToolRecords(step: WorkStep, records: OarStreamRecord[]): WorkStep {
  const next: WorkStep = { ...step, truncatedRecords: undefined };
  const sorted = [...records].sort((a, b) => a.globalSeq - b.globalSeq);
  for (const rec of sorted) {
    if (rec.kind !== "tool") continue;
    tool([], new Map(), obj(rec.payload), "", next.key, undefined, undefined, next);
  }
  return next;
}
export function calledTool(
  name: string,
  input: unknown,
): { name: string; server?: string; arguments: unknown } {
  let currentName = name;
  let currentArgs: unknown = input;
  for (let depth = 0; depth < 4; depth++) {
    const call = unwrapCairnToolCall({ name: currentName, arguments: currentArgs });
    currentName = call.name;
    currentArgs = decode(call.arguments);
    if (currentName === "DeferExecuteTool") {
      const deferred = obj(currentArgs);
      const innerName = str(deferred.toolName);
      if (!innerName) return { name: currentName, arguments: currentArgs };
      currentName = innerName;
      currentArgs = decode(deferred.params);
      continue;
    }
    if (currentName === "mcp_call_tool") {
      const wrapped = obj(currentArgs);
      const innerName = str(wrapped.name, wrapped.toolName, wrapped.tool_name);
      if (!innerName) return { name: currentName, arguments: currentArgs };
      currentName = innerName;
      currentArgs = decode(wrapped.arguments ?? wrapped.Arguments);
      continue;
    }
    if (currentName === "call_mcp_tool") {
      const wrapped = obj(currentArgs);
      const innerName = str(wrapped.ToolName, wrapped.toolName, wrapped.tool_name);
      const server = str(wrapped.ServerName, wrapped.serverName, wrapped.server_name) || undefined;
      if (!innerName) return { name: currentName, arguments: currentArgs };
      if (isCairnMcpServerName(server)) {
        currentName = innerName;
        currentArgs = decode(wrapped.Arguments ?? wrapped.arguments);
        continue;
      }
      const parsedInner = parseExternalMcpName(innerName);
      if (parsedInner) {
        return {
          name: parsedInner.tool,
          server: parsedInner.server,
          arguments: decode(wrapped.Arguments ?? wrapped.arguments),
        };
      }
      return {
        name: innerName,
        ...(server ? { server } : {}),
        arguments: decode(wrapped.Arguments ?? wrapped.arguments),
      };
    }
    const external = parseExternalMcpName(currentName);
    if (external) {
      return { name: external.tool, server: external.server, arguments: currentArgs };
    }
    break;
  }
  return { name: currentName, arguments: currentArgs };
}

