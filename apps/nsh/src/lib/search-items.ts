import type { CairnProject, CairnTodo } from "../api/types";
import { phaseLabel, phaseTone } from "./format";

export type SearchScope = "all" | "tasks" | "projects" | "actions";

export const SEARCH_SCOPES: readonly { id: SearchScope; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "tasks", label: "任务" },
  { id: "projects", label: "项目" },
  { id: "actions", label: "操作" },
];

export type SearchTarget =
  | { kind: "coordinator" }
  | { kind: "project"; projectId: string }
  | { kind: "task"; todoId: string; projectId: string | null }
  | { kind: "action"; actionId: string }
  | { kind: "tab"; tabId: string };

export interface SearchItem {
  id: string;
  label: string;
  group: string;
  detail: string;
  shortcut?: string;
  icon: string;
  tone?: "running" | "waiting" | "error" | "done";
  keywords: string[];
  target: SearchTarget;
}

export interface SearchAction {
  id: string;
  label: string;
  icon: string;
  shortcut?: string;
  keywords: string[];
}

export const SEARCH_ACTIONS: readonly SearchAction[] = [
  { id: "new", label: "新对话", icon: "plus", shortcut: "mod+n", keywords: ["new", "chat"] },
  { id: "terminal", label: "打开终端", icon: "terminal", shortcut: "ctrl+shift+`", keywords: ["terminal", "shell"] },
  { id: "computers", label: "打开远程桌面与浏览器", icon: "monitor", keywords: ["computer", "browser", "desktop"] },
  { id: "memory", label: "打开记忆", icon: "layers", keywords: ["memory"] },
  { id: "settings", label: "打开设置", icon: "settings", shortcut: "mod+,", keywords: ["settings", "preferences"] },
  { id: "git-settings", label: "打开 Git 与 AutoFix 设置", icon: "git-branch", keywords: ["git", "autofix", "pr", "branch", "repo"] },
  { id: "onboarding", label: "重新体验引导流程", icon: "sparkles", shortcut: "mod+shift+g", keywords: ["onboarding", "guide"] },
];

const RECENT_LIMIT = 6;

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
}): SearchItem[] {
  const projectName = new Map(input.projects.map((p) => [p.id, p.name]));
  const byRecency = [...input.todos].sort((a, b) => lastActive(b) - lastActive(a));

  const task = (todo: CairnTodo, group: string): SearchItem => {
    const project = (todo.projectId && projectName.get(todo.projectId)) || "";
    const status = phaseLabel(todo.phase);
    return {
      id: `task:${todo.id}`,
      label: todo.title,
      group,
      detail: project ? `${project} · ${status}` : status,
      icon: "",
      tone: phaseTone(todo.phase),
      keywords: [project, status, todo.seqNum != null ? `#${todo.seqNum}` : ""].filter(Boolean),
      target: { kind: "task", todoId: todo.id, projectId: todo.projectId ?? null },
    };
  };

  const waiting = byRecency.filter(needsOwner).map((t) => task(t, "等你处理"));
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
        icon: "folder",
        keywords: ["项目"],
        target: { kind: "project", projectId: p.id },
      }),
    ),
  ];

  const actions = SEARCH_ACTIONS.map(
    (a): SearchItem => ({
      id: `action:${a.id}`,
      label: a.label,
      group: "操作",
      detail: "",
      shortcut: a.shortcut,
      icon: a.icon,
      keywords: a.keywords,
      target: { kind: "action", actionId: a.id },
    }),
  );

  if (input.scope === "tasks") return [...waiting, ...rest];
  if (input.scope === "projects") return projects;
  if (input.scope === "actions") return actions;
  return input.searching ? [...waiting, ...rest, ...projects, ...actions] : [...waiting, ...rest, ...actions];
}
