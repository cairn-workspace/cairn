import type { OarStreamRecord } from "../api/types";
import { type AppLocale, type I18nKey, tFor } from "../i18n";
import { nbUnit } from "./format";
import { describeTool, groupOarRecords, obj, str, type WorkStep } from "./work-trace";
import { TOOL_CATALOGUE, type ToolId, toolIdByTitle, toolLabel } from "./work-trace-tools";

export type TraceLocale = "zh" | "en";

export function resolveTraceLocale(chosen: string | null | undefined): TraceLocale {
  return (chosen ?? "").trim().toLowerCase().startsWith("en") ? "en" : "zh";
}

const appLocaleOf = (locale: TraceLocale): AppLocale => (locale === "en" ? "en-US" : "zh-CN");
const tr = (locale: TraceLocale, key: I18nKey, params?: Record<string, string | number>): string =>
  tFor(appLocaleOf(locale), key, params);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const ACTIVITY_KEYS = [
  "dispatch_task",
  "inspect_task",
  "call_helper",
  "read_repo_file",
  "memory_search",
  "memory_write",
  "save_memory",
  "list_repo_tree",
  "preparing",
  "starting",
  "awaiting_model",
  "compacting",
] as const;

const HELPER_STATE_KEYS = [
  "opening",
  "active",
  "warm_idle",
  "completed",
  "needs_attention",
  "failed",
  "interrupted",
  "disposed",
  "parked_offline",
] as const;

function buildToolsMap(locale: TraceLocale): Record<string, string> {
  if (locale === "en") return {};
  const map: Record<string, string> = {};
  for (const entry of Object.values(TOOL_CATALOGUE)) {
    map[toolLabel(entry.id, "en")] = toolLabel(entry.id, locale);
  }
  map[tr("en", "trace.tool.fallback")] = tr(locale, "trace.tool.fallback");
  return map;
}

function buildActivityMap(locale: TraceLocale): Record<string, string> {
  const map: Record<string, string> = {};
  for (const key of ACTIVITY_KEYS) {
    map[key] = tr(locale, `trace.activity.${key}`);
  }
  return map;
}

function buildHelperStatesMap(locale: TraceLocale): Record<string, string> {
  const map: Record<string, string> = {};
  for (const key of HELPER_STATE_KEYS) {
    map[key] = tr(locale, `trace.helperState.${key}`);
  }
  return map;
}

function buildTraceBundle(locale: TraceLocale) {
  return {
    thinking: tr(locale, "trace.thinking"),
    thinkingAbout: (headline: string) => tr(locale, "trace.thinkingAbout", { headline }),
    thought: tr(locale, "trace.thought"),
    thoughtFor: (time: string) => tr(locale, "trace.thoughtFor", { time }),
    minutes: (min: number, sec: number) =>
      locale === "zh"
        ? [min ? nbUnit(min, tr(locale, "trace.minuteUnit")) : "", sec ? nbUnit(sec, tr(locale, "trace.secondUnit")) : ""]
            .filter(Boolean)
            .join(" ")
        : [min ? `${min}${tr(locale, "trace.minuteUnit")}` : "", sec ? `${sec}${tr(locale, "trace.secondUnit")}` : ""]
            .filter(Boolean)
            .join(" "),
    working: tr(locale, "trace.working"),
    worked: tr(locale, "trace.worked"),
    workedFor: (time: string) => tr(locale, "trace.workedFor", { time }),
    workFailed: tr(locale, "trace.workFailed"),
    attempted: tr(locale, "trace.attempted"),
    stopped: tr(locale, "trace.stopped"),
    failure: tr(locale, "trace.failure"),
    waitingOutput: tr(locale, "trace.waitingOutput"),
    noOutput: tr(locale, "trace.noOutput"),
    expand: tr(locale, "trace.expand"),
    collapse: tr(locale, "trace.collapse"),
    copyInput: tr(locale, "trace.copyInput"),
    copyReply: tr(locale, "trace.copyReply"),
    copyMessage: tr(locale, "trace.copyMessage"),
    copied: tr(locale, "trace.copied"),
    exitCode: (code: number) => tr(locale, "trace.exitCode", { code }),
    reconnecting: tr(locale, "trace.reconnecting"),
    approval: tr(locale, "trace.approval"),
    question: tr(locale, "trace.question"),
    runningOne: tr(locale, "trace.runningOne"),
    running: (n: number) =>
      locale === "en" && n === 1 ? tr(locale, "trace.runningOne") : tr(locale, "trace.running", { n }),
    ran: (n: number) =>
      locale === "en" && n === 1 ? "Ran a command" : tr(locale, "trace.ran", { n }),
    searching: (n: number) =>
      locale === "en" ? `Searching ${plural(n, "location")}` : tr(locale, "trace.searching", { n }),
    searched: (n: number) =>
      locale === "en" ? `Searched ${plural(n, "time")}` : tr(locale, "trace.searched", { n }),
    reading: (n: number) =>
      locale === "en" ? `Reading ${plural(n, "file")}` : tr(locale, "trace.reading", { n }),
    read: (n: number) =>
      locale === "en" ? `Read ${plural(n, "file")}` : tr(locale, "trace.read", { n }),
    counted: (names: string, n: number) => tr(locale, "trace.counted", { names, n }),
    fromConversation: (name: string) => tr(locale, "trace.fromConversation", { name }),
    workingDirCreated: tr(locale, "trace.workingDirCreated"),
    loadEarlier: tr(locale, "trace.loadEarlier"),
    loadingEarlier: tr(locale, "trace.loadingEarlier"),
    rememberedUndo: tr(locale, "trace.rememberedUndo"),
    rememberedUndoing: tr(locale, "trace.rememberedUndoing"),
    rememberedUndone: tr(locale, "trace.rememberedUndone"),
    viewImage: (name: string) => tr(locale, "trace.viewImage", { name }),
    viewedImages: (total: number) =>
      locale === "en" ? `Viewed ${plural(total, "image")}` : tr(locale, "trace.viewedImages", { total }),
    viewedImagesDeduped: (total: number, hidden: number) =>
      locale === "en"
        ? `Viewed ${plural(total, "image")} (${hidden} not shown inline)`
        : tr(locale, "trace.viewedImagesDeduped", { total, hidden }),
    tools: buildToolsMap(locale),
    activity: buildActivityMap(locale),
    retrying: (n: string) => tr(locale, "trace.retrying", { n }),
    helperBack: tr(locale, "trace.helperBack"),
    helper: tr(locale, "trace.helper"),
    helperStates: buildHelperStatesMap(locale),
  };
}

