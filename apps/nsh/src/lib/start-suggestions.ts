import type { CairnTodo } from "../api/types";
import { phaseTone } from "./format";

export type StartSuggestion = { id: string; icon: string; label: string } & (
  | { open: CairnTodo }
  | { prompt: string }
);

const LIMIT = 3;
const lastActive = (todo: CairnTodo) => (todo.lastRunAt ? new Date(todo.lastRunAt).getTime() || 0 : 0);
const waits = (todo: CairnTodo) => todo.section === "needs_input" || phaseTone(todo.phase) === "waiting";
const runs = (todo: CairnTodo) => phaseTone(todo.phase) === "running";

export function startSuggestions(input: {
  todos: readonly CairnTodo[];
  projectId: string | null;
  hasRepo: boolean;
}): StartSuggestion[] {
  const todos = input.todos
    .filter((todo) => !todo.archivedAt && (input.projectId === null || todo.projectId === input.projectId))
    .sort((a, b) => lastActive(b) - lastActive(a));
  const waiting = todos.find(waits);
  const latest = todos.find((todo) => todo !== waiting && lastActive(todo) > 0);
  const running = todos.filter(runs).length;
  const all: (StartSuggestion | false | undefined)[] = [
    waiting && { id: "waiting", icon: "help", label: `处理「${waiting.title}」`, open: waiting },
    latest && { id: "continue", icon: "clock", label: `继续「${latest.title}」`, open: latest },
    running > 1 && { id: "running", icon: "list-checks", label: `总结进行中的 ${running} 个任务`, prompt: "总结正在进行的任务：各自做到哪一步，有没有卡住" },
    input.projectId === null
      ? { id: "plan", icon: "calendar", label: "梳理今日待办", prompt: "梳理今日待办" }
      : input.hasRepo && { id: "changes", icon: "git-branch", label: "看看最近的改动", prompt: "看看这个项目最近的改动" },
    input.projectId !== null && !input.hasRepo && { id: "goal", icon: "target", label: "一起定下这个项目的目标", prompt: "帮我定下这个项目的目标和第一步" },
  ];
  return all.filter((item): item is StartSuggestion => Boolean(item)).slice(0, LIMIT);
}
