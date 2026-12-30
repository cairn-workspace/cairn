import { cleanup, computed, effect } from "nsh";
import { isTaskAppLive, type TaskApp, type TaskAppAction, taskAppNoteScope } from "../../../../../packages/shared/src/protocol/task-app";
import { actOnTodoApp } from "../../api/cairn-client";
import { t } from "../../i18n";
import { taskAppReason, taskAppTitle } from "../../lib/task-app";
import { showToast } from "../../lib/toast";
import { selfMachineId } from "./local-host";
import { openTaskApp } from "./panels";
import { activeTodos, bootstrapData, errorText, hostConfig, rightOpen, rightTabs } from "./state";
import { sendTaskThreadMessage } from "./task-threads";

const KEEP_EVERY_MS = 5 * 60_000;
const FENCE = "```";

export const taskAppOf = (todoId: string): TaskApp | null => activeTodos().find((todo) => todo.id === todoId)?.app ?? null;

export const appNoteId = taskAppNoteScope;

export const runsHere = (app: Pick<TaskApp, "machineId">): boolean => app.machineId === selfMachineId();

export async function actOnApp(todoId: string, action: TaskAppAction): Promise<boolean> {
  const host = hostConfig();
  if (!host) return false;
  try {
    const app = await actOnTodoApp(host, todoId, action);
    const data = bootstrapData();
    if (data && hostConfig() === host)
      bootstrapData.set({ ...data, todos: data.todos.map((todo) => (todo.id === todoId ? { ...todo, app } : todo)) });
    return true;
  } catch (err) {
    showToast(t("taskApp.actionFailed", { message: errorText(err) }), { tone: "error" });
    return false;
  }
}

export async function tryApp(todoId: string): Promise<void> {
  openTaskApp(todoId);
  await actOnApp(todoId, "start");
}

export async function fixApp(todoId: string): Promise<void> {
  const app = taskAppOf(todoId);
  if (!app?.failure) return;
  const said = t("taskApp.fixMessage", { name: app.name, what: taskAppTitle(app), reason: taskAppReason(app.failure) });
  const output = app.failure.output.join("\n");
  if (!(await sendTaskThreadMessage(todoId, output ? `${said}\n\n${FENCE}\n${output}\n${FENCE}` : said))) return;
  await actOnApp(todoId, "fix");
}

export function followTaskApps() {
  const watched = computed(() =>
    rightOpen()
      ? rightTabs()
          .flatMap((tab) => (tab.kind === "app" && tab.todoId && isTaskAppLive(taskAppOf(tab.todoId)?.status ?? "stopped") ? [tab.todoId] : []))
          .join()
      : "",
  );
  effect(() => {
    const ids = watched().split(",").filter(Boolean);
    if (ids.length === 0) return;
    const keep = () => {
      const host = hostConfig();
      if (host) for (const id of ids) void actOnTodoApp(host, id, "keep").catch(() => {});
    };
    keep();
    const timer = setInterval(keep, KEEP_EVERY_MS);
    cleanup(() => clearInterval(timer));
  });
}
