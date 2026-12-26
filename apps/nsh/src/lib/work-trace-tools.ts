import { parseConnectorToolName } from "../../../../packages/shared/src/records/mcp-connector";
import { gitReceiptOfStreamPayload } from "../../../../packages/shared/src/records/stream";
import type { OarStreamRecord } from "../api/types";

export type WorkStepIcon =
  | "terminal"
  | "file"
  | "search"
  | "git-branch"
  | "plug"
  | "message"
  | "globe"
  | "sparkles";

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

export function describeTool(name: string): [string, WorkStepIcon] {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("mcp__cairn__")) {
    return describeTool(trimmed.slice("mcp__cairn__".length));
  }
  const external = parseExternalMcpName(trimmed);
  if (external) {
    return describeMcpTool(external.server, external.tool);
  }
  switch (lower) {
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
    case "request_project_code":
      return ["Request Code", "message"];
    case "request_approval":
      return ["Request Approval", "message"];
    case "inspect_task":
      return ["Inspect Task", "git-branch"];
    case "list_tasks":
    case "list_todos":
      return ["List Tasks", "git-branch"];
    case "toolsearch":
    case "tool_search":
    case "mcp_search_tools":
      return ["Find Tools", "search"];
    case "search_history":
      return ["Search History", "search"];
    case "read_history":
      return ["Read History", "search"];
    case "find_thread":
      return ["Find Conversation", "search"];
    case "read_thread":
      return ["Read Conversation", "search"];
    case "steer_task":
      return ["Steer Task", "git-branch"];
    case "ship_task":
      return ["Ship Task", "git-branch"];
    case "stop_task":
      return ["Stop Task", "git-branch"];
    case "list_models":
      return ["List Models", "sparkles"];
    case "list_machines":
      return ["List Computers", "terminal"];
    case "get_runtime_info":
      return ["Check Environment", "terminal"];
    case "automations":
      return ["Set Automations", "git-branch"];
    case "send_later":
      return ["Send Later", "message"];
    case "subscribe_pr":
      return ["Watch Pull Request", "git-branch"];
    case "watch_url":
      return ["Watch Web Page", "globe"];
    case "unwatch_url":
      return ["Stop Watching Web Page", "globe"];
    case "read_attachment":
      return ["Read Attachment", "file"];
    case "unarchive_tasks":
      return ["Restore Tasks", "git-branch"];
    case "archive_tasks":
      return ["Archive Tasks", "git-branch"];
    case "memory_search":
      return ["Search Memory", "search"];
    case "memory_write":
    case "save_memory":
      return ["Remembered", "sparkles"];
    case "attach_file":
      return ["Attach File", "file"];
    case "dispatch_task":
      return ["Dispatch Worker", "git-branch"];
    case "query_result":
      return ["Read Result", "search"];
    case "create_project":
      return ["Create Project", "git-branch"];
    case "update_project":
      return ["Update Project", "git-branch"];
    case "call_helper":
      return ["Call Helper", "git-branch"];
    case "wait_helpers":
      return ["Wait for Helpers", "git-branch"];
    default:
      return [name || "Tool", name.startsWith("git") ? "git-branch" : "plug"];
  }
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
