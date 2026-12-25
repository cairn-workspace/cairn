import type { CairnProject, CairnTodo } from "../api/types";
import type { SearchMessageHit } from "../../../../packages/shared/src/protocol/search";
import { formatMessageTime, phaseLabel, phaseTone } from "./format";
import { taskStanding, taskTone } from "./task-standing";

export type SearchScope = "all" | "tasks" | "projects" | "messages" | "actions";

export const SEARCH_SCOPES: readonly { id: SearchScope; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "tasks", label: "任务" },
  { id: "projects", label: "项目" },
  { id: "messages", label: "消息" },
  { id: "actions", label: "操作" },
];

export type SearchTarget =
  | { kind: "coordinator" }
  | { kind: "project"; projectId: string }
  | { kind: "task"; todoId: string; projectId: string | null }
  | { kind: "message"; threadId: string; messageId: string; query: string }
  | { kind: "action"; actionId: string }
  | { kind: "tab"; tabId: string };

export interface SearchItem {
  id: string;
  label: string;
  group: string;
  detail: string;
  shortcut?: string;
  icon: string;
  projectIcon?: string;
  projectColor?: string | null;
  model?: string;
  tone?: "running" | "waiting" | "error" | "done";
  keywords: string[];
  target: SearchTarget;
}

export interface SearchAction {
  id: string;
  section: ActionSection;
  label: string;
  icon: string;
  shortcut?: string;
  keywords: string[];
  devOnly?: boolean;
}

type ActionSection = "reply" | "edit" | "task" | "create" | "window" | "go" | "app";

const ACTION_GROUPS: Record<ActionSection, string> = {
  reply: "复制",
  edit: "输入",
  task: "任务",
  create: "新建",
  window: "窗口",
  go: "打开",
  app: "应用",
};
const ACTION_GROUP = "操作：";

export const isActionGroup = (group: string) => group.startsWith(ACTION_GROUP);

export const CONVERSATION_ACTIONS: readonly (SearchAction & { taskOnly?: boolean })[] = [
  { id: "copy-reply", section: "reply", label: "复制最新回复", icon: "copy", shortcut: "mod+shift+c", keywords: ["copy", "reply", "response"] },
  { id: "copy-conversation", section: "reply", label: "复制整段对话", icon: "copy", keywords: ["copy", "thread", "conversation"] },
  { id: "copy-link", section: "reply", label: "复制链接", icon: "link", keywords: ["copy", "link", "url", "share"] },
  { id: "add-files", section: "edit", label: "添加文件…", icon: "plus", shortcut: "mod+shift+k", keywords: ["file", "attach"] },
  { id: "model", section: "edit", label: "切换模型与推理强度…", icon: "box", shortcut: "mod+shift+m", keywords: ["model", "effort"] },
  { id: "voice", section: "edit", label: "语音输入", icon: "microphone", shortcut: "mod+shift+d", keywords: ["voice", "dictate", "speech", "microphone"] },
  { id: "find", section: "edit", label: "在对话中查找…", icon: "search", shortcut: "mod+f", keywords: ["find", "search"] },
  { id: "rename", section: "task", label: "重命名任务…", icon: "compose", shortcut: "mod+alt+r", keywords: ["rename", "title"], taskOnly: true },
  { id: "mark-done", section: "task", label: "停止并完成任务", icon: "check-circle", keywords: ["done", "finish", "stop"], taskOnly: true },
  { id: "archive", section: "task", label: "归档任务", icon: "box", keywords: ["archive"], taskOnly: true },
];

