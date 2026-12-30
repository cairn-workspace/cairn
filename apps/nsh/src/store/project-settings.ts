import { batch, signal } from "nsh";
import { deleteProject, fetchAllProjects, patchProject, setProjectArchived } from "../api/projects-and-conversations";
import type { CairnProject, PatchProjectInput, ProjectRepository } from "../api/types";
import { t } from "../i18n";
import { sortByTimestampDesc } from "../lib/recency-order";
import { showToast } from "../lib/toast";
import { activeView, bootstrapData, hostConfig, refreshBootstrapQuiet, selectView, settingsProjectId } from "./app-store";
import type { HostActionResult } from "./app-store/state";

export const archivedProjects = signal<CairnProject[]>([]);

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

function replaceProject(projectId: string, next: Partial<CairnProject>) {
  bootstrapData.update((data) =>
    data ? { ...data, projects: data.projects.map((p) => (p.id === projectId ? { ...p, ...next } : p)) } : data,
  );
}

export async function saveProjectDetailsResult(projectId: string, patch: PatchProjectInput): Promise<HostActionResult> {
  const host = hostConfig();
  if (!host) return { ok: false, error: t("storeProjSet.notSaved", { message: "" }) };
  try {
    await patchProject(host, projectId, patch);
    replaceProject(projectId, patch);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: t("storeProjSet.notSaved", { message: reason(err) }) };
  }
}

export async function saveProjectDetails(projectId: string, patch: PatchProjectInput): Promise<boolean> {
  const res = await saveProjectDetailsResult(projectId, patch);
  if (!res.ok) showToast(res.error, { tone: "error" });
  return res.ok;
}

export async function saveRepositoriesResult(
  projectId: string,
  repositories: ProjectRepository[],
): Promise<HostActionResult> {
  const res = await saveProjectDetailsResult(projectId, { repositories });
  if (res.ok) await refreshBootstrapQuiet();
  return res;
}

export async function saveRepositories(projectId: string, repositories: ProjectRepository[]): Promise<boolean> {
  const res = await saveRepositoriesResult(projectId, repositories);
  if (!res.ok) showToast(res.error, { tone: "error" });
  return res.ok;
}

export async function loadArchivedProjects() {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host || !teamId) return;
  try {
    const all = await fetchAllProjects(host, teamId);
    archivedProjects.set(
      sortByTimestampDesc(
        all.filter((p) => p.archivedAt != null),
        (p) => p.archivedAt,
        (p) => p.id,
      ),
    );
  } catch (err) {
    showToast(t("storeProjSet.loadArchivedFailed", { message: reason(err) }), { tone: "error" });
  }
}

export async function archiveProjectResult(project: Pick<CairnProject, "id" | "name">): Promise<HostActionResult> {
  const host = hostConfig();
  if (!host) return { ok: false, error: t("storeProjSet.archiveFailed", { name: project.name, message: "" }) };
  try {
    await setProjectArchived(host, project.id, true);
  } catch (err) {
    return { ok: false, error: t("storeProjSet.archiveFailed", { name: project.name, message: reason(err) }) };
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
  return { ok: true };
}

export async function archiveProject(project: Pick<CairnProject, "id" | "name">): Promise<void> {
  const res = await archiveProjectResult(project);
  if (!res.ok) showToast(res.error, { tone: "error" });
}

export async function restoreProjectResult(project: Pick<CairnProject, "id" | "name">): Promise<HostActionResult> {
  const host = hostConfig();
  if (!host) return { ok: false, error: t("storeProjSet.restoreFailed", { name: project.name, message: "" }) };
  try {
    await setProjectArchived(host, project.id, false);
  } catch (err) {
    return { ok: false, error: t("storeProjSet.restoreFailed", { name: project.name, message: reason(err) }) };
  }
  showToast(t("storeProjSet.restored", { name: project.name }), { tone: "ok" });
  await Promise.all([refreshBootstrapQuiet(), loadArchivedProjects()]);
  return { ok: true };
}

export async function restoreProject(project: Pick<CairnProject, "id" | "name">): Promise<void> {
  const res = await restoreProjectResult(project);
  if (!res.ok) showToast(res.error, { tone: "error" });
}

export async function deleteProjectPermanentlyResult(
  project: Pick<CairnProject, "id" | "name">,
): Promise<HostActionResult> {
  const host = hostConfig();
  if (!host) return { ok: false, error: t("storeProjSet.deleteFailed", { name: project.name, message: "" }) };
  try {
    await deleteProject(host, project.id);
  } catch (err) {
    return { ok: false, error: t("storeProjSet.deleteFailed", { name: project.name, message: reason(err) }) };
  }
  archivedProjects.update((list) => list.filter((p) => p.id !== project.id));
  showToast(t("storeProjSet.deleted", { name: project.name }), { tone: "ok" });
  await Promise.all([refreshBootstrapQuiet(), loadArchivedProjects()]);
  return { ok: true };
}

export async function deleteProjectPermanently(project: Pick<CairnProject, "id" | "name">): Promise<boolean> {
  const res = await deleteProjectPermanentlyResult(project);
  if (!res.ok) showToast(res.error, { tone: "error" });
  return res.ok;
}
