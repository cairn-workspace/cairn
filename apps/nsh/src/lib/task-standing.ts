import type { OarPreparing } from "../../../../packages/shared/src/protocol/stream";
import { withoutMarks } from "../../../../packages/shared/src/protocol/reply-mark";
import { isArchivedSidebarTodo, isCompletedSidebarTodo } from "../../../../packages/shared/src/ui-tokens/sidebar-task-tree";
import type { CairnTodo } from "../api/types";
import { t } from "../i18n";
import { formatQuotaWaitMoment, formatRelativeAge, formatResetMoment, phaseLabel, phaseTone } from "./format";

export function preparingLabel(preparing?: OarPreparing | null): string {
  switch (preparing?.step) {
    case "fetching":
      return t("standing.prep.fetching");
    case "worktree":
      return t("standing.prep.worktree");
    case "dependencies":
      return t("standing.prep.dependencies");
    case "starting-agent":
      return t("standing.prep.startingAgent");
    default:
      return "";
  }
}

export function formatPreparingElapsed(since?: number | null, now = Date.now()): string {
  if (typeof since !== "number" || !Number.isFinite(since)) return "";
  const totalSec = Math.max(0, Math.floor((now - since) / 1000));
  if (totalSec < 1) return "";
  if (totalSec < 60) return t("standing.elapsedSec", { sec: totalSec });
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec === 0 ? t("standing.elapsedMin", { min }) : t("standing.elapsedMinSec", { min, sec });
}

const LATIN_FONT_FIRST = "\u200e";

export function withLatinSpaces(text: string): string {
  return /^[\u3000-\u9fff\uff00-\uffef].*? [!-~]/.test(text) ? `${LATIN_FONT_FIRST}${text}` : text;
}

export const questionWords = (question: string): string => withLatinSpaces(withoutMarks(question));

const LATIN = /[A-Za-z0-9]/;
const CJK = /[\u3400-\u9fff]/;

export function joinWords(...parts: readonly string[]): string {
  return parts.reduce((text, part) => {
    const [end, start] = [text.at(-1) ?? "", part[0] ?? ""];
    const meets = (LATIN.test(end) && CJK.test(start)) || (CJK.test(end) && LATIN.test(start));
    return meets ? `${text} ${part}` : text + part;
  }, "");
}

export function mergeState(todo: CairnTodo): "shipping" | "failed" | null {
  const state = todo.phase === "waiting_merge" ? todo.ship?.state : undefined;
  return state === "shipping" || state === "failed" ? state : null;
}

function asksWhileRunning(todo: CairnTodo): boolean {
  return todo.section === "needs_input" && phaseTone(todo.phase) === "running";
}

/** A finished research task whose result waits to be read: nothing is asked. */
export function resultReady(todo: CairnTodo): boolean {
  return todo.mode === "lookup" && todo.phase === "needs_input";
}

export function taskTone(todo: CairnTodo | null | undefined): ReturnType<typeof phaseTone> {
  if (todo && isArchivedSidebarTodo(todo)) return "done";
  if (todo?.waitingOn?.on === "machine" || todo?.waitingOn?.on === "watch" || todo?.quotaWait) return "done";
  const merging = todo && todo.mergeConflict?.state !== "stuck" ? mergeState(todo) : null;
  if (merging === "shipping") return "running";
  if (todo && asksWhileRunning(todo)) return "waiting";
  return phaseTone(todo?.phase);
}

function mergeStanding(todo: CairnTodo): string {
  if (todo.mergeConflict?.state === "stuck") return t("standing.mergeConflict");
  switch (mergeState(todo)) {
    case "shipping":
      return t("standing.mergeShipping");
    case "failed":
      return t("standing.mergeFailed");
    default:
      return "";
  }
}

export function quotaResumeArmed(todo: Pick<CairnTodo, "quotaWait"> | null | undefined): boolean {
  return todo?.quotaWait?.userResumeAt != null;
}

export function quotaResumeTime(
  todo: Pick<CairnTodo, "quotaWait"> | null | undefined,
  now = Date.now(),
): string {
  const wait = todo?.quotaWait;
  if (!wait) return "";
  return formatQuotaWaitMoment(wait.userResumeAt ?? wait.probeAt, now);
}

