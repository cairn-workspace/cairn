import type { CairnTodo } from "../api/types";
import { phaseTone } from "./format";

export type TaskSelectionAction = "start" | "stop" | "archive" | "restore" | "delete";

export type SelectableTodo = Pick<CairnTodo, "section" | "phase" | "archivedAt">;

export function isTodoArchived(todo: Pick<CairnTodo, "archivedAt">): boolean {
  return todo.archivedAt != null;
}

export function isTodoRunning(todo: SelectableTodo): boolean {
  if (isTodoArchived(todo)) return false;
  return phaseTone(todo.phase) === "running" || todo.section === "working";
}

export function isTodoStartable(todo: SelectableTodo): boolean {
  if (isTodoArchived(todo) || isTodoRunning(todo)) return false;
  return todo.phase !== "done" && todo.phase !== "completed" && todo.section !== "resolved";
}

export function computeTaskSelectionActions(selected: ReadonlyArray<SelectableTodo>): TaskSelectionAction[] {
  if (selected.length === 0) return [];
  const actions: TaskSelectionAction[] = [];
  if (selected.some(isTodoStartable)) actions.push("start");
  if (selected.some(isTodoRunning)) actions.push("stop");
  if (selected.some((t) => !isTodoArchived(t))) actions.push("archive");
  if (selected.some(isTodoArchived)) actions.push("restore");
  actions.push("delete");
  return actions;
}

export function partitionSelectedForAction<T extends SelectableTodo>(
  selected: ReadonlyArray<T>,
  action: TaskSelectionAction,
): T[] {
  switch (action) {
    case "start":
      return selected.filter(isTodoStartable);
    case "stop":
      return selected.filter(isTodoRunning);
    case "archive":
      return selected.filter((t) => !isTodoArchived(t));
    case "restore":
      return selected.filter(isTodoArchived);
    case "delete":
      return [...selected];
  }
}

export function toggleTaskSelection(ids: ReadonlySet<string>, todoId: string): Set<string> {
  const next = new Set(ids);
  if (next.has(todoId)) next.delete(todoId);
  else next.add(todoId);
  return next;
}
