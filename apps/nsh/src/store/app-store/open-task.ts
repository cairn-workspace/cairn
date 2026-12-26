import { effect, signal, untracked } from "nsh";
import { hostCacheKey, readOpenTask, writeOpenTask } from "../../lib/offline-cache";
import { activeRightTabObj, openTaskTab } from "./panels";
import { activeTodos, bootstrapData, hostConfig, rightOpen, selectedHost } from "./state";

function openTaskTabTodoId(): string | null {
  if (!rightOpen()) return null;
  const tab = activeRightTabObj();
  if (tab?.kind !== "task-thread" || !tab.todoId) return null;
  return activeTodos().some((t) => t.id === tab.todoId) ? tab.todoId : null;
}

export function keepOpenTask() {
  let restoring = "";
  const restored = signal("");
  effect(() => {
    const host = selectedHost() ?? hostConfig();
    if (!host || !bootstrapData()) return;
    const key = hostCacheKey(host);
    if (restored() === key) return writeOpenTask(key, openTaskTabTodoId());
    if (restoring === key) return;
    restoring = key;
    void readOpenTask(key).then((id) => {
      if (restoring !== key) return;
      const todo = id ? untracked(activeTodos).find((t) => t.id === id) : undefined;
      if (todo && !untracked(rightOpen)) openTaskTab(todo);
      restored.set(key);
    });
  });
}
