import { PREVIEW_OPEN_LINK_TYPE } from "../../../../packages/shared/src/ui-tokens/srcdoc-html";
import type { TaskApp, TaskAppFailure } from "../../../../packages/shared/src/protocol/task-app";
import { t } from "../i18n";
import { PROJECT_COLOR_NAMES, type ProjectColorName } from "./project-colors";

const TILE_COLORS = PROJECT_COLOR_NAMES.filter((name) => name !== "gray");

export function taskAppColor(name: string): ProjectColorName {
  let sum = 0;
  for (const letter of name) sum = (sum * 31 + (letter.codePointAt(0) ?? 0)) >>> 0;
  return TILE_COLORS[sum % TILE_COLORS.length] ?? "slate";
}

export const taskAppLetter = (name: string): string => ([...name.trim()][0] ?? "?").toUpperCase();

export const appUrl = (port: number): string => `http://localhost:${port}/`;

export function taskAppReason(failure: TaskAppFailure): string {
  if (failure.kind === "timeout") return t("taskApp.reason.timeout");
  return failure.reason?.replace(/^(?:Uncaught )?Error: /, "") ?? t(failure.kind === "setup" ? "taskApp.reason.setup" : "taskApp.reason.exited");
}

export function taskAppTitle(app: TaskApp): string {
  switch (app.status) {
    case "ready":
      return app.name;
    case "starting":
      return t("taskApp.startingTitle", { name: app.name });
    case "running":
      return t("taskApp.running");
    case "stopped":
      return t("taskApp.stoppedTitle", { name: app.name });
    case "failed":
      return t(app.failure?.kind === "crashed" ? "taskApp.crashed" : "taskApp.failed");
    case "fixing":
      return t("taskApp.fixingTitle", { name: app.name });
    case "gone":
      return t("taskApp.goneTitle", { name: app.name });
  }
}

export function taskAppLine(app: TaskApp, elsewhere: string | null): string {
  if (app.status === "gone") return t("taskApp.gone");
  if (elsewhere !== null) return t("taskApp.elsewhere", { computer: elsewhere });
  switch (app.status) {
    case "ready":
      return t("taskApp.kind");
    case "starting":
      return t("taskApp.starting");
    case "running":
      return t("taskApp.running");
    case "stopped":
      return t("taskApp.stopped");
    case "fixing":
      return t("taskApp.fixing");
    case "failed":
      return app.failure ? t("taskApp.failedLine", { what: taskAppTitle(app), reason: taskAppReason(app.failure) }) : taskAppTitle(app);
  }
}

export const APP_LINK_BRIDGE = `(function(){
  document.addEventListener('click', function(e){
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || a.origin === location.origin || !/^https?:$/.test(a.protocol)) return;
    e.preventDefault();
    try { window.nsh.postMessage(JSON.stringify({ type: ${JSON.stringify(PREVIEW_OPEN_LINK_TYPE)}, url: a.href })); } catch (_) {}
  }, true);
})();`;
