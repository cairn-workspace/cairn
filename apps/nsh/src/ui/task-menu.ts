import { Clipboard, type ContextMenuEvent } from "nsh";
import { AlertDialog } from "nsh/base";
import type { CairnTodo } from "../api/types";
import { openNativeMenu, runTodoAction, selectView } from "../store/app-store";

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

export function openTask(todo: CairnTodo) {
  selectView({ kind: "worker", todoId: todo.id, projectId: todo.projectId });
}

export function openTaskMenu(todo: CairnTodo, e: ContextMenuEvent) {
  openNativeMenu(
    [
      { label: "打开任务详情", symbol: "arrow.up.right.square", onSelect: () => openTask(todo) },
      {
        label: "停止并完成",
        symbol: "checkmark.circle",
        onSelect: () => void runTodoAction(todo.id, "stop-and-done"),
      },
      { label: "归档任务", symbol: "archivebox", onSelect: () => void runTodoAction(todo.id, "archive") },
      { type: "separator" },
      { label: "复制任务标题", symbol: "doc.on.doc", onSelect: () => void Clipboard.writeText(todo.title) },
      { label: "复制任务 ID", symbol: "number", onSelect: () => void Clipboard.writeText(todo.id) },
      { type: "separator" },
      { label: "删除任务…", symbol: "trash", destructive: true, onSelect: () => void confirmAndDelete(todo) },
    ],
    e.pagePosition,
  );
}
