import { RUNNER_OFFLINE_KIND, type RunnerOfflineContent } from "../../../../packages/shared/src/protocol/message";
import {
  COMPACTION_ROW_KIND,
  type CompactionRowContent,
  compactionSummarySchema,
} from "../../../../packages/shared/src/protocol/message";
import {
  ACCOUNT_SWITCHED_KIND,
  ACCOUNT_VENDOR_NAMES,
  QUOTA_EXHAUSTED_KIND,
  type AccountSwitchedContent,
  type AccountVendor,
  type QuotaExhaustedContent,
  type QuotaRecapAccount,
  type QuotaRecapConsumer,
  type QuotaUsageRecap,
} from "../../../../packages/shared/src/models/runner-accounts";
import { parseQuotaResetsAtMs } from "../../../../packages/shared/src/protocol/task-failure-timing";
import { isCardMessage } from "./code-card";
import { machineOfflineAgeLabel, machineOfflineLabel, normalizeOfflineReason } from "./machine-offline";
import { parseJsonObject } from "./json-object";
import { reportedTaskOf } from "./reported-tasks";
import { takeoverCardOf } from "./takeover-card";
import { machineDisplayName } from "../../../../packages/shared/src/tools/machine-display-name";
import { type TurnErrorSource, type TurnRole, turnErrorCopy } from "../../../../packages/shared/src/protocol/turn-error-copy";
import type { TurnErrorKind } from "../../../../packages/shared/src/protocol/turn-error";
import type { CairnMachine, CairnMessage, CairnProject, CairnTodo } from "../api/types";
import { type I18nKey, t } from "../i18n";
import { linuxDistroLabel } from "./system-icons";

export function phaseTone(phase?: string | null): "running" | "waiting" | "error" | "done" {
  const p = (phase ?? "").toLowerCase();
  if (
    p.includes("run") ||
    p.includes("stream") ||
    p.includes("work") ||
    p.includes("plan") ||
    p.includes("build")
  ) {
    return "running";
  }
  if (
    p.includes("wait") ||
    p.includes("ask") ||
    p.includes("need") ||
    p.includes("review") ||
    p.includes("pause") ||
    p === "confirm"
  ) {
    return "waiting";
  }
  if (p.includes("fail") || p.includes("error") || p.includes("block")) {
    return "error";
  }
  return "done";
}

export function phaseLabel(phase?: string | null): string {
  const p = (phase ?? "").toLowerCase();
  if (!p) return t("format.phase.standby");
  if (p === "todo") return t("format.phase.todo");
  if (p === "queued") return t("format.phase.queued");
  if (p === "confirm") return t("format.phase.confirm");
  if (p === "needs_input") return t("format.phase.needsInput");
  if (p === "waiting_merge") return t("format.phase.waitingMerge");
  if (p === "closed") return t("format.phase.done");
  if (p.includes("run") || p.includes("work") || p.includes("build")) return t("format.phase.running");
  if (p.includes("plan")) return t("format.phase.planning");
  if (p.includes("wait") || p.includes("ask") || p.includes("need")) return t("format.phase.awaitingYou");
  if (p.includes("review")) return t("format.phase.review");
  if (p.includes("fail") || p.includes("error")) return t("format.phase.failed");
  if (p.includes("stop") || p.includes("cancel")) return t("format.phase.done");
  if (p.includes("done") || p.includes("complete") || p.includes("merged") || p.includes("landed"))
    return t("format.phase.done");
  return phase ?? t("format.phase.standby");
}

export interface SystemEventView {
  kind: string;
  label: string;
  detail: string;
  tone: "running" | "waiting" | "error" | "done";
  raw: string;
}

