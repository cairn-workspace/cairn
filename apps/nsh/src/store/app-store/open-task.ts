import { effect, signal, untracked } from "nsh";
import { hostCacheKey, readOpenTask, writeOpenTask } from "../../lib/offline-cache";
import { activeTaskTodo, openTaskTab } from "./panels";
import { activeTodos, bootstrapData, hostConfig, rightOpen } from "./state";

export function keepOpenTask() {
  let restoring = "";
  const restored = signal("");
  effect(() => {
    const host = hostConfig();
    if (!host || !bootstrapData()) return;
    const key = hostCacheKey(host);
    if (restored() === key) return writeOpenTask(key, activeTaskTodo()?.id ?? null);
    if (restoring === key) return;
    restoring = key;
    void readOpenTask(key).then((id) => {
      if (restoring !== key) return;
      const todo = untracked(activeTodos).find((t) => t.id === id);
      if (todo && !untracked(rightOpen)) openTaskTab(todo);
      restored.set(key);
    });
  });
}
