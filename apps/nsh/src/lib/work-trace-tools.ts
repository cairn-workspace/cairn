import { parseConnectorToolName } from "../../../../packages/shared/src/records/mcp-connector";
import { gitReceiptOfStreamPayload } from "../../../../packages/shared/src/records/stream";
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

const wordsOf = (raw: string): string[] =>
  raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_.-]+/)
    .filter(Boolean);

export function readableAppTool(server: string, tool: string): string {
  const app = wordsOf(server).map((word) => word.toLowerCase());
  const all = wordsOf(tool).map((word) => word.toLowerCase());
  const words = all.length > app.length && app.every((word, i) => all[i] === word) ? all.slice(app.length) : all;
  if (words.length === 0) return tool;
  const [first, ...rest] = words.map((word) => MCP_BRAND_NAMES[word] ?? word);
  return [`${first![0]!.toUpperCase()}${first!.slice(1)}`, ...rest].join(" ");
}

export function formatMcpServer(raw: string): string {
  const words = wordsOf(raw);
  if (words.length === 0) return raw;
  return words
    .map((word) => {
      const lower = word.toLowerCase();
      return MCP_BRAND_NAMES[lower] ?? `${lower[0]!.toUpperCase()}${lower.slice(1)}`;
    })
    .join(" ");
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
  return { title: `${formatMcpServer(server)} · ${readableAppTool(server, toolName)}`, icon: "plug" };
}

export function describeTool(name: string): DescribedTool {
  const trimmed = name.trim().replace(/^mcp__cairn__/i, "");
  const external = parseExternalMcpName(trimmed);
  if (external) return describeMcpTool(external.server, external.tool);
  const tool = trimmed ? toolIdOf(trimmed) : "unnamed";
  if (tool) return { tool, title: toolEntry(tool).en, icon: toolEntry(tool).icon };
  return { title: trimmed, icon: trimmed.startsWith("git") ? "git-branch" : "plug" };
}

export function stepMark(step: Pick<DescribedTool, "tool" | "icon">): ToolIcon | null {
  const marked = step.tool ? toolEntry(step.tool).changesSomething : step.icon === "plug";
  return marked ? step.icon : null;
}

export function taskCheckoutBranch(records: OarStreamRecord[]): string | null {
  for (const rec of records) {
    if (rec.kind !== "tool") continue;
    const receipt = gitReceiptOfStreamPayload(rec.payload);
    const branch = receipt?.branch?.trim();
    if (branch) return branch;
  }
  return null;
}
