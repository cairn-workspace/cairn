import type { CairnTodo } from "../api/types";
import { phaseLabel, phaseTone } from "./format";

const LATIN_FONT_FIRST = "\u200e";

export function withLatinSpaces(text: string): string {
  return /^[\u3000-\u9fff\uff00-\uffef].*? [!-~]/.test(text) ? `${LATIN_FONT_FIRST}${text}` : text;
}

export function mergeState(todo: CairnTodo): "queued" | "shipping" | "failed" | null {
  const state = todo.phase === "waiting_merge" ? todo.ship?.state : undefined;
  return state === "queued" || state === "shipping" || state === "failed" ? state : null;
}

export function taskTone(todo: CairnTodo | null | undefined): ReturnType<typeof phaseTone> {
  if (todo?.waitingOn?.on === "machine" || todo?.quotaWait) return "done";
  const merging = todo && todo.mergeConflict?.state !== "stuck" ? mergeState(todo) : null;
  if (merging === "shipping") return "running";
  if (merging === "queued") return "done";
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

export function taskStanding(todo: CairnTodo): string {
  if (todo.waitingOn?.on === "machine") return "等待执行机上线";
  if (todo.quotaWait) return todo.quotaWait.kind === "quota" ? "额度用完，等待恢复" : "被限流，等待恢复";
  const merge = mergeStanding(todo);
  if (merge) return merge;
  if (todo.phase === "queued") return todo.section === "up_next" ? "等前置任务完成" : "准备开工";
  return todo.hasChanges ? `${phaseLabel(todo.phase)} · 有改动` : phaseLabel(todo.phase);
}
