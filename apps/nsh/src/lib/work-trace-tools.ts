import { parseConnectorToolName } from "../../../../packages/shared/src/records/mcp-connector";
import { gitReceiptOfStreamPayload } from "../../../../packages/shared/src/records/stream";
import type { OarStreamRecord } from "../api/types";
import { type AppLocale, type I18nKey, tFor } from "../i18n";

export type WorkStepIcon =
  | "terminal"
  | "file"
  | "search"
  | "git-branch"
  | "plug"
  | "message"
  | "globe"
  | "sparkles";

export type ToolId =
  | "run-command"
  | "search"
  | "find-files"
  | "read"
  | "write"
  | "edit"
  | "open-web-page"
  | "search-web"
  | "ask-question"
  | "request-key"
  | "request-code"
  | "request-approval"
  | "inspect-task"
  | "list-tasks"
  | "find-tools"
  | "archive-tasks"
  | "search-memory"
  | "search-history"
  | "read-history"
  | "find-thread"
  | "read-thread"
  | "steer-task"
  | "ship-task"
  | "stop-task"
  | "list-models"
  | "list-machines"
  | "get-runtime-info"
  | "automations"
  | "send-later"
  | "subscribe-pr"
  | "watch-url"
  | "unwatch-url"
  | "read-attachment"
  | "unarchive-tasks"
  | "remembered"
  | "attach-file"
  | "dispatch-worker"
  | "read-result"
  | "create-project"
  | "update-project"
  | "call-helper"
  | "wait-helpers";

export interface ToolCatalogueEntry {
  readonly id: ToolId;
  readonly labelKey: I18nKey;
  readonly icon: WorkStepIcon;
  readonly mutates: boolean;
  readonly aliases: readonly string[];
}