export function extractSystemEvent(content: unknown): SystemEventView | null {
  const obj = parseJsonObject(content);
  if (!obj) return null;

  const kind = typeof obj.kind === "string" ? obj.kind : "";
  if (kind === "toolcall" || kind === ACCOUNT_SWITCHED_KIND || kind === QUOTA_EXHAUSTED_KIND) return null;
  if (kind === "oar_quota_wait") {
    const state = typeof obj.state === "string" ? obj.state : "updated";
    const quota =
      obj.quota && typeof obj.quota === "object" ? (obj.quota as Record<string, unknown>) : null;
    const provider = typeof quota?.providerId === "string" ? quota.providerId : t("format.unknownProvider");
    const reason = typeof quota?.reason === "string" ? quota.reason : "";
    const stateText =
      state === "cancelled"
        ? t("format.quotaState.cancelled")
        : state === "waiting"
          ? t("format.quotaState.waiting")
          : state === "resumed"
            ? t("format.quotaState.resumed")
            : state;
    return {
      kind,
      label: t("format.quotaWaitLabel", { state: stateText, provider }),
      detail: reason || t("format.quotaWaitDetail", { state: stateText }),
      tone: state === "cancelled" ? "done" : state === "waiting" ? "waiting" : "running",
      raw: JSON.stringify(obj, null, 2),
    };
  }

  if (kind === "compaction") {
    const reason = typeof obj.reason === "string" ? obj.reason : undefined;
    return {
      kind,
      label: compactionHeadline(reason ? { reason } : undefined),
      detail: t("format.compactionDetail"),
      tone: "done",
      raw: JSON.stringify(obj, null, 2),
    };
  }

  const hasProse =
    typeof obj.text === "string" ||
    typeof obj.markdown === "string" ||
    typeof obj.content === "string" ||
    typeof obj.question === "string" ||
    Array.isArray(obj.parts);
  if (!hasProse && (kind || typeof obj.sessionId === "string" || typeof obj.teamId === "string")) {
    return {
      kind: kind || "system",
      label: kind ? t("format.systemEventKind", { kind }) : t("format.systemEventFallback"),
      detail: t("format.systemEventDetail"),
      tone: "done",
      raw: JSON.stringify(obj, null, 2),
    };
  }
  return null;
}

export function turnFailureOf(content: unknown): TurnErrorSource | null {
  const obj = parseJsonObject(content);
  if (obj?.kind !== "chief_turn_error" || typeof obj.message !== "string") return null;
  return { ...obj, message: obj.message };
}

export function turnFailureText(
  error: TurnErrorSource,
  opts?: { role?: TurnRole; resetsAt?: string },
): { kind: TurnErrorKind; title: string; back: string; why: string; swap: boolean } {
  const copy = turnErrorCopy(error, true, opts?.role ?? "coordinator");
  const vars: Record<string, string> = { ...copy.vars, provider: (error.provider ? providerName(error.provider) : "") || t("format.thisProvider") };
  const fill = (text: string) => text.replace(/\{(\w+)\}/g, (_, name: string) => vars[name] ?? "");
  const explicit = opts?.resetsAt?.trim() || /next usable at (\S+)/.exec(error.message)?.[1];
  const parsedMs = explicit
    ? new Date(explicit).getTime()
    : copy.kind === "quota"
      ? (parseQuotaResetsAtMs(error.message) ?? Number.NaN)
      : Number.NaN;
  const known = Number.isFinite(parsedMs) && parsedMs > 0;
  const at = known ? new Date(parsedMs) : null;
  const day = at !== null && at.toDateString() !== new Date().toDateString() ? `${at.getMonth() + 1}/${at.getDate()} ` : "";
  return {
    kind: copy.kind,
    title: copy.kind === "quota" ? t("format.quotaUsedUp") : at !== null ? t("format.turnResumeAt", { title: fill(copy.title), day, time: formatTimeShort(at.getTime()) }) : fill(copy.title),
    back: copy.kind === "quota" && at !== null ? t("format.turnResumeAt", { title: "", day, time: formatTimeShort(at.getTime()) }).replace(/^[，,\s]+/, "") : "",
    why: at !== null ? "" : fill(copy.why),
    swap: copy.actions.includes("swap") || copy.actions.includes("pick"),
  };
}

