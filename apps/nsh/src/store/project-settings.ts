import { batch, signal } from "nsh";
import { deleteProject, fetchAllProjects, patchProject, setProjectArchived } from "../api/projects-and-conversations";
import type { CairnProject, PatchProjectInput, ProjectRepository } from "../api/types";
import { t } from "../i18n";
import { showToast } from "../lib/toast";
import { activeView, bootstrapData, hostConfig, refreshBootstrapQuiet, selectView, settingsProjectId } from "./app-store";

export const archivedProjects = signal<CairnProject[]>([]);

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

function replaceProject(projectId: string, next: Partial<CairnProject>) {
  bootstrapData.update((data) =>
    data ? { ...data, projects: data.projects.map((p) => (p.id === projectId ? { ...p, ...next } : p)) } : data,
  );
}

export async function saveProjectDetails(projectId: string, patch: PatchProjectInput): Promise<boolean> {
  const host = hostConfig();
  if (!host) return false;
  try {
    await patchProject(host, projectId, patch);
    replaceProject(projectId, patch);
    return true;
  } catch (err) {
    showToast(t("storeProjSet.notSaved", { message: reason(err) }), { tone: "error" });
    return false;
  }
}

export async function saveRepositories(projectId: string, repositories: ProjectRepository[]): Promise<boolean> {
  const saved = await saveProjectDetails(projectId, { repositories });
  if (saved) await refreshBootstrapQuiet();
  return saved;
}

export async function loadArchivedProjects() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  try {
    const all = await fetchAllProjects(host, teamId);
    archivedProjects.set(all.filter((p) => p.archivedAt != null));
  } catch (err) {
    showToast(t("storeProjSet.loadArchivedFailed", { message: reason(err) }), { tone: "error" });
  }
}

export async function archiveProject(project: Pick<CairnProject, "id" | "name">): Promise<void> {
  const host = hostConfig();
  if (!host) return;
  try {
    await setProjectArchived(host, project.id, true);
  } catch (err) {
    showToast(t("storeProjSet.archiveFailed", { name: project.name, message: reason(err) }), { tone: "error" });
    return;
  }
  batch(() => {
    const view = activeView();
    if (view.kind !== "coordinator" && view.projectId === project.id) selectView({ kind: "coordinator" });
    if (settingsProjectId() === project.id) settingsProjectId.set("");
  });
  showToast(t("storeProjSet.archived", { name: project.name }), {
    tone: "ok",
    action: { label: t("storeProjSet.undo"), testID: "project-archive-undo", onPress: () => void restoreProject(project) },
  });
  await Promise.all([refreshBootstrapQuiet(), loadArchivedProjects()]);
}

export async function restoreProject(project: Pick<CairnProject, "id" | "name">): Promise<void> {
  const host = hostConfig();
  if (!host) return;
  try {
    await setProjectArchived(host, project.id, false);
  } catch (err) {
    showToast(t("storeProjSet.restoreFailed", { name: project.name, message: reason(err) }), { tone: "error" });
    return;
  }
  showToast(t("storeProjSet.restored", { name: project.name }), { tone: "ok" });
  await Promise.all([refreshBootstrapQuiet(), loadArchivedProjects()]);
}

export async function deleteProjectPermanently(project: Pick<CairnProject, "id" | "name">): Promise<boolean> {
  const host = hostConfig();
  if (!host) return false;
  try {
    await deleteProject(host, project.id);
  } catch (err) {
    showToast(t("storeProjSet.deleteFailed", { name: project.name, message: reason(err) }), { tone: "error" });
    return false;
  }
  archivedProjects.update((list) => list.filter((p) => p.id !== project.id));
  showToast(t("storeProjSet.deleted", { name: project.name }), { tone: "ok" });
  await Promise.all([refreshBootstrapQuiet(), loadArchivedProjects()]);
  return true;
}
