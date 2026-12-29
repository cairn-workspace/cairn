import { toolResultValue } from "../../../../packages/shared/src/tools/tool-result";
import type { CairnMessage, CairnTodo } from "../api/types";
import { reportedTaskOf } from "./reported-tasks";
import { calledTool, isStoredCall, obj, str } from "./work-trace";

const TASK_TOOLS = new Set(["create_todo", "dispatch_task"]);

export interface PlacedTasks {
  before: Map<string, CairnTodo[]>;
  trailing: CairnTodo[];
  calls: Set<string>;
}

const startedBy = (msg: CairnMessage): string | null => {
  if (!isStoredCall(msg)) return null;
  const call = obj(obj(msg.content).call);
  if (call.isError === true || !TASK_TOOLS.has(calledTool(str(call.name), call.arguments).name)) return null;
  return str(obj(toolResultValue(call.result)).id) || null;
};

export const startedIn = (messages: readonly CairnMessage[]): string[] => messages.flatMap((msg) => startedBy(msg) ?? []);

export function placeStartedTasks(messages: CairnMessage[], todos: CairnTodo[], folded: ReadonlySet<string>): PlacedTasks {
  const known = new Map(todos.filter((t) => !t.archivedAt).map((t) => [t.id, t]));
  const before = new Map<string, CairnTodo[]>();
  const calls = new Set<string>();
  let waiting: CairnTodo[] = [];
  for (const msg of messages) {
    if (folded.has(msg.id) || reportedTaskOf(msg.content, msg.id)) continue;
    if (!isStoredCall(msg)) {
      if (waiting.length) before.set(msg.id, waiting);
      waiting = [];
      continue;
    }
    const todo = known.get(startedBy(msg) ?? "");
    if (!todo) continue;
    known.delete(todo.id);
    waiting.push(todo);
    calls.add(msg.id);
  }
  return { before, trailing: waiting, calls };
}
