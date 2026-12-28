import type { SearchMessageHit } from "../../../../packages/shared/src/protocol/search";
import type { CairnProject, CairnTodo } from "../api/types";
import { type I18nKey, t } from "../i18n";
import { phaseLabel, phaseTone } from "./format";
import { taskStanding, taskTone } from "./task-standing";

export type SearchScope = "all" | "tasks" | "projects" | "actions";

export const SEARCH_SCOPES: readonly { id: SearchScope; label: string }[] = [
  { id: "all", get label() { return t("search.scope.all"); } },
  { id: "tasks", get label() { return t("search.scope.tasks"); } },
  { id: "projects", get label() { return t("search.scope.projects"); } },
  { id: "actions", get label() { return t("search.scope.actions"); } },
];

export type SearchTarget =
  | { kind: "coordinator" }
  | { kind: "project"; projectId: string }
  | { kind: "task"; todoId: string; projectId: string | null }
  | { kind: "action"; actionId: string }
  | { kind: "tab"; tabId: string }
  | { kind: "message"; messageId: string; threadId: string; projectId: string | null; query: string };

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
  todo?: CairnTodo;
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
  desktopOnly?: boolean;
}

type ActionSection = "reply" | "edit" | "task" | "create" | "window" | "go" | "app";

const ACTION_GROUP_KEYS: Record<ActionSection, I18nKey> = {
  reply: "search.group.reply",
  edit: "search.group.edit",
  task: "search.group.task",
  create: "search.group.create",
  window: "search.group.window",
  go: "search.group.go",
  app: "search.group.app",
};

export const isActionGroup = (group: string) => group.startsWith(t("search.actionGroupPrefix"));

export const CONVERSATION_ACTIONS: readonly (SearchAction & { taskOnly?: boolean })[] = [
  { id: "copy-reply", section: "reply", get label() { return t("search.act.copyReply"); }, icon: "copy", shortcut: "mod+shift+c", keywords: ["copy", "reply", "response"] },
  { id: "copy-conversation", section: "reply", get label() { return t("search.act.copyConversation"); }, icon: "copy", keywords: ["copy", "thread", "conversation"] },
  { id: "copy-link", section: "reply", get label() { return t("search.act.copyLink"); }, icon: "link", keywords: ["copy", "link", "url", "share"] },
  { id: "add-files", section: "edit", get label() { return t("search.act.addFiles"); }, icon: "plus", shortcut: "mod+shift+k", keywords: ["file", "attach"] },
  { id: "model", section: "edit", get label() { return t("search.act.model"); }, icon: "box", shortcut: "mod+shift+m", keywords: ["model", "effort"] },
  { id: "voice", section: "edit", get label() { return t("search.act.voice"); }, icon: "microphone", shortcut: "mod+shift+d", keywords: ["voice", "dictate", "speech", "microphone"] },
  { id: "find", section: "edit", get label() { return t("search.act.find"); }, icon: "search", shortcut: "mod+f", keywords: ["find", "search"] },
  { id: "rename", section: "task", get label() { return t("search.act.rename"); }, icon: "compose", shortcut: "mod+alt+r", keywords: ["rename", "title"], taskOnly: true },
  { id: "mark-done", section: "task", get label() { return t("search.act.markDone"); }, icon: "check-circle", keywords: ["done", "finish", "stop"], taskOnly: true },
  { id: "archive", section: "task", get label() { return t("search.act.archive"); }, icon: "box", keywords: ["archive"], taskOnly: true },
];

export const SEARCH_ACTIONS: readonly SearchAction[] = [
  { id: "new", section: "create", get label() { return t("search.act.new"); }, icon: "compose", shortcut: "mod+n", keywords: ["new", "chat"] },
  { id: "new-project", section: "create", get label() { return t("search.act.newProject"); }, icon: "folder", keywords: ["new", "project"] },
  { id: "new-tab", section: "create", get label() { return t("search.act.newTab"); }, icon: "plus", shortcut: "mod+t", keywords: ["tab", "new"], desktopOnly: true },
  { id: "restore-tab", section: "create", get label() { return t("search.act.restoreTab"); }, icon: "refresh", shortcut: "mod+shift+t", keywords: ["tab", "reopen"], desktopOnly: true },
  { id: "toggle-sidebar", section: "window", get label() { return t("search.act.toggleSidebar"); }, icon: "sidebar-left", shortcut: "mod+\\", keywords: ["sidebar"], desktopOnly: true },
  { id: "toggle-panel", section: "window", get label() { return t("search.act.togglePanel"); }, icon: "panel-right", shortcut: "mod+.", keywords: ["panel", "right"], desktopOnly: true },
  { id: "previous-task", section: "window", get label() { return t("search.act.previousTask"); }, icon: "chevron-up", shortcut: "mod+alt+up", keywords: ["previous", "task"], desktopOnly: true },
  { id: "next-task", section: "window", get label() { return t("search.act.nextTask"); }, icon: "chevron-down", shortcut: "mod+alt+down", keywords: ["next", "task"], desktopOnly: true },
  { id: "back", section: "window", get label() { return t("search.act.back"); }, icon: "back", shortcut: "mod+[", keywords: ["back"], desktopOnly: true },
  { id: "forward", section: "window", get label() { return t("search.act.forward"); }, icon: "forward", shortcut: "mod+]", keywords: ["forward"], desktopOnly: true },
  { id: "tasks", section: "go", get label() { return t("search.act.tasks"); }, icon: "list-checks", shortcut: "mod+alt+shift+t", keywords: ["tasks"] },
  { id: "outputs", section: "go", get label() { return t("search.act.outputs"); }, icon: "file-text", shortcut: "mod+alt+shift+o", keywords: ["outputs", "files"] },
  { id: "terminal", section: "go", get label() { return t("search.act.terminal"); }, icon: "terminal", shortcut: "ctrl+shift+`", keywords: ["terminal", "shell"], desktopOnly: true },
  { id: "computers", section: "go", get label() { return t("search.act.computers"); }, icon: "monitor", shortcut: "mod+alt+shift+c", keywords: ["computer", "browser", "desktop"] },
  { id: "memory", section: "go", get label() { return t("search.act.memory"); }, icon: "layers", shortcut: "mod+alt+shift+m", keywords: ["memory"] },
  { id: "usage", section: "app", get label() { return t("search.act.usage"); }, icon: "bar-chart", keywords: ["usage", "quota"] },
  { id: "settings", section: "app", get label() { return t("search.act.settings"); }, icon: "settings", shortcut: "mod+,", keywords: ["settings", "preferences"] },
  { id: "git-settings", section: "app", get label() { return t("search.act.gitSettings"); }, icon: "git-branch", keywords: ["git", "autofix", "pr", "branch", "repo"] },
  { id: "docs", section: "app", get label() { return t("search.act.docs"); }, icon: "book-open", keywords: ["docs", "documentation", "manual", "guide", "help", "\u6587\u6863", "\u624b\u518c"] },
  { id: "shortcuts", section: "app", get label() { return t("search.act.shortcuts"); }, icon: "keyboard", shortcut: "mod+/", keywords: ["shortcuts", "keys"], desktopOnly: true },
  { id: "onboarding", section: "app", get label() { return t("search.act.onboarding"); }, icon: "sparkles", keywords: ["onboarding", "guide"], devOnly: true },
];

