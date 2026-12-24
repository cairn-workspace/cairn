import { batch, signal } from "nsh";
import { fetchAllProjects, patchProject, setProjectArchived } from "../api/projects-and-conversations";
import type { CairnProject, PatchProjectInput, ProjectRepository } from "../api/types";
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
    showToast(`项目没有保存：${reason(err)}`, { tone: "error" });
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
    showToast(`已归档的项目加载失败：${reason(err)}`, { tone: "error" });
  }
}

export async function archiveProject(project: Pick<CairnProject, "id" | "name">): Promise<void> {
  const host = hostConfig();
  if (!host) return;
  try {
    await setProjectArchived(host, project.id, true);
  } catch (err) {
    showToast(`「${project.name}」归档失败：${reason(err)}`, { tone: "error" });
    return;
  }
  batch(() => {
    const view = activeView();
    if (view.kind !== "coordinator" && view.projectId === project.id) selectView({ kind: "coordinator" });
    if (settingsProjectId() === project.id) settingsProjectId.set("");
  });
  showToast(`已归档「${project.name}」`, {
    tone: "ok",
    action: { label: "撤销", testID: "project-archive-undo", onPress: () => void restoreProject(project) },
  });
  await Promise.all([refreshBootstrapQuiet(), loadArchivedProjects()]);
}

export async function restoreProject(project: Pick<CairnProject, "id" | "name">): Promise<void> {
  const host = hostConfig();
  if (!host) return;
  try {
    await setProjectArchived(host, project.id, false);
  } catch (err) {
    showToast(`「${project.name}」恢复失败：${reason(err)}`, { tone: "error" });
    return;
  }
  showToast(`已恢复「${project.name}」`, { tone: "ok" });
  await Promise.all([refreshBootstrapQuiet(), loadArchivedProjects()]);
}
