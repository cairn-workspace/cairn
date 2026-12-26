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

export function describeTool(name: string): [string, WorkStepIcon] {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("mcp__cairn__")) {
    return describeTool(trimmed.slice("mcp__cairn__".length));
  }
  const mcpMatch = /^(?:mcp|connector)__([^_][^]*?)__(.+)$/i.exec(trimmed);
  if (mcpMatch) {
    return [`${mcpMatch[1]} · ${mcpMatch[2]}`, "plug"];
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