export const TOOL_CATALOGUE: Readonly<Record<ToolId, ToolCatalogueEntry>> = {
  "run-command": {
    id: "run-command",
    labelKey: "trace.tool.runCommand",
    icon: "terminal",
    mutates: true,
    aliases: ["bash", "shell", "run_command", "exec_command"],
  },
  search: {
    id: "search",
    labelKey: "trace.tool.search",
    icon: "search",
    mutates: false,
    aliases: ["grep", "rg", "search", "grep_search", "codebase_search"],
  },
  "find-files": {
    id: "find-files",
    labelKey: "trace.tool.findFiles",
    icon: "search",
    mutates: false,
    aliases: ["glob", "find", "find_by_name", "list_dir", "ls"],
  },
  read: {
    id: "read",
    labelKey: "trace.tool.read",
    icon: "file",
    mutates: false,
    aliases: ["read", "read_file", "view_file", "read_repo_file"],
  },
  write: {
    id: "write",
    labelKey: "trace.tool.write",
    icon: "file",
    mutates: true,
    aliases: ["write", "write_file", "write_to_file", "create_file"],
  },
  edit: {
    id: "edit",
    labelKey: "trace.tool.edit",
    icon: "file",
    mutates: true,
    aliases: [
      "edit",
      "apply_patch",
      "edit_file",
      "multiedit",
      "multi_edit",
      "replace_file_content",
      "multi_replace_file_content",
    ],
  },
  "open-web-page": {
    id: "open-web-page",
    labelKey: "trace.tool.openWebPage",
    icon: "globe",
    mutates: false,
    aliases: ["webfetch", "web_fetch", "read_url_content"],
  },
  "search-web": {
    id: "search-web",
    labelKey: "trace.tool.searchWeb",
    icon: "globe",
    mutates: false,
    aliases: ["websearch", "web_search", "search_web"],
  },
  "ask-question": {
    id: "ask-question",
    labelKey: "trace.tool.askQuestion",
    icon: "message",
    mutates: false,
    aliases: ["ask_user", "askuserquestion"],
  },
  "request-key": {
    id: "request-key",
    labelKey: "trace.tool.requestKey",
    icon: "message",
    mutates: false,
    aliases: ["request_secret"],
  },
  "request-code": {
    id: "request-code",
    labelKey: "trace.tool.requestCode",
    icon: "message",
    mutates: false,
    aliases: ["request_project_code"],
  },
  "request-approval": {
    id: "request-approval",
    labelKey: "trace.tool.requestApproval",
    icon: "message",
    mutates: false,
    aliases: ["request_approval"],
  },
  "inspect-task": {
    id: "inspect-task",
    labelKey: "trace.tool.inspectTask",
    icon: "git-branch",
    mutates: false,
    aliases: ["inspect_task"],
  },
  "list-tasks": {
    id: "list-tasks",
    labelKey: "trace.tool.listTasks",
    icon: "git-branch",
    mutates: false,
    aliases: ["list_tasks", "list_todos"],
  },
  "find-tools": {
    id: "find-tools",
    labelKey: "trace.tool.findTools",
    icon: "search",
    mutates: false,
    aliases: ["toolsearch", "tool_search", "mcp_search_tools"],
  },
  "archive-tasks": {
    id: "archive-tasks",
    labelKey: "trace.tool.archiveTasks",
    icon: "git-branch",
    mutates: true,
    aliases: ["archive_tasks"],
  },
  "search-memory": {
    id: "search-memory",
    labelKey: "trace.tool.searchMemory",
    icon: "search",
    mutates: false,
    aliases: ["memory_search"],
  },
  "search-history": {
    id: "search-history",
    labelKey: "trace.tool.searchHistory",
    icon: "search",
    mutates: false,
    aliases: ["search_history"],
  },
  "read-history": {
    id: "read-history",
    labelKey: "trace.tool.readHistory",
    icon: "search",
    mutates: false,
    aliases: ["read_history"],
  },
  "find-thread": {
    id: "find-thread",
    labelKey: "trace.tool.findThread",
    icon: "search",
    mutates: false,
    aliases: ["find_thread"],
  },
  "read-thread": {
    id: "read-thread",
    labelKey: "trace.tool.readThread",
    icon: "search",
    mutates: false,
    aliases: ["read_thread"],
  },
  "steer-task": {
    id: "steer-task",
    labelKey: "trace.tool.steerTask",
    icon: "git-branch",
    mutates: true,
    aliases: ["steer_task"],
  },
  "ship-task": {
    id: "ship-task",
    labelKey: "trace.tool.shipTask",
    icon: "git-branch",
    mutates: true,
    aliases: ["ship_task"],
  },
  "stop-task": {
    id: "stop-task",
    labelKey: "trace.tool.stopTask",
    icon: "git-branch",
    mutates: true,
    aliases: ["stop_task"],
  },
  "list-models": {
    id: "list-models",
    labelKey: "trace.tool.listModels",
    icon: "sparkles",
    mutates: false,
    aliases: ["list_models"],
  },
  "list-machines": {
    id: "list-machines",
    labelKey: "trace.tool.listMachines",
    icon: "terminal",
    mutates: false,
    aliases: ["list_machines"],
  },
  "get-runtime-info": {
    id: "get-runtime-info",
    labelKey: "trace.tool.getRuntimeInfo",
    icon: "terminal",
    mutates: false,
    aliases: ["get_runtime_info"],
  },
  automations: {
    id: "automations",
    labelKey: "trace.tool.automations",
    icon: "git-branch",
    mutates: true,
    aliases: ["automations"],
  },
  "send-later": {
    id: "send-later",
    labelKey: "trace.tool.sendLater",
    icon: "message",
    mutates: true,
    aliases: ["send_later"],
  },
  "subscribe-pr": {
    id: "subscribe-pr",
    labelKey: "trace.tool.subscribePr",
    icon: "git-branch",
    mutates: true,
    aliases: ["subscribe_pr"],
  },
  "watch-url": {
    id: "watch-url",
    labelKey: "trace.tool.watchUrl",
    icon: "globe",
    mutates: true,
    aliases: ["watch_url"],
  },
  "unwatch-url": {
    id: "unwatch-url",
    labelKey: "trace.tool.unwatchUrl",
    icon: "globe",
    mutates: true,
    aliases: ["unwatch_url"],
  },
  "read-attachment": {
    id: "read-attachment",
    labelKey: "trace.tool.readAttachment",
    icon: "file",
    mutates: false,
    aliases: ["read_attachment"],
  },
  "unarchive-tasks": {
    id: "unarchive-tasks",
    labelKey: "trace.tool.unarchiveTasks",
    icon: "git-branch",
    mutates: true,
    aliases: ["unarchive_tasks"],
  },
  remembered: {
    id: "remembered",
    labelKey: "trace.tool.remembered",
    icon: "sparkles",
    mutates: true,
    aliases: ["memory_write", "save_memory"],
  },
  "attach-file": {
    id: "attach-file",
    labelKey: "trace.tool.attachFile",
    icon: "file",
    mutates: true,
    aliases: ["attach_file"],
  },
  "dispatch-worker": {
    id: "dispatch-worker",
    labelKey: "trace.tool.dispatchWorker",
    icon: "git-branch",
    mutates: true,
    aliases: ["dispatch_task"],
  },
  "read-result": {
    id: "read-result",
    labelKey: "trace.tool.readResult",
    icon: "search",
    mutates: false,
    aliases: ["query_result"],
  },
  "create-project": {
    id: "create-project",
    labelKey: "trace.tool.createProject",
    icon: "git-branch",
    mutates: true,
    aliases: ["create_project"],
  },
  "update-project": {
    id: "update-project",
    labelKey: "trace.tool.updateProject",
    icon: "git-branch",
    mutates: true,
    aliases: ["update_project"],
  },
  "call-helper": {
    id: "call-helper",
    labelKey: "trace.tool.callHelper",
    icon: "git-branch",
    mutates: true,
    aliases: ["call_helper"],
  },
  "wait-helpers": {
    id: "wait-helpers",
    labelKey: "trace.tool.waitHelpers",
    icon: "git-branch",
    mutates: false,
    aliases: ["wait_helpers"],
  },
};

