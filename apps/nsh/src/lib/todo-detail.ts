import type { CairnTodo } from "../api/types";

export interface TodoDetail {
  v: number;
  spec: string;
}

export function detailOf(record: CairnTodo): TodoDetail | null {
  if (typeof record.v !== "number") return null;
  return { v: record.v, spec: typeof record.spec === "string" ? record.spec : "" };
}

const merged = new WeakMap<CairnTodo, { detail: TodoDetail; out: CairnTodo }>();

export function withTodoDetail(todo: CairnTodo, detail: TodoDetail | undefined): CairnTodo {
  if (detail === undefined || detail.v !== todo.v) return todo;
  const hit = merged.get(todo);
  if (hit !== undefined && hit.detail === detail) return hit.out;
  const out: CairnTodo = { ...todo, spec: detail.spec };
  merged.set(todo, { detail, out });
  return out;
}
