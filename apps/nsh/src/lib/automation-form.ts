export interface AutomationModelChoice {
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
}

export type AutomationWhereTarget =
  | { kind: "coordinator" }
  | { kind: "project"; projectId: string; name: string }
  | { kind: "todo"; todoId: string; projectId: string; title: string; projectName: string };

export const AUTOMATION_RUN_LIMIT_PRESETS: readonly number[] = [
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
  120 * 60_000,
];

export function buildWhereTargets(
  projects: readonly { id: string; name: string; archivedAt?: string | number | null }[],
  todos: readonly { id: string; projectId?: string | null; title: string; archivedAt?: string | number | null }[],
): AutomationWhereTarget[] {
  const activeProjectList = projects.filter((p) => !p.archivedAt);
  const projectNames = new Map(activeProjectList.map((p) => [p.id, p.name]));
  const targets: AutomationWhereTarget[] = [{ kind: "coordinator" }];
  for (const project of activeProjectList) {
    targets.push({ kind: "project", projectId: project.id, name: project.name });
  }
  for (const todo of todos) {
    if (todo.archivedAt || !todo.projectId) continue;
    const projectName = projectNames.get(todo.projectId);
    if (!projectName) continue;
    targets.push({
      kind: "todo",
      todoId: todo.id,
      projectId: todo.projectId,
      title: todo.title,
      projectName,
    });
  }
  return targets;
}

export function filterWhereTargets(
  targets: readonly AutomationWhereTarget[],
  query: string,
): AutomationWhereTarget[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [...targets];
  return targets.filter((target) => {
    if (target.kind === "coordinator") return "coordinator".includes(needle);
    if (target.kind === "project") return target.name.toLowerCase().includes(needle);
    return (
      target.title.toLowerCase().includes(needle) ||
      target.projectName.toLowerCase().includes(needle)
    );
  });
}

export function whereTargetSummaryKey(
  target: AutomationWhereTarget,
): "automations.whereNoteCoordinator" | "automations.whereNoteProject" | "automations.whereNoteTask" {
  if (target.kind === "todo") return "automations.whereNoteTask";
  if (target.kind === "project") return "automations.whereNoteProject";
  return "automations.whereNoteCoordinator";
}

export function formatRunLimit(ms: number | null | undefined): string | null {
  if (ms == null || ms <= 0) return null;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} hr`;
  if (ms % 60_000 === 0) return `${ms / 60_000} min`;
  return `${Math.round(ms / 1_000)}s`;
}

export function modelChoiceKey(choice: AutomationModelChoice | null | undefined): string {
  if (!choice) return "";
  return `${choice.provider}::${choice.modelId}::${choice.thinkingLevel ?? ""}`;
}

export function parseModelChoiceKey(key: string): AutomationModelChoice | null {
  if (!key) return null;
  const parts = key.split("::");
  if (parts.length < 2 || !parts[0] || !parts[1]) return null;
  return {
    provider: parts[0],
    modelId: parts[1],
    thinkingLevel: parts[2] ? parts[2] : null,
  };
}