const en = buildTraceBundle("en");
const zh = buildTraceBundle("zh");

export const TRACE_TEXT: Record<TraceLocale, typeof en> = { zh, en };

export function toolTitle(title: string, locale: TraceLocale, toolId?: ToolId): string {
  const id = toolId ?? toolIdByTitle(title);
  if (id) return toolLabel(id, locale);
  if (title === tr("en", "trace.tool.fallback")) return tr(locale, "trace.tool.fallback");
  return title;
}

export function turnTitle(failed: boolean, durationMs: number | undefined, locale: TraceLocale): string {
  const text = TRACE_TEXT[locale];
  if (failed) return text.workFailed;
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return text.worked;
  const sec = Math.max(1, Math.round(durationMs / 1000));
  return text.workedFor(text.minutes(Math.floor(sec / 60), sec % 60));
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

function mixedClause(
  title: string,
  count: number,
  locale: TraceLocale,
  isMcp = false,
  toolId?: ToolId,
): string {
  if (isMcp) {
    return count === 1
      ? tr(locale, "trace.clauseMcpOne", { title })
      : tr(locale, "trace.clauseMcpMany", { title, n: count });
  }
  const id = toolId ?? toolIdByTitle(title);
  if (locale === "zh") {
    if (id === "read") return tr(locale, "trace.clauseRead", { n: count });
    if (id === "write") return tr(locale, "trace.clauseWrite", { n: count });
    if (id === "edit") return tr(locale, "trace.clauseEdit", { n: count });
    if (id === "run-command") return tr(locale, "trace.clauseRun", { n: count });
    if (id === "search") return tr(locale, "trace.clauseSearch", { n: count });
    const label = toolTitle(title, "zh", id);
    return count === 1 ? label : tr(locale, "trace.clauseRepeat", { label, n: count });
  }
  if (id === "read") return count === 1 ? "read a file" : tr(locale, "trace.clauseRead", { n: count });
  if (id === "write") return count === 1 ? "write a file" : tr(locale, "trace.clauseWrite", { n: count });
  if (id === "edit") return count === 1 ? "edit a file" : tr(locale, "trace.clauseEdit", { n: count });
  if (id === "run-command") return count === 1 ? "run a command" : tr(locale, "trace.clauseRun", { n: count });
  if (id === "search") return count === 1 ? "search" : tr(locale, "trace.clauseSearch", { n: count });
  const label = id ? toolLabel(id, "en") : title;
  const phrase = label.includes(" ") ? label.toLowerCase() : label;
  return count === 1 ? phrase : tr(locale, "trace.clauseRepeat", { label: phrase, n: count });
}

function joinClauses(clauses: string[], locale: TraceLocale): string {
  if (clauses.length === 0) return "";
  if (clauses.length === 1) return clauses[0];
  const sep = tr(locale, "trace.listSep");
  const conj = tr(locale, "trace.listAnd");
  const joined = `${clauses.slice(0, -1).join(sep)}${conj}${clauses.at(-1)}`;
  return locale === "en" && /^[a-z]/.test(joined) ? joined[0].toUpperCase() + joined.slice(1) : joined;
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
    if (servers.length === 1) {
      return n === 1
        ? tr(locale, "trace.mcpCalledOne", { server: servers[0], command: first.command ?? "" }).trim()
        : tr(locale, "trace.mcpCalledMany", { server: servers[0], n });
    }
    return tr(locale, "trace.mcpCalledServers", {
      head: servers.slice(0, -1).join(tr(locale, "trace.listSep")),
      tail: servers.at(-1) ?? "",
    });
  }
  const running = active && steps.some((s) => s.status === "running");
  const firstId = first.toolId ?? toolIdByTitle(first.title);
  if (firstId && steps.every((s) => (s.toolId ?? toolIdByTitle(s.title)) === firstId)) {
    if (firstId === "run-command") return running ? text.running(n) : text.ran(n);
    if (firstId === "search") return running ? text.searching(n) : text.searched(n);
    if (firstId === "read") return running ? text.reading(n) : text.read(n);
  }
  if (n === 1) return [toolTitle(first.title, locale, firstId), first.command].filter(Boolean).join(" ");
  const counts = new Map<string, { title: string; toolId?: ToolId; count: number; isMcp: boolean }>();
  for (const step of steps) {
    const stepId = step.toolId ?? toolIdByTitle(step.title);
    const key = step.mcpServer ? `mcp:${step.title}` : stepId ? `id:${stepId}` : `raw:${step.title}`;
    const prev = counts.get(key);
    if (prev) {
      prev.count += 1;
    } else {
      counts.set(key, { title: step.title, toolId: stepId, count: 1, isMcp: Boolean(step.mcpServer) });
    }
  }
  const clauses = [...counts.values()].map((item) =>
    mixedClause(item.title, item.count, locale, item.isMcp, item.toolId),
  );
  return joinClauses(clauses, locale);
}