export function isQuotaFailure(message: string, info?: { failure?: string; code?: string; provider?: string }): boolean {
  const failureCode = info?.failure || info?.code;
  return (
    turnErrorCopy(
      { message, ...(failureCode ? { failureCode } : {}), ...(info?.provider ? { provider: info.provider } : {}) },
      true,
      "worker",
    ).kind === "quota"
  );
}

export function extractRunnerOfflineNotice(content: unknown): RunnerOfflineContent | null {
  const obj = parseJsonObject(content);
  if (!obj || obj.kind !== RUNNER_OFFLINE_KIND) return null;
  if (typeof obj.machineId !== "string" || typeof obj.machineName !== "string") return null;
  if (!Array.isArray(obj.todos)) return null;
  const todos: RunnerOfflineContent["todos"] = [];
  for (const raw of obj.todos) {
    if (!raw || typeof raw !== "object") continue;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== "string" || typeof t.title !== "string") continue;
    const st = t.state;
    const state: RunnerOfflineContent["todos"][number]["state"] =
      st === "waiting" || st === "started" || st === "moved" || st === "gone" ? st : "waiting";
    todos.push({
      id: t.id,
      seqNum: typeof t.seqNum === "number" ? t.seqNum : 0,
      title: t.title,
      state,
    });
  }
  return {
    kind: RUNNER_OFFLINE_KIND,
    machineId: obj.machineId,
    machineName: obj.machineName,
    lastSeenAt: typeof obj.lastSeenAt === "number" ? obj.lastSeenAt : 0,
    offlineReason: normalizeOfflineReason(obj.offlineReason),
    todos,
    backAt: typeof obj.backAt === "number" ? obj.backAt : null,
    recoveredAt: typeof obj.recoveredAt === "number" ? obj.recoveredAt : null,
  };
}

export function isSubstantiveAssistantReply(msg: CairnMessage, visibleText: string): boolean {
  if (msg.role !== "assistant") return false;
  if (turnFailureOf(msg.content) || isCardMessage(msg.content) || takeoverCardOf(msg.content, msg.id) || reportedTaskOf(msg.content, msg.id)) {
    return false;
  }
  if (extractRunnerOfflineNotice(msg.content) || extractAccountSwitchedNotice(msg.content) || extractQuotaExhaustedNotice(msg.content) || extractCompactionNotice(msg.content)) {
    return false;
  }
  return visibleText.trim().length > 0;
}

export function isPureSystemNoise(msg: CairnMessage): boolean {
  if (turnFailureOf(msg.content) || isCardMessage(msg.content) || takeoverCardOf(msg.content, msg.id) || reportedTaskOf(msg.content, msg.id)) return false;
  if (extractRunnerOfflineNotice(msg.content)) return false;
  if (extractAccountSwitchedNotice(msg.content) || extractQuotaExhaustedNotice(msg.content) || extractCompactionNotice(msg.content)) return false;
  if (msg.role === "system") return true;
  if (extractSystemEvent(msg.content) !== null) return true;
  return false;
}

function parseRecapAccounts(raw: unknown): QuotaRecapAccount[] {
  if (!Array.isArray(raw)) return [];
  const out: QuotaRecapAccount[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.accountId !== "string" || typeof r.label !== "string") continue;
    out.push({
      accountId: r.accountId,
      label: r.label,
      ...(typeof r.identity === "string" ? { identity: r.identity } : {}),
      ...(typeof r.windowName === "string" ? { windowName: r.windowName } : {}),
      ...(typeof r.windowDurationMs === "number" ? { windowDurationMs: r.windowDurationMs } : {}),
      ...(typeof r.usedPercent === "number" ? { usedPercent: r.usedPercent } : {}),
      ...(typeof r.resetsAt === "string" ? { resetsAt: r.resetsAt } : {}),
      ...(typeof r.weeklyLeftPercent === "number" ? { weeklyLeftPercent: r.weeklyLeftPercent } : {}),
    });
  }
  return out;
}

