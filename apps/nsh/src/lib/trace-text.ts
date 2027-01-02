import type { OarStreamRecord } from "../api/types";
import { type ReportPhase, TRACE_TEXT, type TraceLocale } from "../i18n/trace";
import { toolEntry } from "../i18n/tools";
import { formatTurnTitle } from "./work-trace-disclosure";
import { describeTool, projectConversationTimeline, obj, stepMark, str, WORKSPACE_CHECKOUT_STEP_TITLE, type WorkStep } from "./work-trace";

export { TRACE_TEXT, type TraceLocale };

export function resolveTraceLocale(chosen: string | null | undefined): TraceLocale {
  return (chosen ?? "").trim().toLowerCase().startsWith("en") ? "en" : "zh";
}

export function toolTitle(step: Pick<WorkStep, "tool" | "title">, locale: TraceLocale): string {
  if (step.title === WORKSPACE_CHECKOUT_STEP_TITLE) return TRACE_TEXT[locale].workingDirCreated;
  return step.tool ? toolEntry(step.tool)[locale] : step.title;
}

export function turnTitle(
  failed: boolean,
  durationMs: number | undefined,
  locale: TraceLocale,
  stopped = false,
): string {
  return formatTurnTitle(failed, durationMs, TRACE_TEXT[locale], stopped);
}

const headlineOf = (thought: string): string =>
  [...thought.matchAll(/^\s*\*\*([^*\n]+)\*\*\s*$/gm)].at(-1)?.[1]?.trim() ?? "";

export function thoughtTitle(step: WorkStep, locale: TraceLocale): string {
  const text = TRACE_TEXT[locale];
  if (step.underway) {
    const headline = headlineOf(step.detail);
    return headline ? text.thinkingAbout(headline) : text.thinking;
  }
  const sec = Math.round((step.durationMs ?? 0) / 1000);
  return sec < 1 ? text.thought : text.thoughtFor(text.minutes(Math.floor(sec / 60), sec % 60));
}

export function stepDuration(durationMs: number | undefined, locale: TraceLocale): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return "";
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const text = TRACE_TEXT[locale];
  const sec = Math.max(1, Math.round(durationMs / 1000));
  return text.minutes(Math.floor(sec / 60), sec % 60);
}

const LONG_STEP_MS = 3000;

export function longStepDuration(step: WorkStep, locale: TraceLocale): string {
  return (step.durationMs ?? 0) >= LONG_STEP_MS ? stepDuration(step.durationMs, locale) : "";
}

function countClause(step: WorkStep, count: number, locale: TraceLocale): string {
  const text = TRACE_TEXT[locale];
  if (step.mcpServer) return text.appCount(step.mcpServer, count);
  return (step.tool && text.toolCount[step.tool]?.(count)) ?? text.otherCount(toolTitle(step, locale), count);
}

export function groupTitle(all: WorkStep[], active: boolean, locale: TraceLocale): string {
  const text = TRACE_TEXT[locale];
  const steps = all.filter((s) => s.kind === "tool");
  const lastThought = all.at(-1);
  if (steps.length === 0 && lastThought)
    return thoughtTitle({ ...lastThought, durationMs: all.reduce((sum, s) => sum + (s.durationMs ?? 0), 0) }, locale);
  const first = steps[0];
  const n = steps.length;
  if (!first) return text.thinking;
  if (n === 1 && first.description) return first.description;
  if (steps.every((s) => s.status === "stopped")) return text.stopped;
  if (steps.every((s) => Boolean(s.mcpServer))) {
    const servers = [...new Set(steps.map((s) => s.mcpServer!))];
    return servers.length === 1 ? text.calledApp(servers[0]!, n, first.command ?? "") : text.calledApps(servers);
  }
  const running = active && steps.some((s) => s.status === "running");
  if (steps.every((s) => s.tool === first.tool)) {
    if (first.tool === "run") return running ? text.running(n) : text.ran(n);
    if (first.tool === "search") return running ? text.searching(n) : text.searched(n);
    if (first.tool === "read") return running ? text.reading(n) : text.read(n);
  }
  if (n === 1) return [toolTitle(first, locale), first.command].filter(Boolean).join(" ");
  const kinds = new Map<string, { step: WorkStep; count: number }>();
  for (const step of steps) {
    const kind = kinds.get(step.title);
    if (kind) kind.count++;
    else kinds.set(step.title, { step, count: 1 });
  }
  const clauses = [...kinds.values()].map(({ step, count }) => countClause(step, count, locale));
  return clauses.length === 1 ? clauses[0]! : text.joined(clauses);
}

export function stepLine(step: WorkStep, locale: TraceLocale): string {
  if (step.kind === "thinking") return thoughtTitle(step, locale);
  if (step.description) return step.description;
  return [toolTitle(step, locale), step.command?.replace(/\s+/g, " ").slice(0, 120)].filter(Boolean).join(" ");
}

export function latestStep(records: OarStreamRecord[], locale: TraceLocale): string {
  const step = projectConversationTimeline({ mode: "worker", records, active: true }).items.findLast((item) => item.kind === "work")?.steps?.at(-1);
  return step ? stepLine(step, locale) : "";
}

export function activityLabel(raw: unknown, locale: TraceLocale) {
  const p = obj(raw);
  const text = TRACE_TEXT[locale];
  const phase = str(p.phase);
  if (phase === "tool") {
    const called = describeTool(str(p.tool));
    if (called.icon === "message" && !stepMark(called)) return "";
    return str(p.detail, text.activity[str(p.tool)], str(p.tool) && toolTitle(called, locale), text.working);
  }
  if (phase === "thinking") return text.thinking;
  if (phase === "retrying") return text.retrying(String(p.attempt ?? 1));
  return ["preparing", "starting", "awaiting_model", "compacting"].includes(phase) ? text.activity[phase] : "";
}

export function reportedBackHeading(count: number, locale: TraceLocale): string {
  return TRACE_TEXT[locale].reportedBack(count);
}

export function reportFallbackLine(phase: ReportPhase, locale: TraceLocale): string {
  return TRACE_TEXT[locale].reportFallback[phase];
}

export function coordinatorFallbackTitle(locale: TraceLocale): string {
  return TRACE_TEXT[locale].coordinator;
}