export function stepLine(step: WorkStep, locale: TraceLocale): string {
  if (step.kind === "thinking") return thoughtTitle({ ...step, underway: true }, locale);
  if (step.description) return step.description;
  return [toolTitle(step.title, locale, step.toolId), step.command?.replace(/\s+/g, " ").slice(0, 120)].filter(Boolean).join(" ");
}

export function latestStep(records: OarStreamRecord[], locale: TraceLocale): string {
  const step = groupOarRecords(records, true).findLast((item) => item.kind === "work")?.steps?.at(-1);
  return step ? stepLine(step, locale) : "";
}

export function activityLabel(raw: unknown, locale: TraceLocale) {
  const p = obj(raw);
  const text = TRACE_TEXT[locale];
  const phase = str(p.phase);
  if (phase === "tool") {
    const [title, icon] = describeTool(str(p.tool));
    if (icon === "message") return "";
    return str(p.detail, text.activity[str(p.tool)], str(p.tool) && toolTitle(title, locale), text.working);
  }
  if (phase === "thinking") return text.thinking;
  if (phase === "retrying") return text.retrying(String(p.attempt ?? 1));
  return ["preparing", "starting", "awaiting_model", "compacting"].includes(phase) ? text.activity[phase] : "";
}

export function reportedBackHeading(count: number, locale: TraceLocale): string {
  return count === 1 ? tr(locale, "trace.reportedBackOne") : tr(locale, "trace.reportedBackMany", { count });
}

export function reportFallbackLine(phase: "done" | "review" | "needs-you" | "failed" | "working", locale: TraceLocale): string {
  if (phase === "failed") return tr(locale, "trace.reportFailed");
  if (phase === "needs-you") return tr(locale, "trace.reportNeedsYou");
  if (phase === "review") return tr(locale, "trace.reportReview");
  if (phase === "working") return tr(locale, "trace.reportWorking");
  return tr(locale, "trace.reportDone");
}

export function coordinatorFallbackTitle(locale: TraceLocale): string {
  return tr(locale, "trace.coordinatorFallback");
}