export function watchStanding(todo: CairnTodo, now = Date.now()): string {
  const watch = todo.waitingOn?.on === "watch" ? todo.waitingOn.watch : undefined;
  if (!watch) return t("standing.watchTimer");
  if (watch.kind === "pr" && watch.prNumber !== undefined) {
    return t("standing.watchPr", { number: watch.prNumber });
  }
  const time = watch.nextRunAt !== null ? formatResetMoment(watch.nextRunAt, now) : "";
  if (watch.kind === "script") {
    return time ? t("standing.watchScriptAt", { time }) : t("standing.watchScript");
  }
  if (watch.kind === "timer") {
    return time ? t("standing.watchTimerAt", { time }) : t("standing.watchTimer");
  }
  if (watch.kind === "recurring") {
    return time ? t("standing.watchRecurringAt", { time }) : t("standing.watchRecurring");
  }
  return time ? t("standing.watchWebhookAt", { time }) : t("standing.watchWebhook");
}

function hasActiveWatch(todo: CairnTodo): boolean {
  return !isArchivedSidebarTodo(todo) && todo.waitingOn?.on === "watch";
}

export function taskStanding(todo: CairnTodo): string {
  if (isArchivedSidebarTodo(todo)) return t("format.phase.done");
  if (hasActiveWatch(todo)) {
    const merge = mergeStanding(todo);
    if (merge) return merge;
    return watchStanding(todo);
  }
  if (isCompletedSidebarTodo(todo)) return todo.hasChanges ? t("standing.withChanges", { phase: t("format.phase.done") }) : t("format.phase.done");
  if (todo.waitingOn?.on === "machine") return t("standing.waitingMachine");
  if (todo.quotaWait) {
    const time = quotaResumeTime(todo);
    const armed = quotaResumeArmed(todo);
    if (time) {
      if (todo.quotaWait.kind === "quota") {
        return armed
          ? t("standing.quotaWaitAutoResumeAt", { time })
          : t("standing.quotaWaitResumeAt", { time });
      }
      return armed
        ? t("standing.rateLimitWaitAutoResumeAt", { time })
        : t("standing.rateLimitWaitResumeAt", { time });
    }
    return todo.quotaWait.kind === "quota" ? t("standing.quotaWait") : t("standing.rateLimitWait");
  }
  const merge = mergeStanding(todo);
  if (merge) return merge;
  if (todo.waitingOn?.on === "watch") return watchStanding(todo);
  if (asksWhileRunning(todo)) return t("standing.needsAnswer");
  if (resultReady(todo)) return t("standing.resultReady");
  if (phaseTone(todo.phase) === "running" || todo.phase === "queued") {
    const preparing = preparingLabel(todo.execution?.preparing);
    if (preparing) return preparing;
  }
  if (todo.phase === "queued") return todo.section === "up_next" ? t("standing.waitingPrereq") : t("standing.readyToStart");
  return todo.hasChanges && todo.phase !== "waiting_merge" ? t("standing.withChanges", { phase: phaseLabel(todo.phase) }) : phaseLabel(todo.phase);
}

export function taskAsk(todo: CairnTodo): string {
  const first = (todo.spec ?? "").split("\n").map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).find(Boolean) ?? "";
  return first === todo.title.trim() ? "" : first;
}

export function rowDetail(todo: CairnTodo, projectName: string): string {
  const archived = isArchivedSidebarTodo(todo);
  const completed = isCompletedSidebarTodo(todo) && !hasActiveWatch(todo);
  const standing = taskStanding(todo);
  const saidByHeading = completed || (todo.section === "working" && standing === t("format.phase.running"));
  const state = completed && !archived && todo.hasChanges ? t("standing.changesOnly") : saidByHeading ? "" : standing;
  const ageAt = archived ? (todo.archivedAt ?? todo.lastRunAt ?? todo.phaseAt) : todo.lastRunAt;
  const ended = completed || todo.section === "failed";
  const parts = [projectName, state, ended ? formatRelativeAge(ageAt) : ""].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : standing;
}

/** Work has begun and the runner has sent nothing yet. */
export function awaitsFirstRecord(todo: CairnTodo | null | undefined): boolean {
  if (!todo) return false;
  return preparingLabel(todo.execution?.preparing) !== "" || (phaseTone(todo.phase) === "running" && !todo.waitingOn && !todo.quotaWait);
}
