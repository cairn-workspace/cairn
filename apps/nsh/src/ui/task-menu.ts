import { Clipboard, type ContextMenuEvent, signal } from "nsh";
import { AlertDialog } from "nsh/base";
import { renameTodo } from "../api/cairn-client";
import type { ActiveView, CairnTodo } from "../api/types";
import { threadLink } from "../lib/thread-link";
import { stepThread } from "../lib/thread-steps";
import { t } from "../i18n";
import { activeTaskTodo, groupedProjects, hostConfig, isTodoManualUnread, openNativeMenu, openTaskTab, refreshBootstrapQuiet, runTodoAction, showToast, todosForProject, toggleTodoManualUnread } from "../store/app-store";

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

export function copyThreadLink(view: ActiveView) {
  const host = hostConfig();
  if (!host) return;
  void Clipboard.writeText(threadLink(host.url, view));
  showToast("已复制链接", { tone: "ok" });
}

export function openTask(todo: Pick<CairnTodo, "id" | "title" | "projectId">) {
  openTaskTab(todo);
}

export function openTaskMenu(todo: CairnTodo, e?: Pick<ContextMenuEvent, "pagePosition">) {
  openNativeMenu(
    [
      { label: "打开任务详情", symbol: "arrow.up.right.square", onSelect: () => openTask(todo) },
      { label: "重命名…", symbol: "pencil", onSelect: () => renamingTask.set(todo) },
      {
        label: isTodoManualUnread(todo.id) ? t("sidebarOptions.markRead") : t("sidebarOptions.markUnread"),
        symbol: isTodoManualUnread(todo.id) ? "envelope.open" : "envelope.badge",
        onSelect: () => toggleTodoManualUnread(todo.id),
      },
      {
        label: "停止并完成",
        symbol: "checkmark.circle",
        onSelect: () => void runTodoAction(todo.id, "stop-and-done"),
      },
      { label: "归档任务", symbol: "archivebox", onSelect: () => void runTodoAction(todo.id, "archive") },
      { type: "separator" },
      { label: "复制链接", symbol: "link", onSelect: () => copyThreadLink({ kind: "worker", todoId: todo.id }) },
      { label: "复制任务标题", symbol: "doc.on.doc", onSelect: () => void Clipboard.writeText(todo.title) },
      { label: "复制任务 ID", symbol: "number", onSelect: () => void Clipboard.writeText(todo.id) },
      { type: "separator" },
      { label: "删除任务…", symbol: "trash", destructive: true, onSelect: () => void confirmAndDelete(todo) },
    ],
    e?.pagePosition,
  );
}
