import type { CairnTodo } from "../api/types";
import { t } from "../i18n";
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
    waiting && { id: "waiting", icon: "help", label: t("start.handleWaiting", { title: waiting.title }), open: waiting },
    latest && { id: "continue", icon: "clock", label: t("start.continueTask", { title: latest.title }), open: latest },
    running > 1 && {
      id: "running",
      icon: "list-checks",
      label: t("start.summarizeRunningLabel", { count: running }),
      prompt: t("start.summarizeRunningPrompt"),
    },
    input.projectId === null
      ? { id: "plan", icon: "calendar", label: t("start.planToday"), prompt: t("start.planToday") }
      : input.hasRepo && {
          id: "changes",
          icon: "git-branch",
          label: t("start.recentChangesLabel"),
          prompt: t("start.recentChangesPrompt"),
        },
    input.projectId !== null &&
      !input.hasRepo && {
        id: "goal",
        icon: "target",
        label: t("start.setProjectGoalLabel"),
        prompt: t("start.setProjectGoalPrompt"),
      },
  ];
  return all.filter((item): item is StartSuggestion => Boolean(item)).slice(0, LIMIT);
}