const ALIAS_TO_TOOL_ID = new Map<string, ToolId>();
const TITLE_TO_TOOL_ID = new Map<string, ToolId>();

for (const entry of Object.values(TOOL_CATALOGUE)) {
  for (const alias of entry.aliases) {
    ALIAS_TO_TOOL_ID.set(alias.toLowerCase(), entry.id);
  }
  TITLE_TO_TOOL_ID.set(tFor("en-US", entry.labelKey), entry.id);
  TITLE_TO_TOOL_ID.set(tFor("zh-CN", entry.labelKey), entry.id);
}

export function toolLabel(id: ToolId, locale: "zh" | "en"): string {
  const appLocale: AppLocale = locale === "en" ? "en-US" : "zh-CN";
  return tFor(appLocale, TOOL_CATALOGUE[id].labelKey);
}

export function toolIdByTitle(title: string): ToolId | undefined {
  return TITLE_TO_TOOL_ID.get(title);
}

export function lookupTool(name: string): ToolCatalogueEntry | null {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  const normalized = lower.startsWith("mcp__cairn__")
    ? lower.slice("mcp__cairn__".length)
    : lower;
  const id = ALIAS_TO_TOOL_ID.get(normalized);
  return id ? TOOL_CATALOGUE[id] : null;
}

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

export function describeMcpTool(server: string, toolName: string): [string, WorkStepIcon] {
  return [`${formatMcpServer(server)} · ${toolName}`, "plug"];
}

export function resolveTool(name: string): { toolId?: ToolId; title: string; icon: WorkStepIcon } {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("mcp__cairn__")) {
    return resolveTool(trimmed.slice("mcp__cairn__".length));
  }
  const external = parseExternalMcpName(trimmed);
  if (external) {
    const [title, icon] = describeMcpTool(external.server, external.tool);
    return { title, icon };
  }
  const entry = lookupTool(trimmed);
  if (entry) {
    return { toolId: entry.id, title: toolLabel(entry.id, "en"), icon: entry.icon };
  }
  return {
    title: name || tFor("en-US", "trace.tool.fallback"),
    icon: name.startsWith("git") ? "git-branch" : "plug",
  };
}

export function describeTool(name: string): [string, WorkStepIcon] {
  const resolved = resolveTool(name);
  return [resolved.title, resolved.icon];
}

const CHANGES_SOMETHING = new Set([
  "Write",
  "Edit",
  "Attach File",
  "Dispatch Worker",
  "Steer Task",
  "Ship Task",
  "Stop Task",
  "Archive Tasks",
  "Restore Tasks",
  "Create Project",
  "Update Project",
  "Set Automations",
  "Send Later",
]);

export function stepMark(step: { title: string; icon: WorkStepIcon }): WorkStepIcon | null {
  return step.icon === "plug" || CHANGES_SOMETHING.has(step.title) ? step.icon : null;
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