function parseRecapConsumers(raw: unknown): QuotaRecapConsumer[] {
  if (!Array.isArray(raw)) return [];
  const out: QuotaRecapConsumer[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (
      (r.kind !== "task" && r.kind !== "coordinator") ||
      typeof r.id !== "string" ||
      typeof r.title !== "string" ||
      typeof r.totalTokens !== "number" ||
      typeof r.sharePercent !== "number"
    ) {
      continue;
    }
    out.push({
      kind: r.kind,
      id: r.id,
      title: r.title,
      ...(typeof r.seqNum === "number" ? { seqNum: r.seqNum } : {}),
      ...(typeof r.model === "string" ? { model: r.model } : {}),
      input: typeof r.input === "number" ? r.input : 0,
      output: typeof r.output === "number" ? r.output : 0,
      cacheRead: typeof r.cacheRead === "number" ? r.cacheRead : 0,
      cacheWrite: typeof r.cacheWrite === "number" ? r.cacheWrite : 0,
      totalTokens: r.totalTokens,
      sharePercent: r.sharePercent,
    });
  }
  return out;
}

function parseQuotaUsageRecap(raw: unknown): QuotaUsageRecap | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.windowHours !== "number" ||
    typeof r.totalTokens !== "number" ||
    typeof r.consumerCount !== "number"
  ) {
    return undefined;
  }
  return {
    windowHours: r.windowHours,
    totalTokens: r.totalTokens,
    consumerCount: r.consumerCount,
    accounts: parseRecapAccounts(r.accounts),
    topConsumers: parseRecapConsumers(r.topConsumers),
    ...(typeof r.nextAccountLabel === "string" ? { nextAccountLabel: r.nextAccountLabel } : {}),
    ...(typeof r.nextAccountLeftPercent === "number" ? { nextAccountLeftPercent: r.nextAccountLeftPercent } : {}),
  };
}

export function extractAccountSwitchedNotice(content: unknown): AccountSwitchedContent | null {
  const obj = parseJsonObject(content);
  if (!obj || obj.kind !== ACCOUNT_SWITCHED_KIND) return null;
  if (
    typeof obj.machineId !== "string" ||
    typeof obj.machineName !== "string" ||
    typeof obj.vendor !== "string" ||
    typeof obj.fromLabel !== "string" ||
    typeof obj.toLabel !== "string" ||
    typeof obj.automatic !== "boolean" ||
    typeof obj.moved !== "number"
  ) {
    return null;
  }
  const recap = parseQuotaUsageRecap(obj.recap);
  return {
    kind: ACCOUNT_SWITCHED_KIND,
    machineId: obj.machineId,
    machineName: obj.machineName,
    vendor: obj.vendor as AccountVendor,
    fromLabel: obj.fromLabel,
    toLabel: obj.toLabel,
    automatic: obj.automatic,
    moved: obj.moved,
    ...(recap !== undefined ? { recap } : {}),
    ...(typeof obj.summary === "string" && obj.summary.trim().length > 0 ? { summary: obj.summary.trim() } : {}),
    ...(typeof obj.limitedModel === "string" && obj.limitedModel.trim().length > 0 ? { limitedModel: obj.limitedModel.trim() } : {}),
    ...(typeof obj.limitReason === "string" && obj.limitReason.trim().length > 0 ? { limitReason: obj.limitReason.trim() } : {}),
  };
}

