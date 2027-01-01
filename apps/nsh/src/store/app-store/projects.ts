import { t } from "../../i18n";
import { animateLayout } from "../../lib/animate-layout";
import { sortArchivedTodosDesc, sortTodosByRecencyDesc, sortTodosForQueue } from "../../lib/recency-order";
import { evaluateRunnerSwitchWarning, resolveActiveRunnerModel, runnerSwitchToast } from "../../lib/runner-precheck";
import { showToast } from "../../lib/toast";
import { applySidebarProjectOrder, SIDEBAR_PROJECT_ORDER_KEY } from "../../../../../packages/shared/src/ui-tokens/sidebar-project-order";
import {
  DEFAULT_SIDEBAR_GROUP,
  nextNewGroupName,
  normalizeInlineRename,
  planGroupDissolve,
  planGroupRename,
} from "../../../../../packages/shared/src/ui-tokens/sidebar-groups";
import { batch, signal, Storage } from "nsh";
import { createProject, fetchGithubRepos, fetchProjectBranches, patchProject, pickLocalFolder } from "../../api/cairn-client";
import type { CairnProject, CairnTodo, CreateProjectInput, GithubReposResponse, PatchProjectInput, ProjectBranchesResponse } from "../../api/types";
import { isArchivedSidebarTodo, isCompletedSidebarTodo, isStoppedSidebarTodo } from "../../../../../packages/shared/src/ui-tokens/sidebar-task-tree";
import { hostConfig, bootstrapData, selectedModelChoice, settingsProjectId, activeProjects, activeTodos, allTodos, errorText, sessionBridge, foldedGroups } from "./state";
import type { HostActionResult } from "./state";
import { enqueueOptimisticMutation } from "./mutation-outbox";
import { openSettings } from "./settings";

export function todoSection(t: CairnTodo): string {
  if (isArchivedSidebarTodo(t)) return "archived";
  if (isStoppedSidebarTodo(t)) return "stopped";
  if (isCompletedSidebarTodo(t)) return "resolved";
  const raw = (t.section ?? "").trim();
  if (raw) return raw;
  const p = (t.phase ?? "").toLowerCase();
  if (p.includes("wait") || p.includes("ask") || p.includes("need")) return "needs_input";
  if (p.includes("fail") || p.includes("error")) return "failed";
  if (p.includes("run") || p.includes("work") || p.includes("plan") || p.includes("build")) return "working";
  return "up_next";
}

export function tasksUnderWay(
  todos: readonly CairnTodo[],
): { working: number; waiting: number; failed: number; upNext: number } {
  const sections = todos.map(todoSection);
  return {
    working: sections.filter((one) => one === "working").length,
    waiting: sections.filter((one) => one === "needs_input").length,
    failed: sections.filter((one) => one === "failed").length,
    upNext: sections.filter((one) => one === "up_next").length,
  };
}

export function tasksBySection(): {
  id: string;
  label: string;
  tone: "waiting" | "error" | "running" | "done";
  items: CairnTodo[];
}[] {
  const defs: { id: string; label: string; tone: "waiting" | "error" | "running" | "done" }[] = [
    { id: "failed", label: t("storeProjects.sec.failed"), tone: "error" },
    { id: "needs_input", label: t("storeProjects.sec.needsInput"), tone: "waiting" },
    { id: "working", label: t("storeProjects.sec.working"), tone: "running" },
    { id: "up_next", label: t("storeProjects.sec.upNext"), tone: "done" },
    { id: "resolved", label: t("storeProjects.sec.resolved"), tone: "done" },
    { id: "stopped", label: t("storeProjects.sec.stopped"), tone: "done" },
    { id: "archived", label: t("storeProjects.sec.archived"), tone: "done" },
  ];
  const buckets = new Map<string, CairnTodo[]>();
  for (const t of allTodos()) {
    const sec = todoSection(t);
    const list = buckets.get(sec) ?? [];
    list.push(t);
    buckets.set(sec, list);
  }
  return defs
    .map((d) => {
      const raw = buckets.get(d.id) ?? [];
      const items = d.id === "up_next" ? sortTodosForQueue(raw) : d.id === "archived" ? sortArchivedTodosDesc(raw) : sortTodosByRecencyDesc(raw);
      return { ...d, items };
    })
    .filter((g) => g.items.length > 0);
}

export const DEFAULT_PROJECT_GROUP = DEFAULT_SIDEBAR_GROUP;

