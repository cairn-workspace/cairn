import { parseConnectorToolName } from "../../../../packages/shared/src/tools/mcp-connector";
import { gitReceiptOfStreamPayload } from "../../../../packages/shared/src/protocol/stream";
import { workspaceCheckoutOfStreamPayload } from "../../../../packages/shared/src/protocol/stream-workspace-checkout";
import type { OarStreamRecord } from "../api/types";
import { type ToolIcon, type ToolId, toolEntry, toolIdOf } from "../i18n/tools";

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