export function extractCompactionNotice(content: unknown): CompactionRowContent | null {
  const obj = parseJsonObject(content);
  if (!obj || obj.kind !== COMPACTION_ROW_KIND) return null;
  const parsedSummary = obj.summary !== undefined ? compactionSummarySchema.safeParse(obj.summary) : null;
  return {
    kind: COMPACTION_ROW_KIND,
    firstKept: typeof obj.firstKept === "string" ? obj.firstKept : "",
    entries: typeof obj.entries === "number" && Number.isFinite(obj.entries) ? Math.max(0, Math.trunc(obj.entries)) : 0,
    boundaryAt: typeof obj.boundaryAt === "number" && Number.isFinite(obj.boundaryAt) ? Math.trunc(obj.boundaryAt) : null,
    ...(typeof obj.reason === "string" && obj.reason.trim().length > 0 ? { reason: obj.reason.trim() } : {}),
    ...(parsedSummary?.success ? { summary: parsedSummary.data } : {}),
    ...(typeof obj.summaryText === "string" && obj.summaryText.trim().length > 0 ? { summaryText: obj.summaryText.trim() } : {}),
  };
}

export function extractQuotaExhaustedNotice(content: unknown): QuotaExhaustedContent | null {
  const obj = parseJsonObject(content);
  if (!obj || obj.kind !== QUOTA_EXHAUSTED_KIND) return null;
  if (typeof obj.vendor !== "string" || typeof obj.pausedTasks !== "number") return null;
  const recap = parseQuotaUsageRecap(obj.recap);
  if (!recap) return null;
  return {
    kind: QUOTA_EXHAUSTED_KIND,
    ...(typeof obj.machineId === "string" ? { machineId: obj.machineId } : {}),
    ...(typeof obj.machineName === "string" ? { machineName: obj.machineName } : {}),
    vendor: obj.vendor as AccountVendor,
    ...(typeof obj.exhaustedAccountLabel === "string" ? { exhaustedAccountLabel: obj.exhaustedAccountLabel } : {}),
    pausedTasks: obj.pausedTasks,
    ...(typeof obj.earliestResetAt === "string" ? { earliestResetAt: obj.earliestResetAt } : {}),
    recap,
  };
}

const HEADLINE_LABEL_CHARS = 24;

function headlineLabel(label: string): string {
  const chars = [...label];
  return chars.length > HEADLINE_LABEL_CHARS ? `${chars.slice(0, HEADLINE_LABEL_CHARS - 1).join("")}…` : label;
}

function accountDividerLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed.includes("@")) return trimmed;
  return headlineLabel(trimmed);
}

export function accountSwitchedHeadline(notice: AccountSwitchedContent): string {
  const tail = notice.moved > 0 ? t("format.switchedMovedTail", { moved: notice.moved }) : "";
  const from = accountDividerLabel(notice.fromLabel);
  const to = accountDividerLabel(notice.toLabel);
  if (notice.automatic) {
    return t("format.switchedAuto", { from, to, tail });
  }
  if (from && from !== to) {
    return t("format.switchedManual", { from, to, tail });
  }
  return t("format.switchedManualSame", { to, tail });
}

export function compactionHeadline(notice?: Pick<CompactionRowContent, "reason">): string {
  return notice?.reason === "model_change"
    ? t("format.compactionModelChangeLabel")
    : t("format.compactionLabel");
}

export function quotaExhaustedHeadline(notice: QuotaExhaustedContent): string {
  const reset = notice.earliestResetAt ? t("format.exhaustedResetTail", { moment: formatResetMoment(notice.earliestResetAt) }) : "";
  const who = notice.exhaustedAccountLabel
    ? t("format.exhaustedWhoAccount", { account: headlineLabel(notice.exhaustedAccountLabel) })
    : t("format.exhaustedWhoAll");
  return t("format.exhaustedHeadline", { vendor: providerName(notice.vendor), who, paused: notice.pausedTasks, reset });
}