export const projectOrder = signal<readonly string[]>([]);
export const editingProjectId = signal<string | null>(null);
export const editingGroupName = signal<string | null>(null);

export function startEditingProject(projectId: string) {
  batch(() => {
    editingGroupName.set(null);
    editingProjectId.set(projectId);
  });
}

export function startEditingGroup(groupName: string) {
  if (groupName === DEFAULT_PROJECT_GROUP) return;
  batch(() => {
    editingProjectId.set(null);
    editingGroupName.set(groupName);
  });
}

export function cancelSidebarInlineEdit() {
  batch(() => {
    editingProjectId.set(null);
    editingGroupName.set(null);
  });
}

export async function loadProjectOrder() {
  try {
    const raw = await Storage.getItem(SIDEBAR_PROJECT_ORDER_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) projectOrder.set(parsed.filter((id): id is string => typeof id === "string" && id !== ""));
  } catch {
    projectOrder.set([]);
  }
}

function projectGroupName(project: CairnProject): string {
  const raw = (project.group ?? "").trim();
  return raw.length > 0 ? raw : DEFAULT_PROJECT_GROUP;
}

export function moveSidebarProject(projectId: string, target: { group: string; beforeId: string | null }) {
  const moving = activeProjects().find((p) => p.id === projectId);
  if (!moving || target.beforeId === projectId) return;
  const flat = groupedProjects().flatMap((g) => g.projects.map((p) => p.id)).filter((id) => id !== projectId);
  let at = target.beforeId === null ? -1 : flat.indexOf(target.beforeId);
  if (at < 0) {
    const group = groupedProjects().find((g) => g.name === target.group);
    const last = group?.projects.filter((p) => p.id !== projectId).at(-1);
    at = last ? flat.indexOf(last.id) + 1 : flat.length;
  }
  flat.splice(at, 0, projectId);
  const fromGroup = projectGroupName(moving);
  const nextGroup = target.group === DEFAULT_PROJECT_GROUP ? null : target.group;
  animateLayout();
  batch(() => {
    projectOrder.set(flat);
    if (fromGroup !== target.group) setProjectGroupLocally(projectId, nextGroup);
  });
  void Storage.setItem(SIDEBAR_PROJECT_ORDER_KEY, JSON.stringify(flat)).catch(() => {});
  const host = hostConfig();
  if (fromGroup === target.group || !host) return;
  enqueueOptimisticMutation(host, { kind: "move-project-group", projectId, group: nextGroup });
}

function setProjectGroupLocally(projectId: string, group: string | null) {
  bootstrapData.update((data) =>
    data ? { ...data, projects: data.projects.map((p) => (p.id === projectId ? { ...p, group } : p)) } : data,
  );
}

function setProjectsGroupLocally(projectIds: readonly string[], group: string | null) {
  const targets = new Set(projectIds);
  bootstrapData.update((data) =>
    data ? { ...data, projects: data.projects.map((p) => (targets.has(p.id) ? { ...p, group } : p)) } : data,
  );
}

function setProjectNameLocally(projectId: string, name: string) {
  bootstrapData.update((data) =>
    data ? { ...data, projects: data.projects.map((p) => (p.id === projectId ? { ...p, name } : p)) } : data,
  );
}

export async function renameSidebarProject(projectId: string, nextName: string): Promise<boolean> {
  const project = activeProjects().find((p) => p.id === projectId);
  if (!project) return false;
  const trimmed = normalizeInlineRename(nextName, project.name);
  if (!trimmed) return false;
  const host = hostConfig();
  if (!host) {
    setProjectNameLocally(projectId, trimmed);
    return true;
  }
  enqueueOptimisticMutation(host, { kind: "rename-project", projectId, name: trimmed });
  return true;
}

export function createSidebarGroupForProject(projectId: string): string | null {
  const moving = activeProjects().find((p) => p.id === projectId);
  if (!moving) return null;
  const newGroup = nextNewGroupName(
    groupedProjects().map((g) => g.name),
    DEFAULT_PROJECT_GROUP,
  );
  moveSidebarProject(projectId, { group: newGroup, beforeId: null });
  batch(() => {
    foldedGroups.update((prev) => ({ ...prev, [newGroup]: false }));
    editingProjectId.set(null);
    editingGroupName.set(newGroup);
  });
  return newGroup;
}

