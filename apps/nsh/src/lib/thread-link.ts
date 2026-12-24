import type { ActiveView } from "../api/types";

export type ThreadLinkTarget = ActiveView | { kind: "task"; todoId: string };

export function threadLink(serverUrl: string, view: ThreadLinkTarget): string {
  const base = `${serverUrl.replace(/\/+$/, "")}/app`;
  if (view.kind === "task") return `${base}?thread=${encodeURIComponent(view.todoId)}`;
  if (view.kind === "project") return `${base}/project/${encodeURIComponent(view.projectId)}`;
  return base;
}
