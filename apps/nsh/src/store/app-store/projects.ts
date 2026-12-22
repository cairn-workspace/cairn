import { showToast } from "../../lib/toast";
import { applySidebarProjectOrder, SIDEBAR_PROJECT_ORDER_KEY } from "../../../../../packages/shared/src/sidebar-project-order";
import { batch, signal, Storage } from "nsh";
import { createProject, fetchProjectBranches, patchProject, pickLocalFolder, fetchProjectBranchNames } from "../../api/cairn-client";
import type { CairnProject, CairnProjectBranchesResponse, CairnTodo, CreateProjectInput, PatchProjectInput, ProjectBranchesResponse } from "../../api/types";
import { hostConfig, bootstrapData, settingsProjectId, animateLayout, activeProjects, activeTodos, errorText, sessionBridge } from "./state";
import { openSettings } from "./settings";

export function todoSection(t: CairnTodo): string {
  const raw = (t.section ?? "").trim();
  if (raw) return raw;
  const p = (t.phase ?? "").toLowerCase();
  if (p.includes("wait") || p.includes("ask") || p.includes("need")) return "needs_input";
  if (p.includes("fail") || p.includes("error")) return "failed";
  if (p.includes("run") || p.includes("work") || p.includes("plan") || p.includes("build")) return "working";
  if (p.includes("done") || p.includes("complete") || p.includes("merged") || p.includes("landed")) return "resolved";
  return "up_next";
}

const SIDEBAR_TASK_SECTIONS = new Set(["needs_input", "working"]);

export function tasksBySection(): {
  id: string;
  label: string;
  tone: "waiting" | "error" | "running" | "done";
  items: CairnTodo[];
}[] {
  const defs: { id: string; label: string; tone: "waiting" | "error" | "running" | "done" }[] = [
    { id: "failed", label: "失败", tone: "error" },
    { id: "needs_input", label: "待你回答", tone: "waiting" },
    { id: "working", label: "进行中", tone: "running" },
    { id: "up_next", label: "待开始", tone: "done" },
    { id: "resolved", label: "已解决", tone: "done" },
  ];
  const buckets = new Map<string, CairnTodo[]>();
  for (const t of activeTodos()) {
    const sec = todoSection(t);
    const list = buckets.get(sec) ?? [];
    list.push(t);
    buckets.set(sec, list);
  }
  return defs.map((d) => ({ ...d, items: buckets.get(d.id) ?? [] })).filter((g) => g.items.length > 0);
}

export const DEFAULT_PROJECT_GROUP = "项目";

export const projectOrder = signal<readonly string[]>([]);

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
  patchProject(host, projectId, { group: nextGroup }).catch(() => {
    setProjectGroupLocally(projectId, fromGroup === DEFAULT_PROJECT_GROUP ? null : fromGroup);
    showToast("无法移动项目，请重试");
  });
}

function setProjectGroupLocally(projectId: string, group: string | null) {
  bootstrapData.update((data) =>
    data ? { ...data, projects: data.projects.map((p) => (p.id === projectId ? { ...p, group } : p)) } : data,
  );
}

export async function loadProjectBranches(projectId: string): Promise<ProjectBranchesResponse> {
  const host = hostConfig();
  if (!host) throw new Error("未连接到服务器");
  try {
    return await fetchProjectBranches(host, projectId);
  } catch (err) {
    throw new Error(errorText(err));
  }
}

export async function updateProjectBaseBranch(
  projectId: string,
  baseBranch: string | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const host = hostConfig();
  if (!host) return { ok: false, error: "未连接到服务器" };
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
    showToast(baseBranch ? `已将目标分支更新为 ${baseBranch}` : "已恢复使用默认分支");
    return { ok: true };
  } catch (err) {
    const message = errorText(err);
    showToast(`保存目标分支失败：${message}`);
    return { ok: false, error: message };
  }
}

export function openProjectSettings(projectId: string) {
  settingsProjectId.set(projectId);
  openSettings("projects");
}

export const projectBranches = signal<Record<string, CairnProjectBranchesResponse>>({});

const loadingProjectBranches = new Set<string>();

export async function loadProjectBranchNames(projectId: string) {
  const host = hostConfig();
  if (!host || loadingProjectBranches.has(projectId)) return;
  loadingProjectBranches.add(projectId);
  try {
    const res = await fetchProjectBranchNames(host, projectId);
    projectBranches.update((prev) => ({ ...prev, [projectId]: res }));
  } catch {
  } finally {
    loadingProjectBranches.delete(projectId);
  }
}

export async function updateProjectGitSettings(
  projectId: string,
  patch: PatchProjectInput,
): Promise<boolean> {
  const host = hostConfig();
  if (!host) return false;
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
    showToast("Git 设置已保存");
    return true;
  } catch {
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
    showToast("保存 Git 设置失败，请重试");
    return false;
  }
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

export function todosForProject(projectId: string): CairnTodo[] {
  return activeTodos().filter((t) => t.projectId === projectId && SIDEBAR_TASK_SECTIONS.has(todoSection(t)));
}

export async function createNewProject(
  input: CreateProjectInput | string,
  icon?: string,
): Promise<boolean> {
  const host = hostConfig();
  const teamId = bootstrapData()?.teamId;
  const req: CreateProjectInput = typeof input === "string" ? { name: input, icon } : input;
  const clean = req.name.trim();
  if (!host || !teamId || !clean) return false;
  try {
    const created = await createProject(host, teamId, { ...req, name: clean });
    if (created?.id && (req.icon || req.color || req.group || req.description)) {
      await patchProject(host, created.id, {
        ...(req.icon ? { icon: req.icon } : {}),
        ...(req.color ? { color: req.color } : {}),
        ...(req.group?.trim() ? { group: req.group.trim() } : {}),
        ...(req.description?.trim() ? { description: req.description.trim() } : {}),
      }).catch((err) => showToast(`项目已创建，但图标没有保存：${errorText(err)}`));
    }
    await sessionBridge.refreshBootstrapQuiet();
    return true;
  } catch (err) {
    showToast(`创建项目失败：${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export async function browseProjectFolder(): Promise<string | null> {
  const host = hostConfig();
  if (!host) return null;
  try {
    return await pickLocalFolder(host);
  } catch (err) {
    showToast(`打开文件夹选择器失败：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