export async function renameSidebarGroup(oldGroup: string, nextGroup: string): Promise<boolean> {
  const plan = planGroupRename(activeProjects(), oldGroup, nextGroup, DEFAULT_PROJECT_GROUP);
  if (!plan) return false;
  const previousFolded = foldedGroups();
  animateLayout();
  batch(() => {
    setProjectsGroupLocally(plan.projectIds, plan.nextGroup);
    if (plan.oldGroup in previousFolded) {
      const nextFolded = { ...previousFolded };
      nextFolded[plan.nextGroup] = Boolean(previousFolded[plan.oldGroup]);
      delete nextFolded[plan.oldGroup];
      foldedGroups.set(nextFolded);
    }
  });
  const host = hostConfig();
  if (!host) return true;
  for (const id of plan.projectIds) {
    enqueueOptimisticMutation(host, { kind: "move-project-group", projectId: id, group: plan.nextGroup });
  }
  return true;
}

export async function dissolveSidebarGroup(groupName: string): Promise<boolean> {
  const plan = planGroupDissolve(activeProjects(), groupName, DEFAULT_PROJECT_GROUP);
  if (!plan) return false;
  const previousFolded = foldedGroups();
  animateLayout();
  batch(() => {
    setProjectsGroupLocally(plan.projectIds, null);
    if (plan.groupName in previousFolded) {
      const nextFolded = { ...previousFolded };
      delete nextFolded[plan.groupName];
      foldedGroups.set(nextFolded);
    }
    if (editingGroupName() === plan.groupName) editingGroupName.set(null);
  });
  const host = hostConfig();
  if (!host) return true;
  for (const id of plan.projectIds) {
    enqueueOptimisticMutation(host, { kind: "move-project-group", projectId: id, group: null });
  }
  return true;
}

export async function loadProjectBranches(projectId: string): Promise<ProjectBranchesResponse> {
  const host = hostConfig();
  if (!host) throw new Error(t("storeProjects.notConnected"));
  try {
    return await fetchProjectBranches(host, projectId);
  } catch (err) {
    throw new Error(errorText(err));
  }
}

export async function loadGithubRepos(q?: string): Promise<GithubReposResponse> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  if (!host) throw new Error(t("githubRepo.notConnected"));
  return fetchGithubRepos(host, {
    ...(teamId ? { teamId } : {}),
    ...(q?.trim() ? { q: q.trim() } : {}),
  });
}

export async function updateProjectBaseBranch(
  projectId: string,
  baseBranch: string | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const host = hostConfig();
  if (!host) return { ok: false, error: t("storeProjects.notConnected") };
  try {
    await patchProject(host, projectId, { baseBranch });
    bootstrapData.update((data) =>
      data
        ? {
            ...data,
            projects: data.projects.map((p) =>
              p.id === projectId ? { ...p, baseBranch } : p,
            ),
          }
        : data,
    );
    showToast(baseBranch ? t("storeProjects.branchUpdated", { branch: baseBranch }) : t("storeProjects.branchReset"));
    return { ok: true };
  } catch (err) {
    const message = errorText(err);
    showToast(t("storeProjects.branchSaveFailed", { message }));
    return { ok: false, error: message };
  }
}

export function openProjectSettings(projectId: string) {
  settingsProjectId.set(projectId);
  openSettings("projects");
}

export async function updateProjectGitSettingsResult(
  projectId: string,
  patch: PatchProjectInput,
): Promise<HostActionResult> {
  const host = hostConfig();
  if (!host) return { ok: false, error: t("storeProjects.notConnected") };
  const previous = bootstrapData()?.projects.find((p) => p.id === projectId);
  bootstrapData.update((data) =>
    data
      ? {
          ...data,
          projects: data.projects.map((p) => (p.id === projectId ? { ...p, ...patch } : p)),
        }
      : data,
  );
  try {
    const updated = await patchProject(host, projectId, patch);
    if (updated && typeof updated === "object") {
      bootstrapData.update((data) =>
        data
          ? {
              ...data,
              projects: data.projects.map((p) =>
                p.id === projectId ? { ...p, ...(updated as Partial<CairnProject>) } : p,
              ),
            }
          : data,
      );
    }
    const targetMachineId = patch.preferredMachineId ?? patch.localMachineId ?? null;
    const curData = bootstrapData();
    const updatedProject = curData?.projects.find((p) => p.id === projectId) ?? previous ?? null;
    const warning = targetMachineId
      ? evaluateRunnerSwitchWarning({
          machine: curData?.machines.find((m) => m.id === targetMachineId) ?? null,
          activeModel: resolveActiveRunnerModel({
            project: updatedProject,
            selectedModel: selectedModelChoice(),
            bootstrap: curData,
          }),
          configuredProviders: curData?.providers?.providers,
        })
      : null;
    if (warning) {
      const toast = runnerSwitchToast(warning, "project", openSettings);
      showToast(toast.message, toast.options);
    } else {
      showToast(t("storeProjects.gitSaved"));
    }
    return { ok: true };
  } catch (err) {
    if (previous) {
      bootstrapData.update((data) =>
        data
          ? {
              ...data,
              projects: data.projects.map((p) => (p.id === projectId ? previous : p)),
            }
          : data,
      );
    }
    const message = errorText(err);
    showToast(message ? t("storeGit.notSaved", { message }) : t("storeProjects.gitSaveFailed"), { tone: "error" });
    return { ok: false, error: message };
  }
}

