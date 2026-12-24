import { parseOrchestrationSourceRef } from "../../../../packages/shared/src/records/todo";
import type { ActiveView, CairnBootstrap, CairnTodo } from "../api/types";
import type { TraceLocale } from "./trace-text";

export interface TaskOrigin {
  threadId: string;
  title: string;
  view: ActiveView;
}

export function taskOriginConversation(
  todo: CairnTodo | null | undefined,
  boot: CairnBootstrap | null | undefined,
  locale: TraceLocale,
): TaskOrigin | null {
  if (!todo?.sourceRef) return null;
  const parsed = parseOrchestrationSourceRef(todo.sourceRef);
  if (!parsed) return null;
  const thread = boot?.chiefThreads.find((item) => item.id === parsed.threadId);
  const projectId = thread?.projectId ?? null;
  const project = projectId ? boot?.projects.find((item) => item.id === projectId) : undefined;
  const fallback = locale === "en" ? "Coordinator" : "协调者";
  const title = thread?.title?.trim() || project?.name?.trim() || fallback;
  const view: ActiveView = projectId ? { kind: "project", projectId } : { kind: "coordinator" };
  return { threadId: parsed.threadId, title, view };
}
