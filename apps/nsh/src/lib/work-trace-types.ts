import type { AccountVendor } from "../../../../packages/shared/src/models/runner-accounts";
import type { CompactionRowContent } from "../../../../packages/shared/src/protocol/message";
import type { QuestionAnswerRecordPayload } from "../../../../packages/shared/src/protocol/question-answer-record";
import { t } from "../i18n";
import type { ToolIcon, ToolId } from "../i18n/tools";
import type { ApprovalAsk } from "./approval";

export interface TraceErrorInfo {
  failure?: string;
  code?: string;
  resetsAt?: string;
  provider?: string;
  model?: string;
  rawMessage: string;
}

export interface TraceAccountSwitchInfo {
  vendor: AccountVendor;
  fromAccountId: string;
  toAccountId?: string;
  fromLabel?: string;
  toLabel?: string;
  machineName?: string;
  automatic: boolean;
  summary?: string;
  limitedModel?: string;
  limitReason?: string;
}

export type Data = Record<string, unknown>;
export interface TruncatedStepRecord {
  sessionId: string;
  globalSeq: number;
  originalChars: number;
  hasInput?: boolean;
  hasOutput?: boolean;
}

export interface WorkStep {
  key: string;
  kind: "thinking" | "tool" | "note" | "card";
  cardMessageId?: string;
  title: string;
  tool?: ToolId;
  mcpServer?: string;
  fullToolName?: string;
  command?: string;
  description?: string;
  input?: string;
  copyInput?: string;
  detail: string;
  status?: string;
  exitCode?: number;
  cwd?: string;
  startedAt?: number;
  durationMs?: number;
  underway?: boolean;
  truncatedRecords?: TruncatedStepRecord[];
  icon: ToolIcon;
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
    t("workTrace.input", { count: compact(usage.input) }),
    t("workTrace.output", { count: compact(usage.output) }),
    ...(cached > 0 ? [t("workTrace.cached", { count: compact(cached) })] : []),
  ].join(" · ");
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

export function stepImagePath(step: WorkStep): string | null {
  if (step.kind !== "tool" || step.tool !== "read") return null;
  const raw = (step.input ?? "").split("\n")[0]?.trim() || (step.command ?? "").trim();
  return IMAGE_EXT_RE.test(raw) ? raw : null;
}

export function isImageStep(step: WorkStep): boolean {
  return stepImagePath(step) !== null;
}

export type SystemInputKind = "main-catch-up" | "schedule" | "notification" | "system";

export interface TraceItem {
  key: string;
  kind:
    | "assistant"
    | "user"
    | "work"
    | "question"
    | "approval"
    | "error"
    | "account_switch"
    | "compaction";
  text: string;
  briefing?: string;
  /** The Coordinator wrote this itself; nothing in it was said by the owner. */
  coordinatorOnly?: boolean;
  title?: string;
  durationMs?: number;
  tokenUsage?: StepTokenUsage;
  steps?: WorkStep[];
  at?: number;
  /** "waiting": the turn has asked the owner something and goes on with the answer. */
  state?: "active" | "waiting" | "stopped" | "failed";
  sender?: "coordinator" | "owner" | "system";
  systemKind?: SystemInputKind;
  approval?: ApprovalAsk;
  errorInfo?: TraceErrorInfo;
  accountSwitch?: TraceAccountSwitchInfo;
  compaction?: CompactionRowContent;
  questionAnswer?: QuestionAnswerRecordPayload;
  streaming?: boolean;
}
export function obj(x: unknown): Data {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Data) : {};
}
export function str(...values: unknown[]): string {
  return values.find((v): v is string => typeof v === "string" && !!v.trim()) ?? "";
}
export const isDiff = (x: unknown) => obj(obj(x).value ?? x).type === "diff";
export function decode(x: unknown): unknown {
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
export const FILE_TOOLS: readonly (ToolId | undefined)[] = ["read", "write", "edit"];
const PATH_KEYS = [
  "path", "Path", "file_path", "filePath", "AbsolutePath", "TargetFile", "target_file", "notebook_path",
  "DirectoryPath", "file",
];
export const pathOf = (a: Data) => str(...PATH_KEYS.map((key) => a[key]));

export function shortPath(path: string): string {
  const inWorkspace = /\/\.cairn\/workspaces\/[^/]+\/(.+)$/.exec(path)?.[1];
  if (inWorkspace) return inWorkspace;
  const parts = path.split("/");
  if (path.length <= 60 || parts.length <= 3) return path;
  const tail = parts.slice(-3).join("/");
  return "…/" + (tail.length > 48 ? parts.slice(-2).join("/") : tail);
}

