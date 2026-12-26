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
    case "search_history":
      return ["Search History", "search"];
    case "read_history":
      return ["Read History", "search"];
    case "find_thread":
      return ["Find Thread", "search"];
    case "read_thread":
      return ["Read Thread", "message"];
    case "channel_messages":
      return ["Read Channel", "message"];
    case "inspect_run":
      return ["Inspect Run", "search"];
    case "read_attachment":
      return ["Read Attachment", "file"];
    case "cairn_docs_search":
      return ["Search Docs", "search"];
    case "list_models":
      return ["List Models", "search"];
    case "models":
      return ["List Models", "search"];
    case "list_machines":
      return ["List Machines", "search"];
    case "machines":
      return ["List Machines", "search"];
    case "get_runtime_info":
      return ["Check Runtime", "search"];
    case "steer_task":
      return ["Steer Task", "git-branch"];
    case "ship_task":
      return ["Ship Task", "git-branch"];
    case "stop_task":
      return ["Stop Task", "git-branch"];
    case "update_todo":
      return ["Update Task", "git-branch"];
    case "move_task":
      return ["Move Task", "git-branch"];
    case "delete_tasks":
      return ["Delete Tasks", "git-branch"];
    case "unarchive_tasks":
      return ["Restore Tasks", "git-branch"];
    case "complete_todos":
      return ["Complete Tasks", "git-branch"];
    case "connect_repo":
      return ["Connect Repo", "git-branch"];
    case "create_skill":
      return ["Create Skill", "sparkles"];
    case "update_skill":
      return ["Update Skill", "sparkles"];
    case "set_secret":
      return ["Save Key", "message"];
    case "delete_secrets":
      return ["Delete Keys", "message"];
    case "cancel_builds":
      return ["Cancel Builds", "git-branch"];
    case "merge_builds":
      return ["Merge Builds", "git-branch"];
    case "notify_user":
      return ["Notify User", "message"];
    case "watch_todos":
      return ["Watch Tasks", "git-branch"];
    case "unwatch_todos":
      return ["Unwatch Tasks", "git-branch"];
    case "open_thread":
      return ["Open Thread", "message"];
    case "message_thread":
      return ["Message Thread", "message"];
    case "stop_thread":
      return ["Stop Thread", "message"];
    case "answer_question":
      return ["Answer Question", "message"];
    case "set_task_meta":
      return ["Update Task Details", "git-branch"];
    case "show_diff":
      return ["Show Diff", "file"];
    case "show_chart":
      return ["Show Chart", "sparkles"];
    case "suggest_replies":
      return ["Suggest Replies", "message"];
    case "subagent":
      return ["Subagent", "git-branch"];
    case "browser_navigate":
      return ["Open Web Page", "globe"];
    case "browser_snapshot":
      return ["Inspect Page", "globe"];
    case "browser_act":
      return ["Use Browser", "globe"];
    case "user_computer_browser":
      return ["Use Browser", "globe"];
    case "request_takeover":
      return ["Request Takeover", "message"];
    case "computer_observe":
      return ["Inspect Screen", "search"];
    case "desktop_snapshot":
      return ["Inspect Screen", "search"];
    case "user_computer_observe":
      return ["Inspect Screen", "search"];
    case "computer_act":
      return ["Control Computer", "terminal"];
    case "desktop_act":
      return ["Control Computer", "terminal"];
    case "user_computer_act":
      return ["Control Computer", "terminal"];
    case "user_computer_shell":
      return ["Run Command", "terminal"];
    case "send_later":
      return ["Schedule Message", "message"];
    case "subscribe_pr":
      return ["Watch PR", "git-branch"];
    case "watch_url":
      return ["Watch URL", "globe"];
    case "unwatch_url":
      return ["Unwatch URL", "globe"];
    case "offer_app":
      return ["Suggest App", "plug"];
    case "automations":
      return ["Check Automations", "search"];
    case "projects":
      return ["List Projects", "search"];
    case "todos":
      return ["List Tasks", "git-branch"];
    case "settings":
      return ["Check Settings", "search"];
    case "skills":
      return ["List Skills", "search"];
    case "secrets":
      return ["List Keys", "search"];
    case "mcp_servers":
      return ["List Apps", "plug"];
    case "docs":
      return ["Read Docs", "file"];
    case "usage":
      return ["Check Usage", "search"];
    case "issues":
      return ["List Issues", "git-branch"];
    case "pull_requests":
      return ["List Pull Requests", "git-branch"];
    case "workflow_runs":
      return ["Check Builds", "git-branch"];
    case "conversation":
      return ["Read Conversation", "message"];
    case "threads":
      return ["List Threads", "message"];
    case "needs_you":
      return ["Check Pending Items", "message"];
    default:
      return [name || "Tool", name.startsWith("git") ? "git-branch" : "plug"];
  }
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
