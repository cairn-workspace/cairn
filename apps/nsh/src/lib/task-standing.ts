import type { OarPreparing } from "../../../../packages/shared/src/records/stream";
import type { CairnTodo } from "../api/types";
import { formatRelativeAge, formatResetMoment, phaseLabel, phaseTone } from "./format";

export function preparingLabel(preparing?: OarPreparing | null): string {
  switch (preparing?.step) {
    case "fetching":
      return "正在拉取代码";
    case "worktree":
      return "正在准备工作区";
    case "dependencies":
      return "正在安装依赖";
    case "starting-agent":
      return "正在启动代理";
    default:
      return "";
  }
}

export function formatPreparingElapsed(since?: number | null, now = Date.now()): string {
  if (typeof since !== "number" || !Number.isFinite(since)) return "";
  const totalSec = Math.max(0, Math.floor((now - since) / 1000));
  if (totalSec < 1) return "";
  if (totalSec < 60) return `${totalSec} 秒`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec === 0 ? `${min} 分钟` : `${min} 分 ${sec} 秒`;
}

const LATIN_FONT_FIRST = "\u200e";

export function withLatinSpaces(text: string): string {
  return /^[\u3000-\u9fff\uff00-\uffef].*? [!-~]/.test(text) ? `${LATIN_FONT_FIRST}${text}` : text;
}

const LATIN = /[A-Za-z0-9]/;
const CJK = /[\u3400-\u9fff]/;

export function joinWords(...parts: readonly string[]): string {
  return parts.reduce((text, part) => {
    const [end, start] = [text.at(-1) ?? "", part[0] ?? ""];
    const meets = (LATIN.test(end) && CJK.test(start)) || (CJK.test(end) && LATIN.test(start));
    return meets ? `${text} ${part}` : text + part;
  }, "");
}

export function mergeState(todo: CairnTodo): "queued" | "shipping" | "failed" | null {
  const state = todo.phase === "waiting_merge" ? todo.ship?.state : undefined;
  return state === "queued" || state === "shipping" || state === "failed" ? state : null;
}

function asksWhileRunning(todo: CairnTodo): boolean {
  return todo.section === "needs_input" && phaseTone(todo.phase) === "running";
}

export function taskTone(todo: CairnTodo | null | undefined): ReturnType<typeof phaseTone> {
  if (todo?.waitingOn?.on === "machine" || todo?.quotaWait) return "done";
  const merging = todo && todo.mergeConflict?.state !== "stuck" ? mergeState(todo) : null;
  if (merging === "shipping") return "running";
  if (merging === "queued") return "done";
  if (todo && asksWhileRunning(todo)) return "waiting";
  return phaseTone(todo?.phase);
}

function mergeStanding(todo: CairnTodo): string {
  if (todo.mergeConflict?.state === "stuck") return "接不上最新主干";
  switch (mergeState(todo)) {
    case "queued":
      return todo.ship?.ahead ? `排队合并，前面还有 ${todo.ship.ahead} 个` : "排队合并";
    case "shipping":
      return "正在合并";
    case "failed":
      return "合并没成功";
    default:
      return "";
  }
}

type Held = NonNullable<CairnTodo["quotaWait"]>;

export function continuesByItself(wait: Held): boolean {
  return wait.userResumeAt != null;
}

function backAt(wait: Held, now: number): string {
  const at = wait.userResumeAt ?? wait.probeAt;
  return at > now ? formatResetMoment(at, now) : "";
}

export function autoContinueSentence(wait: Held, now = Date.now()): string {
  const at = backAt(wait, now);
  const what = wait.kind === "quota" ? "额度" : "限流";
  if (continuesByItself(wait)) return at ? `${what}预计 ${at} 恢复，到时自动继续` : `${what}恢复后自动继续`;
  return at ? `${what}预计 ${at} 恢复，不会自动继续` : `${what}恢复后不会自动继续`;
}

function heldStanding(wait: Held): string {
  const why = wait.kind === "quota" ? "额度用完" : "被限流";
  if (!continuesByItself(wait)) return `${why}，等你继续`;
  const at = backAt(wait, Date.now());
  return at ? `${why}，${at} 自动继续` : `${why}，恢复后自动继续`;
}

export function taskStanding(todo: CairnTodo): string {
  if (todo.waitingOn?.on === "machine") return "等待执行机上线";
  if (todo.quotaWait) return heldStanding(todo.quotaWait);
  const merge = mergeStanding(todo);
  if (merge) return merge;
  if (asksWhileRunning(todo)) return "待回答";
  if (phaseTone(todo.phase) === "running" || todo.phase === "queued") {
    const preparing = preparingLabel(todo.execution?.preparing);
    if (preparing) return preparing;
  }
  if (todo.phase === "queued") return todo.section === "up_next" ? "等前置任务完成" : "准备开工";
  return todo.hasChanges && todo.phase !== "waiting_merge" ? `${phaseLabel(todo.phase)} · 有改动` : phaseLabel(todo.phase);
}

const SAID_BY_HEADING = new Set(["working:运行中", "failed:失败", "resolved:已完成"]);

export function rowDetail(todo: CairnTodo, projectName: string): string {
  const standing = taskStanding(todo);
  const ended = todo.section === "failed" || todo.section === "resolved";
  const state = SAID_BY_HEADING.has(`${todo.section}:${standing}`) ? "" : standing;
  const parts = [projectName, state, ended ? formatRelativeAge(todo.lastRunAt) : ""].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : standing;
}
