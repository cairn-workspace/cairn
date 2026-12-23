import type { ActiveView } from "../api/types";

export function threadLink(serverUrl: string, view: ActiveView): string {
  const base = `${serverUrl.replace(/\/+$/, "")}/app`;
  if (view.kind === "worker") return `${base}?thread=${encodeURIComponent(view.todoId)}`;
  if (view.kind === "project") return `${base}/project/${encodeURIComponent(view.projectId)}`;
  return base;
}
