import { parseConnectorToolName } from "../../../../packages/shared/src/tools/mcp-connector";
import {
  ACCOUNT_SWITCH_EVENT,
  WORKER_COMPACTION_EVENT,
  accountSwitchRecordSchema,
  isQuotaOrRateLimitError,
} from "../../../../packages/shared/src/models/runner-accounts";
import { gitReceiptOfStreamPayload } from "../../../../packages/shared/src/protocol/stream";
import { workspaceCheckoutOfStreamPayload } from "../../../../packages/shared/src/protocol/stream-workspace-checkout";
import { turnErrorKind } from "../../../../packages/shared/src/protocol/turn-error";
import type { OarStreamRecord } from "../api/types";
import { type ToolIcon, type ToolId, toolEntry, toolIdOf } from "../i18n/tools";
import { type Data, FILE_TOOLS, type TraceItem, obj, pathOf, shortPath, str } from "./work-trace-types";

const MCP_BRAND_NAMES: Record<string, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  linear: "Linear",
  notion: "Notion",
  slack: "Slack",
  figma: "Figma",
  jira: "Jira",
  postgres: "Postgres",
  postgresql: "PostgreSQL",
  sqlite: "SQLite",
  mysql: "MySQL",
  supabase: "Supabase",
  sentry: "Sentry",
  vercel: "Vercel",
  cloudflare: "Cloudflare",
  mcp: "MCP",
  api: "API",
  url: "URL",
  id: "ID",
  pr: "PR",
  db: "DB",
  sql: "SQL",
  html: "HTML",
  json: "JSON",
  css: "CSS",
};

export function formatMcpServer(raw: string): string {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  if (!spaced) return raw;
  return spaced
    .split(/\s+/)
    .map((word) => {
      const lower = word.toLowerCase();
      return MCP_BRAND_NAMES[lower] ?? `${lower[0]!.toUpperCase()}${lower.slice(1)}`;
    })
    .join(" ");
}

export function toolNameInApp(server: string, tool: string): string {
  const app = server.split(/[_-]+/).filter(Boolean).join("_").toLowerCase();
  const start = tool.slice(0, app.length + 1).replace(/-/g, "_").toLowerCase();
  return app && start === `${app}_` ? tool.slice(app.length + 1) || tool : tool;
}

export function parseExternalMcpName(name: string): { server: string; tool: string } | null {
  const trimmed = name.trim();
  const connector = parseConnectorToolName(trimmed);
  if (connector) {
    return { server: connector.slug, tool: connector.tool };
  }
  const mcpMatch = /^mcp__(.+?)__(.+)$/i.exec(trimmed);
  if (mcpMatch && mcpMatch[1]!.toLowerCase() !== "cairn") {
    return { server: mcpMatch[1]!, tool: mcpMatch[2]! };
  }
  const legacyConnector = /^connector__(.+?)__(.+)$/i.exec(trimmed);
  if (legacyConnector) {
    return { server: legacyConnector[1]!, tool: legacyConnector[2]! };
  }
  return null;
}

export interface DescribedTool {
  tool?: ToolId;
  title: string;
  icon: ToolIcon;
}

export function describeMcpTool(server: string, toolName: string): DescribedTool {
  return { title: `${formatMcpServer(server)} · ${toolNameInApp(server, toolName)}`, icon: "plug" };
}

export function describeTool(name: string, input?: Record<string, unknown>): DescribedTool {
  const trimmed = name.trim().replace(/^mcp__cairn__/i, "");
  const external = parseExternalMcpName(trimmed);
  if (external) return describeMcpTool(external.server, external.tool);
  const tool = trimmed ? toolIdOf(trimmed, input) : "unnamed";
  if (tool) return { tool, title: toolEntry(tool).en, icon: toolEntry(tool).icon };
  return { title: trimmed, icon: trimmed.startsWith("git") ? "git-branch" : "plug" };
}

export function stepMark(step: Pick<DescribedTool, "tool" | "icon">): ToolIcon | null {
  const marked = step.tool ? toolEntry(step.tool).changesSomething : step.icon === "plug";
  return marked ? step.icon : null;
}

export function taskCheckoutBranch(records: OarStreamRecord[]): string | null {
  let fallback: string | null = null;
  for (const rec of records) {
    if (rec.kind !== "tool") continue;
    const checkout = workspaceCheckoutOfStreamPayload(rec.payload);
    if (checkout?.status === "ok" && checkout.branch.trim()) return checkout.branch.trim();
    if (!fallback) {
      const receipt = gitReceiptOfStreamPayload(rec.payload);
      const branch = receipt?.branch?.trim();
      if (branch) fallback = branch;
    }
  }
  return fallback;
}

export function taskReceiptChangedFiles(records: readonly OarStreamRecord[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string) => {
    const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };
  for (const rec of records) {
    if (rec.kind !== "tool") continue;
    const receipt = gitReceiptOfStreamPayload(rec.payload);
    if (!receipt) continue;
    for (const file of receipt.files) push(file);
    for (const extra of receipt.additionalReceipts ?? []) {
      for (const file of extra.files) push(file);
    }
  }
  return out;
}

