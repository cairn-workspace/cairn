import type { PopupItems } from "../lib/popup-menu";
import { Clipboard, type ContextMenuEvent, signal } from "nsh";
import { AlertDialog } from "nsh/base";
import type { ActiveView, CairnTodo } from "../api/types";
import { threadLink } from "../lib/thread-link";
import { stepThread } from "../lib/thread-steps";
import { t } from "../i18n";
import { quotaResumeArmed } from "../lib/task-standing";
import { activeTaskTodo, groupedProjects, hostConfig, isTodoManualUnread, openNativeMenu, openTaskTab, runTodoAction, selectView, showToast, todosForProject, toggleTodoManualUnread, toggleTodoQuotaResume } from "../store/app-store";
import { enqueueOptimisticMutation } from "../store/app-store/mutation-outbox";
import { startUpNextTodo } from "../store/app-store/session-actions";

export const renamingTask = signal<CairnTodo | null>(null);

export async function renameTask(todoId: string, title: string): Promise<boolean> {
  const host = hostConfig();
  if (!host) return false;
  enqueueOptimisticMutation(host, { kind: "rename-todo", todoId, title });
  return true;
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
    title: t("ui.taskMenu.deleteTitle"),
    description: t("ui.taskMenu.deleteDesc", { title: todo.title }),
    actions: [
      { id: "cancel", label: t("ui.taskMenu.cancel"), role: "cancel" },
      { id: "delete", label: t("ui.taskMenu.delete"), role: "destructive" },
    ],
  });
  if (res.action === "delete") await runTodoAction(todo.id, "delete");
}

export function copyThreadLink(view: ActiveView) {
  const host = hostConfig();
  if (!host) return;
  void Clipboard.writeText(threadLink(host.url, view));
  showToast(t("ui.taskMenu.copiedLink"), { tone: "ok" });
}

export function openTask(todo: Pick<CairnTodo, "id" | "title" | "projectId">) {
  openTaskTab(todo);
}

export function quotaResumeMenuItems(todo: CairnTodo) {
  if (!todo.quotaWait || todo.phase === "done" || todo.phase === "cancelled") return [];
  const armed = quotaResumeArmed(todo);
  return [
    {
      label: armed ? t("ui.taskMenu.cancelAutoResume") : t("ui.taskMenu.enableAutoResume"),
      symbol: armed ? "clock.badge.xmark" : "clock.arrow.circlepath",
      onSelect: () => void toggleTodoQuotaResume(todo.id, !armed),
    },
  ];
}

interface TodoRouteOverrideHint {
  deferredStart?: {
    reason?: string | null;
  } | null;
}

function deferredStartReasonOf(todo: CairnTodo): string | null {
  const raw = (todo as CairnTodo & { routeOverride?: TodoRouteOverrideHint | null }).routeOverride;
  const reason = raw?.deferredStart?.reason;
  return typeof reason === "string" && reason.length > 0 ? reason : null;
}

function upNextStartMenuItems(todo: CairnTodo): PopupItems {
  if (todo.archivedAt != null || todo.section !== "up_next") return [];
  if (todo.oarSessionId) return [];
  if (todo.phase && todo.phase !== "pending" && todo.phase !== "failed") return [];
  const startItem = {
    label: t("taskMenu.startUpNext"),
    symbol: "play.fill" as const,
    onSelect: () => void startUpNextTodo(todo.id),
  };
  if (deferredStartReasonOf(todo) === "runner_memory_low") {
    return [
      startItem,
      {
        label: t("taskMenu.deferredRunnerMemoryLow"),
        disabled: true,
      },
    ];
  }
  return [startItem];
}

export function taskMenuItems(todo: CairnTodo, opts?: { inTaskTab?: boolean }): PopupItems {
  return [
    ...upNextStartMenuItems(todo),
    {
      label: t("ui.taskMenu.openDetails"),
      symbol: "arrow.up.right.square",
      onSelect: () =>
        opts?.inTaskTab
          ? selectView({ kind: "worker", todoId: todo.id, projectId: todo.projectId ?? null })
          : openTask(todo),
    },
    { label: t("ui.taskMenu.renameEllipsis"), symbol: "pencil", onSelect: () => renamingTask.set(todo) },
    {
      label: isTodoManualUnread(todo.id) ? t("taskMenu.markRead") : t("taskMenu.markUnread"),
      symbol: isTodoManualUnread(todo.id) ? "envelope.open" : "envelope.badge",
      onSelect: () => toggleTodoManualUnread(todo.id),
    },
    ...quotaResumeMenuItems(todo),
    {
      label: t("ui.taskMenu.stopAndDone"),
      symbol: "checkmark.circle",
      onSelect: () => void runTodoAction(todo.id, "stop-and-done"),
    },
    todo.archivedAt != null
      ? { label: t("ui.taskMenu.restore"), symbol: "arrow.uturn.backward", onSelect: () => void runTodoAction(todo.id, "unarchive") }
      : { label: t("ui.taskMenu.archive"), symbol: "archivebox", onSelect: () => void runTodoAction(todo.id, "archive") },
    { type: "separator" },
    { label: t("ui.taskMenu.copyLink"), symbol: "link", onSelect: () => copyThreadLink({ kind: "worker", todoId: todo.id }) },
    { label: t("ui.taskMenu.copyTitle"), symbol: "doc.on.doc", onSelect: () => void Clipboard.writeText(todo.title) },
    { label: t("ui.taskMenu.copyId"), symbol: "number", onSelect: () => void Clipboard.writeText(todo.id) },
    { type: "separator" },
    { label: t("ui.taskMenu.deleteEllipsis"), symbol: "trash", destructive: true, onSelect: () => void confirmAndDelete(todo) },
  ];
}

export function openTaskMenu(todo: CairnTodo, e?: Pick<ContextMenuEvent, "pagePosition">) {
  openNativeMenu(taskMenuItems(todo), e?.pagePosition ?? { x: 0, y: 0 });
}
