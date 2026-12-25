import { batch, signal } from "nsh";
import { patchProject } from "../api/projects-and-conversations";
import type { CairnProject } from "../api/types";
import { animateLayout } from "../lib/animate-layout";
import { showToast } from "../lib/toast";
import { bootstrapData, DEFAULT_PROJECT_GROUP, foldedGroups, groupedProjects, hostConfig, moveSidebarProject, refreshBootstrapQuiet } from "./app-store";

export type SidebarName = { kind: "project"; id: string } | { kind: "group"; name: string };

export const editingName = signal<SidebarName | null>(null);
export const groupingProject = signal<string | null>(null);

export const isEditing = (kind: SidebarName["kind"], key: string): boolean => {
  const now = editingName();
  return now?.kind === kind && (now.kind === "project" ? now.id : now.name) === key;
};

async function saveProjects(changes: readonly { id: string; patch: Pick<Partial<CairnProject>, "name" | "group"> }[], failed: string) {
  const host = hostConfig();
  if (!host || changes.length === 0) return;
  const patchOf = new Map(changes.map((change) => [change.id, change.patch]));
  bootstrapData.update((data) => (data ? { ...data, projects: data.projects.map((p) => ({ ...p, ...patchOf.get(p.id) })) } : data));
  const saved = await Promise.allSettled(changes.map(({ id, patch }) => patchProject(host, id, patch)));
  if (saved.every((one) => one.status === "fulfilled")) return;
  showToast(failed, { tone: "error" });
  await refreshBootstrapQuiet();
}

export function renameProject(project: { id: string; name: string }, typed: string) {
  editingName.set(null);
  const name = typed.trim();
  if (!name || name === project.name) return;
  void saveProjects([{ id: project.id, patch: { name } }], "项目名称没有保存，请重试");
}

export function renameGroup(from: string, typed: string) {
  editingName.set(null);
  const to = typed.trim();
  if (!to || to === from) return;
  const members = groupedProjects().find((group) => group.name === from)?.projects ?? [];
  animateLayout();
  batch(() => {
    foldedGroups.update((folded) => ({ ...folded, [from]: false, [to]: Boolean(folded[from]) }));
    void saveProjects(
      members.map(({ id }) => ({ id, patch: { group: to === DEFAULT_PROJECT_GROUP ? null : to } })),
      "分组没有全部改好，请重试",
    );
  });
}

export const dissolveGroup = (name: string) => renameGroup(name, DEFAULT_PROJECT_GROUP);

export function putInGroup(projectId: string, group: string) {
  const name = group.trim();
  if (name && !groupedProjects().some((one) => one.name === name && one.projects.some((p) => p.id === projectId)))
    moveSidebarProject(projectId, { group: name, beforeId: null });
}
