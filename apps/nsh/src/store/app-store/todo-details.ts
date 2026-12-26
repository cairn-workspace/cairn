import { fetchTodoDetail } from "../../api/cairn-client";
import { hostCacheKey, persistTodoDetail } from "../../lib/offline-cache";
import { detailOf } from "../../lib/todo-detail";
import { activeTodos, hostConfig, todoDetails } from "./state";

const flights = new Map<string, Promise<void>>();

export function ensureTodoDetail(todoId: string): Promise<void> {
  const host = hostConfig();
  const todo = activeTodos().find((candidate) => candidate.id === todoId);
  if (host === null || todo === undefined) return Promise.resolve();
  if (typeof todo.spec === "string" && todo.spec.length > 0) return Promise.resolve();
  const cached = todoDetails()[todoId];
  if (cached !== undefined && cached.v === todo.v) return Promise.resolve();
  const running = flights.get(todoId);
  if (running !== undefined) return running;
  const flight = (async () => {
    try {
      const record = await fetchTodoDetail(host, todoId);
      const detail = detailOf(record);
      if (detail !== null) {
        todoDetails.update((prev) => ({ ...prev, [todoId]: detail }));
        await persistTodoDetail(hostCacheKey(host), record).catch(() => {});
      }
    } catch {
      return;
    } finally {
      flights.delete(todoId);
    }
  })();
  flights.set(todoId, flight);
  return flight;
}
