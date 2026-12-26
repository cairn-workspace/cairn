import type { CairnTodo } from "../api/types";

export type SidebarGroupBy = "project" | "status" | "none";
export type SidebarTaskState = "needs_input" | "working" | "failed" | "up_next" | "resolved";
export type SidebarHideFinishedDays = 0 | 1 | 7 | 30;

export interface SidebarListOptions {
  groupBy: SidebarGroupBy;
  projectId: string | null;
  states: SidebarTaskState[];
  hideFinishedAfterDays: SidebarHideFinishedDays;
}

export const SIDEBAR_TASK_STATES: readonly SidebarTaskState[] = [
  "needs_input",
  "working",
  "failed",
  "up_next",
  "resolved",
];

export const SIDEBAR_HIDE_FINISHED_OPTIONS: readonly SidebarHideFinishedDays[] = [0, 1, 7, 30];

export const DEFAULT_SIDEBAR_LIST_OPTIONS: SidebarListOptions = {
  groupBy: "project",
  projectId: null,
  states: ["needs_input", "working"],
  hideFinishedAfterDays: 0,
};

const VALID_GROUP_BY = new Set<SidebarGroupBy>(["project", "status", "none"]);
const VALID_STATES = new Set<SidebarTaskState>(SIDEBAR_TASK_STATES);
const VALID_HIDE_DAYS = new Set<SidebarHideFinishedDays>(SIDEBAR_HIDE_FINISHED_OPTIONS);
const DAY_MS = 86_400_000;

export function parseSidebarListOptions(raw: string | null): SidebarListOptions {
  if (!raw) return { ...DEFAULT_SIDEBAR_LIST_OPTIONS, states: [...DEFAULT_SIDEBAR_LIST_OPTIONS.states] };
  try {
    const parsed = JSON.parse(raw) as Partial<SidebarListOptions> | null;
    if (!parsed || typeof parsed !== "object") {
      return { ...DEFAULT_SIDEBAR_LIST_OPTIONS, states: [...DEFAULT_SIDEBAR_LIST_OPTIONS.states] };
    }
    const groupBy = VALID_GROUP_BY.has(parsed.groupBy as SidebarGroupBy)
      ? (parsed.groupBy as SidebarGroupBy)
      : DEFAULT_SIDEBAR_LIST_OPTIONS.groupBy;
    const projectId =
      typeof parsed.projectId === "string" && parsed.projectId.trim().length > 0
        ? parsed.projectId.trim()
        : null;
    const rawStates = Array.isArray(parsed.states) ? parsed.states : [];
    const seen = new Set<SidebarTaskState>();
    const states: SidebarTaskState[] = [];
    for (const s of rawStates) {
      if (VALID_STATES.has(s as SidebarTaskState) && !seen.has(s as SidebarTaskState)) {
        seen.add(s as SidebarTaskState);
        states.push(s as SidebarTaskState);
      }
    }
    const hideFinishedAfterDays = VALID_HIDE_DAYS.has(
      parsed.hideFinishedAfterDays as SidebarHideFinishedDays,
    )
      ? (parsed.hideFinishedAfterDays as SidebarHideFinishedDays)
      : DEFAULT_SIDEBAR_LIST_OPTIONS.hideFinishedAfterDays;
    return {
      groupBy,
      projectId,
      states: states.length > 0 ? states : [...DEFAULT_SIDEBAR_LIST_OPTIONS.states],
      hideFinishedAfterDays,
    };
  } catch {
    return { ...DEFAULT_SIDEBAR_LIST_OPTIONS, states: [...DEFAULT_SIDEBAR_LIST_OPTIONS.states] };
  }
}

export function isDefaultSidebarListOptions(opts: SidebarListOptions): boolean {
  if (opts.groupBy !== DEFAULT_SIDEBAR_LIST_OPTIONS.groupBy) return false;
  if (opts.projectId !== DEFAULT_SIDEBAR_LIST_OPTIONS.projectId) return false;
  if (opts.hideFinishedAfterDays !== DEFAULT_SIDEBAR_LIST_OPTIONS.hideFinishedAfterDays) return false;
  if (opts.states.length !== DEFAULT_SIDEBAR_LIST_OPTIONS.states.length) return false;
  const defaults = new Set(DEFAULT_SIDEBAR_LIST_OPTIONS.states);
  return opts.states.every((s) => defaults.has(s));
}

export function toggleSidebarStateList(
  current: readonly SidebarTaskState[],
  target: SidebarTaskState,
): SidebarTaskState[] {
  const has = current.includes(target);
  if (has) {
    if (current.length <= 1) return [...current];
    return current.filter((s) => s !== target);
  }
  const next = new Set([...current, target]);
  return SIDEBAR_TASK_STATES.filter((s) => next.has(s));
}

function todoTimestampMs(todo: CairnTodo): number | null {
  const raw = todo.lastRunAt;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function filterSidebarTodos(
  todos: readonly CairnTodo[],
  opts: SidebarListOptions,
  sectionOf: (todo: CairnTodo) => string,
  nowMs = Date.now(),
): CairnTodo[] {
  const allowedStates = new Set<string>(opts.states);
  const cutoffMs = opts.hideFinishedAfterDays > 0 ? nowMs - opts.hideFinishedAfterDays * DAY_MS : null;
  return todos.filter((todo) => {
    if (opts.projectId && todo.projectId !== opts.projectId) return false;
    const section = sectionOf(todo);
    if (!allowedStates.has(section)) return false;
    if (section === "resolved" && cutoffMs !== null) {
      const ts = todoTimestampMs(todo);
      if (ts !== null && ts < cutoffMs) return false;
    }
    return true;
  });
}

export function groupSidebarTodosByStatus(
  todos: readonly CairnTodo[],
  sectionOf: (todo: CairnTodo) => string,
): { id: SidebarTaskState; items: CairnTodo[] }[] {
  const buckets = new Map<SidebarTaskState, CairnTodo[]>();
  for (const state of SIDEBAR_TASK_STATES) buckets.set(state, []);
  for (const todo of todos) {
    const sec = sectionOf(todo) as SidebarTaskState;
    const key: SidebarTaskState = VALID_STATES.has(sec) ? sec : "up_next";
    buckets.get(key)!.push(todo);
  }
  return SIDEBAR_TASK_STATES.map((id) => ({ id, items: buckets.get(id)! })).filter(
    (g) => g.items.length > 0,
  );
}

export function parseManualUnreadIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.trim() && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}
