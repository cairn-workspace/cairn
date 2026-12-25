import { cairnTool } from "./tool-words";

export type WorkStepIcon =
  | "terminal"
  | "file"
  | "search"
  | "git-branch"
  | "plug"
  | "message"
  | "globe"
  | "sparkles"
  | "lightbulb";

export function describeTool(name: string): [string, WorkStepIcon] {
  switch (name.toLowerCase()) {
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
    case "request_approval":
      return ["Request Approval", "message"];
    case "toolsearch":
    case "tool_search":
    case "mcp_search_tools":
    case "查找合适的工具":
      return ["Find Tools", "search"];
    case "call_helper":
      return ["Call Helper", "git-branch"];
    case "wait_helpers":
      return ["Wait for Helpers", "git-branch"];
    default:
      return [name || "Tool", cairnTool(name)?.icon ?? (name.startsWith("git") ? "git-branch" : "plug")];
  }
}