function diffChunkLines(before: string, after: string): string[] {
  if (before === after) return [];
  const oldLines = before ? before.split("\n") : [];
  const newLines = after ? after.split("\n") : [];
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    start++;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const out: string[] = [];
  for (let i = start; i < oldEnd; i++) out.push(`- ${oldLines[i]}`);
  for (let i = start; i < newEnd; i++) out.push(`+ ${newLines[i]}`);
  return out;
}

export function formatFileInput(tool: ToolId | undefined, a: Data): string | undefined {
  const path = pathOf(a);
  const rawEdits = a.Edits ?? a.edits ?? a.ReplacementChunks ?? a.replacement_chunks ?? a.chunks;
  const editItems = Array.isArray(rawEdits) ? rawEdits.map(obj) : [];
  if (
    !(path || a.Content || a.content || a.CodeContent || editItems.length > 0) ||
    !FILE_TOOLS.includes(tool)
  ) {
    return undefined;
  }
  const chunks: string[] = [];
  if (editItems.length > 0) {
    for (const item of editItems) {
      const before = str(item.old_string, item.oldText, item.Target, item.TargetContent);
      const after = str(item.new_string, item.newText, item.Replacement, item.ReplacementContent);
      chunks.push(...diffChunkLines(before, after));
    }
  } else {
    const before = str(a.old_string, a.oldText, a.Target, a.TargetContent);
    const after = str(a.new_string, a.newText, a.Replacement, a.ReplacementContent);
    chunks.push(...diffChunkLines(before, after));
  }
  const written = str(a.content, a.CodeContent, a.Content);
  return [
    ...(path ? [shortPath(path)] : []),
    ...chunks,
    ...(written ? [written] : []),
  ].join("\n");
}

export function isSystemContinuationPromptRecord(payload: Data, text: string): boolean {
  const origin = obj(payload.origin);
  if (origin.kind === "automation") {
    const source = str(origin.source);
    if (source === "quota-switched" || source === "quota-resumed" || source === "compaction") {
      return true;
    }
  }
  const trimmed = text.trim();
  return (
    trimmed.startsWith("You are resuming an existing task in this exact workspace.") ||
    trimmed === "Continue on the newly selected account."
  );
}

export function isQuotaErrorPayload(p: Record<string, unknown>, rawMessage: string): boolean {
  const failureCode = str(p.failure, p.code);
  return turnErrorKind(rawMessage, failureCode || undefined) === "quota";
}

export function traceItemOfLifecycleNotice(
  rec: OarStreamRecord,
  p: Data,
  key: string,
  out: TraceItem[],
): TraceItem | null {
  if (p.event === ACCOUNT_SWITCH_EVENT && p.state === "switched") {
    const parsed = accountSwitchRecordSchema.safeParse(p);
    if (!parsed.success) return null;
    let mergedReason = parsed.data.limitReason;
    const tail = out.at(-1);
    if (
      tail?.kind === "error" &&
      tail.key.startsWith(`${rec.sessionId}-`) &&
      (tail.errorInfo?.failure === "quota" || isQuotaOrRateLimitError(tail.errorInfo ?? { message: tail.text }))
    ) {
      if (!mergedReason && tail.errorInfo?.rawMessage) mergedReason = tail.errorInfo.rawMessage;
      out.pop();
    }
    return {
      key,
      at: rec.at,
      kind: "account_switch",
      text: "",
      accountSwitch: {
        vendor: parsed.data.vendor,
        fromAccountId: parsed.data.fromAccountId,
        ...(parsed.data.toAccountId ? { toAccountId: parsed.data.toAccountId } : {}),
        ...(parsed.data.fromLabel ? { fromLabel: parsed.data.fromLabel } : {}),
        ...(parsed.data.toLabel ? { toLabel: parsed.data.toLabel } : {}),
        ...(parsed.data.machineName ? { machineName: parsed.data.machineName } : {}),
        automatic: parsed.data.automatic,
        ...(parsed.data.summary ? { summary: parsed.data.summary } : {}),
        ...(parsed.data.limitedModel ? { limitedModel: parsed.data.limitedModel } : {}),
        ...(mergedReason ? { limitReason: mergedReason } : {}),
      },
    };
  }
  if (p.event === WORKER_COMPACTION_EVENT || p.event === "compaction_update") {
    const summaryText = typeof p.summary === "string" && p.summary.trim() ? p.summary.trim() : undefined;
    const reason =
      typeof p.reason === "string" && p.reason.trim()
        ? p.reason.trim()
        : typeof p.trigger === "string" && p.trigger.trim()
          ? p.trigger.trim()
          : undefined;
    return {
      key,
      at: rec.at,
      kind: "compaction",
      text: "",
      compaction: {
        kind: "compaction",
        firstKept: "",
        entries:
          typeof p.entries === "number" && Number.isFinite(p.entries)
            ? Math.max(0, Math.trunc(p.entries))
            : 0,
        boundaryAt: rec.at,
        ...(reason ? { reason } : {}),
        ...(summaryText ? { summaryText } : {}),
      },
    };
  }
  return null;
}