export const SEARCH_ACTIONS: readonly SearchAction[] = [
  { id: "new", section: "create", label: "新对话", icon: "compose", shortcut: "mod+n", keywords: ["new", "chat"] },
  { id: "new-project", section: "create", label: "新建项目…", icon: "folder", keywords: ["new", "project"] },
  { id: "new-tab", section: "create", label: "新标签页", icon: "plus", shortcut: "mod+t", keywords: ["tab", "new"] },
  { id: "restore-tab", section: "create", label: "重新打开关掉的标签页", icon: "refresh", shortcut: "mod+shift+t", keywords: ["tab", "reopen"] },
  { id: "toggle-sidebar", section: "window", label: "显示或隐藏侧边栏", icon: "sidebar-left", shortcut: "mod+\\", keywords: ["sidebar"] },
  { id: "toggle-panel", section: "window", label: "显示或隐藏右侧面板", icon: "panel-right", shortcut: "mod+.", keywords: ["panel", "right"] },
  { id: "previous-task", section: "window", label: "上一个任务", icon: "chevron-up", shortcut: "mod+alt+up", keywords: ["previous", "task"] },
  { id: "next-task", section: "window", label: "下一个任务", icon: "chevron-down", shortcut: "mod+alt+down", keywords: ["next", "task"] },
  { id: "back", section: "window", label: "后退", icon: "back", shortcut: "mod+[", keywords: ["back"] },
  { id: "forward", section: "window", label: "前进", icon: "forward", shortcut: "mod+]", keywords: ["forward"] },
  { id: "tasks", section: "go", label: "打开任务面板", icon: "list-checks", shortcut: "mod+alt+shift+t", keywords: ["tasks"] },
  { id: "outputs", section: "go", label: "打开成果", icon: "file-text", shortcut: "mod+alt+shift+o", keywords: ["outputs", "files"] },
  { id: "terminal", section: "go", label: "打开终端", icon: "terminal", shortcut: "ctrl+shift+`", keywords: ["terminal", "shell"] },
  { id: "computers", section: "go", label: "打开远程桌面与浏览器", icon: "monitor", shortcut: "mod+alt+shift+c", keywords: ["computer", "browser", "desktop"] },
  { id: "memory", section: "go", label: "打开记忆", icon: "layers", shortcut: "mod+alt+shift+m", keywords: ["memory"] },
  { id: "usage", section: "app", label: "查看用量", icon: "bar-chart", keywords: ["usage", "quota"] },
  { id: "settings", section: "app", label: "打开设置", icon: "settings", shortcut: "mod+,", keywords: ["settings", "preferences"] },
  { id: "git-settings", section: "app", label: "打开 Git 与 AutoFix 设置", icon: "git-branch", keywords: ["git", "autofix", "pr", "branch", "repo"] },
  { id: "docs", section: "app", label: "打开使用文档", icon: "book-open", keywords: ["docs", "documentation", "manual", "guide", "help", "文档", "手册"] },
  { id: "shortcuts", section: "app", label: "查看快捷键", icon: "keyboard", shortcut: "mod+/", keywords: ["shortcuts", "keys"] },
  { id: "onboarding", section: "app", label: "重新体验引导流程", icon: "sparkles", keywords: ["onboarding", "guide"], devOnly: true },
];

const RECENT_LIMIT = 6;
const WAITING_GROUP = "等你处理";

function lastActive(todo: CairnTodo): number {
  const at = todo.lastRunAt ? new Date(todo.lastRunAt).getTime() : 0;
  return Number.isFinite(at) ? at : 0;
}

function needsOwner(todo: CairnTodo): boolean {
  return todo.section === "needs_input" || (!todo.section && phaseTone(todo.phase) === "waiting");
}

export function nextScope(scope: SearchScope, by: 1 | -1): SearchScope {
  const at = SEARCH_SCOPES.findIndex((s) => s.id === scope);
  return SEARCH_SCOPES[(at + by + SEARCH_SCOPES.length) % SEARCH_SCOPES.length]!.id;
}

