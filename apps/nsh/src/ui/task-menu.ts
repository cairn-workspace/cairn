import { Clipboard, type ContextMenuEvent, signal } from "nsh";
import { AlertDialog } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import { canMoveTodoProject } from "../../../../packages/shared/src/phase";
import { moveTodo, renameTodo } from "../api/cairn-client";
import type { CairnTodo } from "../api/types";
import { epochMs } from "../lib/format";
import { threadLink, type ThreadLinkTarget } from "../lib/thread-link";
import { stepThread } from "../lib/thread-steps";
import { childrenOf } from "../lib/work-trace";
import { helperState } from "../components/WorkTrace";
import { activeProjects, activeTaskTodo, groupedProjects, hostConfig, inspectTaskThreadHelper, openNativeMenu, openTaskTab, refreshBootstrapQuiet, runTodoAction, showToast, taskThreadOf, todosForProject } from "../store/app-store";
import { withHost } from "../store/app-store/state";
import { taskAccountItem } from "./task-account-menu";

export const renamingTask = signal<CairnTodo | null>(null);

export async function renameTask(todoId: string, title: string): Promise<boolean> {
  const host = hostConfig();
  if (!host) return false;
  try {
    await renameTodo(host, todoId, title);
    await refreshBootstrapQuiet();
    return true;
  } catch {
    showToast("任务没有改名，请检查连接后再试");
    return false;
  }
}

export function renameCurrentTask() {
  const todo = activeTaskTodo();
  if (todo) renamingTask.set(todo);
}

export function stepTask(by: 1 | -1) {
  const tasks = groupedProjects().flatMap((group) => group.projects.flatMap((project) => todosForProject(project.id)));
  const current = activeTaskTodo();
  const at = current ? tasks.findIndex((task) => task.id === current.id) : -1;
  const next = stepThread(tasks, at, by);
  if (next) openTask(next);
}

async function confirmAndDelete(todo: CairnTodo) {
  const res = await AlertDialog.show({
    title: "删除任务",
    description: `确定要永久删除「${todo.title}」吗？此操作无法撤销。`,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "delete", label: "删除", role: "destructive" },
    ],
  });
  if (res.action === "delete") await runTodoAction(todo.id, "delete");
}

export function copyThreadLink(view: ThreadLinkTarget) {
  const host = hostConfig();
  if (!host) return;
  void Clipboard.writeText(threadLink(host.url, view));
  showToast("已复制链接", { tone: "ok" });
}

export function openTask(todo: Pick<CairnTodo, "id" | "title" | "projectId">) {
  openTaskTab(todo);
}

function movesTo(todo: CairnTodo) {
  const places = activeProjects();
  const state = {
    phase: todo.phase ?? "",
    latestBuildId: todo.latestBuildId ?? null,
    lastRunAt: epochMs(todo.lastRunAt) ?? null,
    hasChanges: todo.hasChanges ?? false,
    hasPlan: todo.hasPlan ?? false,
    sourceKind: todo.sourceKind,
  };
  if (places.length < 2 || !canMoveTodoProject(state)) return null;
  return {
    label: "移到项目",
    symbol: "folder",
    submenu: places.map((project) => ({
      label: project.name,
      checked: project.id === todo.projectId,
      onSelect: () => void moveTask(todo, project.id, project.name),
    })),
  };
}

async function moveTask(todo: CairnTodo, projectId: string, name: string) {
  if (projectId === todo.projectId) return;
  if (!(await withHost("任务没有移动", (host) => moveTodo(host, todo.id, projectId)))) return;
  await refreshBootstrapQuiet();
  showToast(`已移到「${name}」`, { tone: "ok" });
}

function helpersOf(todo: CairnTodo): MenuItem | null {
  const thread = taskThreadOf(todo.id);
  const sessions = childrenOf(thread.sessionId ?? "", thread.helperSessions);
  if (sessions.length === 0 && thread.nativeAgents.length === 0) return null;
  return {
    label: "助手",
    symbol: "person.2",
    submenu: [
      ...sessions.map((helper) => ({
        label: `${helper.runtime} · ${helperState(helper.status)} · ${helper.id.slice(-6)}`,
        onSelect: () => {
          openTask(todo);
          void inspectTaskThreadHelper(todo.id, helper);
        },
      })),
      ...thread.nativeAgents.map((path) => ({ label: `内置 · ${path.join(" / ")}`, disabled: true })),
    ],
  };
}

export function taskMenuItems(todo: CairnTodo): (MenuItem | null)[] {
  return [
    { label: "重命名…", symbol: "pencil", onSelect: () => renamingTask.set(todo) },
    movesTo(todo),
    taskAccountItem(todo),
    helpersOf(todo),
    { label: "停止并完成", symbol: "checkmark.circle", onSelect: () => void runTodoAction(todo.id, "stop-and-done") },
    { label: "归档任务", symbol: "archivebox", onSelect: () => void runTodoAction(todo.id, "archive") },
    { type: "separator" },
    { label: "复制链接", symbol: "link", onSelect: () => copyThreadLink({ kind: "task", todoId: todo.id }) },
    { label: "复制任务标题", symbol: "doc.on.doc", onSelect: () => void Clipboard.writeText(todo.title) },
    { label: "复制任务 ID", symbol: "number", onSelect: () => void Clipboard.writeText(todo.id) },
    { type: "separator" },
    { label: "删除任务…", symbol: "trash", destructive: true, onSelect: () => void confirmAndDelete(todo) },
  ];
}

export function openTaskMenu(todo: CairnTodo, e?: Pick<ContextMenuEvent, "pagePosition">) {
  openNativeMenu([{ label: "打开任务详情", symbol: "arrow.up.right.square", onSelect: () => openTask(todo) }, ...taskMenuItems(todo)], e?.pagePosition);
}