export async function updateProjectGitSettings(
  projectId: string,
  patch: PatchProjectInput,
): Promise<boolean> {
  return (await updateProjectGitSettingsResult(projectId, patch)).ok;
}

export function groupedProjects(): { name: string; projects: CairnProject[] }[] {
  const buckets = new Map<string, CairnProject[]>();
  for (const project of applySidebarProjectOrder(activeProjects(), projectOrder())) {
    const key = projectGroupName(project);
    const list = buckets.get(key) ?? [];
    list.push(project);
    buckets.set(key, list);
  }
  if (buckets.size === 0) return [{ name: DEFAULT_PROJECT_GROUP, projects: [] }];
  const entries = Array.from(buckets.entries()).map(([name, projects]) => ({ name, projects }));
  entries.sort((a, b) => {
    if (a.name === DEFAULT_PROJECT_GROUP) return -1;
    if (b.name === DEFAULT_PROJECT_GROUP) return 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

export function coordinatorTodos(): CairnTodo[] {
  return sortTodosByRecencyDesc(
    activeTodos().filter((item) => !item.projectId && !isCompletedSidebarTodo(item)),
  );
}

export function sidebarTodosForProject(projectId: string): CairnTodo[] {
  return sortTodosByRecencyDesc(
    activeTodos().filter((t) => t.projectId === projectId && !isCompletedSidebarTodo(t)),
  );
}

export function todosForProject(projectId: string): CairnTodo[] {
  return sortTodosByRecencyDesc(
    activeTodos().filter(
      (t) => t.projectId === projectId && ["needs_input", "working"].includes(todoSection(t)),
    ),
  );
}

export type CreateProjectResult = { ok: true; id: string } | { ok: false; error: string };

export async function createNewProjectResult(
  input: CreateProjectInput | string,
  icon?: string,
): Promise<CreateProjectResult> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const req: CreateProjectInput = typeof input === "string" ? { name: input, icon } : input;
  const clean = req.name.trim();
  if (!host || !teamId) return { ok: false, error: t("storeProjects.notConnected") };
  if (!clean) return { ok: false, error: t("storeProjects.createFailed", { message: "" }).replace(/[:：]\s*$/, "") };
  try {
    const created = await createProject(host, teamId, { ...req, name: clean });
    if (req.icon || req.color || req.group || req.description) {
      await patchProject(host, created.id, {
        ...(req.icon ? { icon: req.icon } : {}),
        ...(req.color ? { color: req.color } : {}),
        ...(req.group?.trim() ? { group: req.group.trim() } : {}),
        ...(req.description?.trim() ? { description: req.description.trim() } : {}),
      }).catch((err) => showToast(t("storeProjects.createdIconFailed", { message: errorText(err) })));
    }
    await sessionBridge.refreshBootstrapQuiet();
    return { ok: true, id: created.id };
  } catch (err) {
    return { ok: false, error: t("storeProjects.createFailed", { message: errorText(err) }) };
  }
}

export async function createNewProject(
  input: CreateProjectInput | string,
  icon?: string,
): Promise<string | null> {
  const result = await createNewProjectResult(input, icon);
  if (!result.ok) {
    showToast(result.error);
    return null;
  }
  return result.id;
}

export async function browseProjectFolder(): Promise<string | null> {
  const host = hostConfig();
  if (!host) return null;
  try {
    return await pickLocalFolder(host);
  } catch (err) {
    showToast(t("storeProjects.folderPickerFailed", { message: errorText(err) }));
    return null;
  }
}