export function buildSearchItems(input: {
  todos: readonly CairnTodo[];
  projects: readonly CairnProject[];
  scope: SearchScope;
  searching: boolean;
  inTask: boolean;
  includeDevActions?: boolean;
  found?: { query: string; messages: readonly SearchMessageHit[] };
}): SearchItem[] {
  const projectMap = new Map(input.projects.map((p) => [p.id, p]));
  const byRecency = [...input.todos].sort((a, b) => lastActive(b) - lastActive(a));

  const task = (todo: CairnTodo, group: string): SearchItem => {
    const project = todo.projectId ? projectMap.get(todo.projectId) : undefined;
    const projectName = project?.name ?? "";
    const status = taskStanding(todo);
    const labelOfPhase = phaseLabel(todo.phase);
    const told = status
      .split(" · ")
      .filter((part) => !(part === "运行中" || (group === WAITING_GROUP && part === labelOfPhase)));
    const modelId = todo.execution?.modelId?.trim();
    const shortModel = modelId ? modelId.split("/").pop() ?? modelId : undefined;
    return {
      id: `task:${todo.id}`,
      label: todo.title,
      group,
      detail: [projectName, ...told].filter(Boolean).join(" · "),
      icon: "",
      projectIcon: project?.icon ?? undefined,
      projectColor: project?.color ?? null,
      model: shortModel,
      tone: taskTone(todo),
      keywords: [projectName, status, shortModel ?? "", todo.seqNum != null ? `#${todo.seqNum}` : ""].filter(Boolean),
      target: { kind: "task", todoId: todo.id, projectId: todo.projectId ?? null },
    };
  };

  const waiting = byRecency.filter(needsOwner).map((t) => task(t, WAITING_GROUP));
  const others = byRecency.filter((t) => !needsOwner(t));
  const showAllTasks = input.searching || input.scope === "tasks";
  const rest = (showAllTasks ? others : others.slice(0, RECENT_LIMIT)).map((t) =>
    task(t, showAllTasks ? "任务" : "最近"),
  );

  const projects: SearchItem[] = [
    {
      id: "coordinator",
      label: "Coordinator",
      group: "项目",
      detail: "主会话",
      icon: "cairn",
      keywords: ["总管", "主会话"],
      target: { kind: "coordinator" },
    },
    ...input.projects.map(
      (p): SearchItem => ({
        id: `project:${p.id}`,
        label: p.name,
        group: "项目",
        detail: "",
        icon: p.icon ?? "folder",
        projectIcon: p.icon ?? undefined,
        projectColor: p.color ?? null,
        keywords: ["项目"],
        target: { kind: "project", projectId: p.id },
      }),
    ),
  ];

  const action = (a: SearchAction): SearchItem => ({
    id: `action:${a.id}`,
    label: a.label,
    group: `${ACTION_GROUP}${ACTION_GROUPS[a.section]}`,
    detail: "",
    shortcut: a.shortcut,
    icon: a.icon,
    keywords: a.keywords,
    target: { kind: "action", actionId: a.id },
  });
  const here = CONVERSATION_ACTIONS.filter((a) => input.inTask || !a.taskOnly).map(action);
  const general = SEARCH_ACTIONS.filter((a) => input.includeDevActions || !a.devOnly).map(action);

  const { query = "", messages: hits = [] } = input.found ?? {};
  const messages = hits.map(
    (hit): SearchItem => ({
      id: `message:${hit.id}`,
      label: hit.snippet,
      group: "消息",
      detail: `${hit.projectName ?? "Coordinator"} · ${formatMessageTime(hit.createdAt)}`,
      icon: "message",
      keywords: [query],
      target: { kind: "message", threadId: hit.threadId, messageId: hit.id, query },
    }),
  );

  if (input.scope === "messages") return messages;
  if (input.scope === "tasks") return [...waiting, ...rest];
  if (input.scope === "projects") return projects;
  if (input.scope === "actions") return [...here, ...general];
  return input.searching ? [...waiting, ...rest, ...projects, ...messages, ...here, ...general] : [...here, ...waiting, ...rest, ...general];
}