const RECENT_LIMIT = 6;
const waitingGroup = () => t("search.waitingGroup");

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
  onPhone?: boolean;
  inConversation?: boolean;
  messageHits?: readonly SearchMessageHit[];
  query?: string;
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
      .filter((part) => !(part === t("format.phase.running") || (group === waitingGroup() && part === labelOfPhase)));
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
      todo,
      tone: taskTone(todo),
      keywords: [projectName, status, shortModel ?? "", todo.seqNum != null ? `#${todo.seqNum}` : ""].filter(Boolean),
      target: { kind: "task", todoId: todo.id, projectId: todo.projectId ?? null },
    };
  };

  const waiting = byRecency.filter(needsOwner).map((todo) => task(todo, waitingGroup()));
  const others = byRecency.filter((todo) => !needsOwner(todo));
  const showAllTasks = input.searching || input.scope === "tasks";
  const rest = (showAllTasks ? others : others.slice(0, RECENT_LIMIT)).map((todo) =>
    task(todo, showAllTasks ? t("search.tasksGroup") : t("search.recentGroup")),
  );

  const projects: SearchItem[] = [
    {
      id: "coordinator",
      label: "Coordinator",
      group: t("search.projectsGroup"),
      detail: t("search.mainSession"),
      icon: "cairn",
      keywords: ["\u603b\u7ba1", "\u4e3b\u4f1a\u8bdd"],
      target: { kind: "coordinator" },
    },
    ...input.projects.map(
      (p): SearchItem => ({
        id: `project:${p.id}`,
        label: p.name,
        group: t("search.projectsGroup"),
        detail: "",
        icon: p.icon ?? "folder",
        projectIcon: p.icon ?? undefined,
        projectColor: p.color ?? null,
        keywords: ["\u9879\u76ee"],
        target: { kind: "project", projectId: p.id },
      }),
    ),
  ];

  const action = (a: SearchAction): SearchItem => ({
    id: `action:${a.id}`,
    label: a.label,
    group: `${t("search.actionGroupPrefix")}${t(ACTION_GROUP_KEYS[a.section])}`,
    detail: "",
    shortcut: a.shortcut,
    icon: a.icon,
    keywords: a.keywords,
    target: { kind: "action", actionId: a.id },
  });
  const here = input.onPhone && !input.inConversation ? [] : CONVERSATION_ACTIONS.filter((a) => input.inTask || !a.taskOnly).map(action);
  const general = SEARCH_ACTIONS.filter((a) => (input.includeDevActions || !a.devOnly) && !(input.onPhone && a.desktopOnly)).map(action);

  if (input.scope === "tasks") return [...waiting, ...rest];
  if (input.scope === "projects") return projects;
  if (input.scope === "actions") return [...here, ...general];
  const queryTerm = input.query?.trim() ?? "";
  const messageItems: SearchItem[] =
    input.searching && input.messageHits?.length
      ? input.messageHits.map((hit) => {
          const project = hit.projectId ? projectMap.get(hit.projectId) : undefined;
          const place = project?.name ?? hit.projectName ?? t("search.mainSession");
          return {
            id: `message:${hit.id}`,
            label: hit.snippet,
            group: t("search.messagesGroup"),
            detail: place,
            icon: "message",
            projectIcon: project?.icon ?? undefined,
            projectColor: project?.color ?? null,
            keywords: [queryTerm, hit.snippet, place].filter(Boolean),
            target: {
              kind: "message",
              messageId: hit.id,
              threadId: hit.threadId,
              projectId: hit.projectId,
              query: queryTerm,
            },
          };
        })
      : [];
  return input.searching ? [...waiting, ...rest, ...projects, ...messageItems, ...here, ...general] : [...here, ...waiting, ...rest, ...general];
}