export function extractMessageText(content: unknown): string {
  if (extractSystemEvent(content)) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        if (item.trim().length > 0) chunks.push(item);
        continue;
      }
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string" && rec.text.length > 0) {
          chunks.push(rec.text);
        } else if (rec.type === undefined && typeof rec.text === "string" && rec.text.length > 0) {
          chunks.push(rec.text);
        }
      }
    }
    return chunks.join("\n\n");
  }
  if (!content || typeof content !== "object") return "";
  const obj = content as Record<string, unknown>;
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.markdown === "string") return obj.markdown;
  if (typeof obj.content === "string") return obj.content;
  if (Array.isArray(obj.parts)) {
    return obj.parts
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function formatTimeShort(ts?: string | number | null): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

const WEEKDAY_KEYS: readonly I18nKey[] = [
  "format.weekday.0",
  "format.weekday.1",
  "format.weekday.2",
  "format.weekday.3",
  "format.weekday.4",
  "format.weekday.5",
  "format.weekday.6",
];
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

export function formatMessageTime(ts?: string | number | null, now = Date.now()): string {
  const time = formatTimeShort(ts);
  if (!ts || !time) return "";
  const at = new Date(ts);
  const today = new Date(now);
  const days = Math.round((startOfDay(today) - startOfDay(at)) / 86_400_000);
  if (days <= 0) return time;
  if (days === 1) return t("format.yesterdayTime", { time });
  if (days < 7) return `${t(WEEKDAY_KEYS[at.getDay()]!)} ${time}`;
  const date = t("format.monthDayTime", { month: at.getMonth() + 1, day: at.getDate(), time });
  return at.getFullYear() === today.getFullYear() ? date : t("format.yearDate", { year: at.getFullYear(), date });
}

export const MONTH_SHORT_KEYS: readonly I18nKey[] = [
  "format.monthShort.0",
  "format.monthShort.1",
  "format.monthShort.2",
  "format.monthShort.3",
  "format.monthShort.4",
  "format.monthShort.5",
  "format.monthShort.6",
  "format.monthShort.7",
  "format.monthShort.8",
  "format.monthShort.9",
  "format.monthShort.10",
  "format.monthShort.11",
];

export function formatMonthDay(ts: string | number | Date): string {
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return t("format.monthDay", {
    month: t(MONTH_SHORT_KEYS[d.getMonth()]!),
    day: d.getDate(),
  });
}

export function formatResetMoment(ts?: string | number | null, now: number = Date.now()): string {
  const time = formatTimeShort(ts);
  if (!ts || !time) return "";
  const d = new Date(ts);
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

export function formatQuotaWaitMoment(ts?: string | number | null, now: number = Date.now()): string {
  if (ts === undefined || ts === null || ts === "") return "";
  const ms = typeof ts === "number" ? ts : new Date(ts).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const time = formatTimeShort(ms);
  if (!time) return "";
  const at = new Date(ms);
  const dayDiff = Math.round((startOfDay(at) - startOfDay(new Date(now))) / DAY_MS);
  const dayLabel =
    dayDiff <= 0
      ? t("cadence.today")
      : dayDiff === 1
        ? t("cadence.tomorrow")
        : dayDiff <= 6
          ? t(WEEKDAY_KEYS[at.getDay()]!)
          : formatMonthDay(at);
  const moment = `${dayLabel} ${time}`;
  if (ms <= now) return moment;
  const remaining = formatQuotaResetCountdown(at.toISOString(), now);
  return remaining ? t("format.waitMomentWithRemaining", { moment, remaining }) : moment;
}

export function formatQuotaPercent(value: number): string {
  const clamped = Math.max(0, Math.min(100, value));
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function formatQuotaResetCountdown(iso?: string | null, now: number = Date.now()): string {
  if (!iso) return "";
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const diffMs = ms - now;
  if (diffMs <= 0) return t("format.resetNow");
  const days = Math.floor(diffMs / DAY_MS);
  const hours = Math.floor((diffMs % DAY_MS) / HOUR_MS);
  const minutes = Math.floor((diffMs % HOUR_MS) / MINUTE_MS);
  if (days === 1 && hours === 0) return t("format.durationHours", { count: 24 });
  if (days > 0) {
    return hours > 0
      ? t("format.durationDaysHours", { days, hours })
      : t("format.durationDays", { count: days });
  }
  if (hours > 0) {
    return minutes > 0
      ? t("format.durationHoursMinutes", { hours, minutes })
      : t("format.durationHours", { count: hours });
  }
  return t("format.durationMinutes", { count: Math.max(1, minutes) });
}

export function formatQuotaResetAbsolute(iso?: string | null, now: number = Date.now()): string {
  if (!iso) return "";
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms <= 0 || ms <= now) return "";
  const at = new Date(ms);
  const time = formatTimeShort(ms);
  const dayDiff = Math.round((startOfDay(at) - startOfDay(new Date(now))) / DAY_MS);
  if (dayDiff <= 0) return t("format.resetsAtTime", { time });
  if (dayDiff <= 6) {
    return t("format.resetsAtWeekday", { weekday: t(WEEKDAY_KEYS[at.getDay()]!), time });
  }
  return t("format.resetsAtDate", { date: formatMonthDay(at), time });
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 100_000) return `${Math.round(n / 1000)}K`;
  return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K`;
}

export const NBSP = "\u00a0";

export function nbUnit(value: string | number, unit: string): string {
  return `${value}${NBSP}${unit}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return nbUnit(0, "B");
  if (bytes < 1024) return nbUnit(Math.round(bytes), "B");
  if (bytes < 1024 * 1024) return nbUnit((bytes / 1024).toFixed(1).replace(/\.0$/, ""), "KB");
  if (bytes < 1024 ** 3) return nbUnit((bytes / 1024 ** 2).toFixed(1).replace(/\.0$/, ""), "MB");
  return nbUnit((bytes / 1024 ** 3).toFixed(1).replace(/\.0$/, ""), "GB");
}

export function formatRelativeAge(ts?: string | number | null): string {
  if (!ts) return "";
  const ms = typeof ts === "number" ? ts : new Date(ts).getTime();
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec < 60) return t("format.justNow");
  if (diffSec < 3600) return t("format.minutesAgo", { count: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t("format.hoursAgo", { count: Math.floor(diffSec / 3600) });
  return t("format.daysAgo", { count: Math.floor(diffSec / 86400) });
}

export function machineActivity(machine: CairnMachine) {
  if (!machine.online) {
    if (machine.starting) return t("format.machine.starting");
    const age = formatRelativeAge(machine.lastSeenAt);
    return machineOfflineAgeLabel(machine.offlineReason, age);
  }
  const running = machine.running?.length ?? 0;
  return running > 0 ? t("format.machine.runningCount", { count: running }) : t("format.machine.idle");
}

export function deviceName(m?: CairnMachine) {
  if (!m) return t("format.deviceFallback");
  return machineDisplayName({ name: m.name || m.hostname || m.id, capabilities: m.capabilities });
}

const providerNames: Record<string, string> = {
  claude: "Claude",
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  devin: "Devin",
  opencode: "OpenCode",
  codebuddy: "CodeBuddy",
  kiro: "Kiro CLI",
  "acp:kiro": "Kiro CLI",
  "opencode-go": "OpenCode Go",
  pi: "Pi",
  qoder: "Qoder",
  "minimax-code": "MiniMax Code",
  grok: "Grok",
  xai: "Grok",
  copilot: "GitHub Copilot",
  "github-copilot": "GitHub Copilot",
  dsh: "DSH",
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  gemini: "Google",
  deepseek: "DeepSeek",
  moonshot: "Moonshot",
  qwen: "Qwen",
};
const effortKeys: Record<string, I18nKey> = {
  auto: "format.effort.auto",
  none: "format.effort.none",
  minimal: "format.effort.minimal",
  low: "format.effort.low",
  medium: "format.effort.medium",
  high: "format.effort.high",
  xhigh: "format.effort.xhigh",
  max: "format.effort.max",
};

export const effortName = (level: string | null) => {
  const key = effortKeys[level ?? "auto"];
  return key ? t(key) : (level ?? t("format.effort.auto"));
};

export function providerName(key: string, label?: string) {
  if (key === "doubao" || key === "acp:doubao") return t("format.provider.doubao");
  return providerNames[key] ?? ACCOUNT_VENDOR_NAMES[key as AccountVendor] ?? label ?? key;
}

export const versionNumber = (reported?: string | null): string => reported?.match(/\d+(?:\.\d+)+[^\s)]*/)?.[0] ?? "";

function machineSystem(machine: CairnMachine): string {
  const { osPlatform: os, osDistribution } = machine.capabilities ?? {};
  if (os === "darwin") return "macOS";
  if (os === "linux") return linuxDistroLabel(osDistribution);
  return os === "windows" || os === "win32" ? "Windows" : (os ?? "");
}

const machineState = (machine: CairnMachine) => {
  const running = machine.running?.length ?? 0;
  return !machine.online
    ? machineOfflineLabel(machine.offlineReason)
    : running > 0
      ? t("format.machine.runningCount", { count: running })
      : t("format.machine.idle");
};

const joined = (parts: readonly (string | undefined)[]) => parts.filter(Boolean).join(" · ");

export function machineSpecs(machine: CairnMachine) {
  const { arch, hardware } = machine.capabilities ?? {};
  return {
    system: machineSystem(machine),
    state: machineState(machine),
    chip: joined([arch, hardware?.cpuCores ? t("format.machine.cores", { count: hardware.cpuCores }) : ""]),
    memory: hardware?.memoryTotalMb ? `${Math.max(1, Math.round(hardware.memoryTotalMb / 1024))} GB` : "",
    disk:
      hardware?.diskFreeMb !== undefined
        ? t("format.machine.diskFree", { size: `${Math.round(hardware.diskFreeMb / 1024)} GB` })
        : "",
  };
}

export function machineSpecLine(machine: CairnMachine): string {
  const { system, chip, memory, disk } = machineSpecs(machine);
  return joined([system, chip, memory, disk]);
}

export function projectSubtitle(project: CairnProject): string {
  if (project.githubRepo) return project.githubRepo;
  if (project.localPath) return project.localPath;
  if (project.repoKind === "github") return t("format.project.githubRepo");
  if (project.repoKind === "local") return t("format.project.localFolder");
  return "";
}

const EFFORT_LABELS: Record<string, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export function effortDisplayLabel(level?: string | null): string {
  const key = (level ?? "").trim().toLowerCase();
  return key ? (EFFORT_LABELS[key] ?? key) : t("format.effort.auto");
}

export function defaultEffortFor(
  levels: readonly string[] | null | undefined,
  thinkingDefault?: string | null,
): string | null {
  if (!levels || levels.length === 0) return null;
  if (thinkingDefault && levels.includes(thinkingDefault)) return thinkingDefault;
  for (const stop of ["high", "medium", ...levels]) {
    if (levels.includes(stop)) return stop;
  }
  return levels[0] ?? null;
}

export interface AutomationTriggerNotice {
  type: "automation_trigger";
  scheduleId: string;
  name: string;
  rule: string;
  triggerKind?: "schedule" | "manual" | "event" | "webhook" | "timeout";
}

export function extractAutomationTrigger(content: unknown): AutomationTriggerNotice | null {
  let parsed: unknown = content;
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== "automation_trigger") continue;
    if (typeof rec.scheduleId !== "string" || rec.scheduleId.length === 0) continue;
    if (typeof rec.name !== "string" || rec.name.length === 0) continue;
    if (typeof rec.rule !== "string") continue;
    const kind = rec.triggerKind;
    const triggerKind =
      kind === "schedule" || kind === "manual" || kind === "event" || kind === "webhook" || kind === "timeout"
        ? kind
        : undefined;
    return {
      type: "automation_trigger",
      scheduleId: rec.scheduleId,
      name: rec.name,
      rule: rec.rule,
      ...(triggerKind !== undefined ? { triggerKind } : {}),
    };
  }
  return null;
}
