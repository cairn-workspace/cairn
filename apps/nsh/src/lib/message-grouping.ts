import { t } from "../i18n";
import { MONTH_SHORT_KEYS } from "./format";
import type { TraceItem } from "./work-trace-types";

export const TIME_DIVIDER_GAP_MS = 5 * 60 * 1000;

export type TimestampInput = string | number | null | undefined;

function toMs(ts: TimestampInput): number | null {
  if (ts === null || ts === undefined || ts === "") return null;
  const ms = typeof ts === "number" ? ts : new Date(ts).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function localDayStart(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function isSameLocalDay(aMs: number, bMs: number): boolean {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function shouldShowTimeDivider(prevAt: TimestampInput, currAt: TimestampInput): boolean {
  const prevMs = toMs(prevAt);
  const currMs = toMs(currAt);
  if (prevMs === null || currMs === null) return false;
  if (!isSameLocalDay(prevMs, currMs)) return true;
  return currMs - prevMs >= TIME_DIVIDER_GAP_MS;
}

export function isGroupedUserPair(
  prev: { role?: string | null; at?: TimestampInput } | null | undefined,
  curr: { role?: string | null; at?: TimestampInput } | null | undefined,
  opts: { prevBlocked?: boolean; currBlocked?: boolean; hasIntervening?: boolean } = {},
): boolean {
  if (!prev || !curr) return false;
  if (prev.role !== "user" || curr.role !== "user") return false;
  if (opts.prevBlocked || opts.currBlocked || opts.hasIntervening) return false;
  const prevMs = toMs(prev.at);
  const currMs = toMs(curr.at);
  if (prevMs === null || currMs === null) return false;
  return !shouldShowTimeDivider(prevMs, currMs);
}

export function formatTimeDivider(at: TimestampInput, now = Date.now()): string {
  const ms = toMs(at);
  if (ms === null) return "";
  const time = clockTime(ms);
  const target = new Date(ms);
  const today = new Date(now);
  const days = Math.round((localDayStart(now) - localDayStart(ms)) / 86_400_000);
  if (days <= 0) return t("timeDivider.today", { time });
  if (days === 1) return t("timeDivider.yesterday", { time });
  const monthShort = t(MONTH_SHORT_KEYS[target.getMonth()]!);
  const month = target.getMonth() + 1;
  const day = target.getDate();
  if (target.getFullYear() === today.getFullYear()) {
    return t("timeDivider.date", { month, monthShort, day, time });
  }
  return t("timeDivider.yearDate", { year: target.getFullYear(), month, monthShort, day, time });
}

export interface OarGroupableEntry {
  kind: string;
  sender?: string;
  at?: TimestampInput;
  durationMs?: number;
  state?: string;
}

const RESPONSE_CONTINUATION_KINDS = new Set([
  "work",
  "assistant",
  "approval",
  "question",
  "error",
  "account_switch",
  "compaction",
]);

function entryEndMs(entry: Pick<OarGroupableEntry, "kind" | "at" | "durationMs">): number | null {
  const startMs = toMs(entry.at);
  if (startMs === null) return null;
  if (entry.kind === "work" && typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) && entry.durationMs > 0) {
    return startMs + entry.durationMs;
  }
  return startMs;
}

/**
 * Turn-based time section boundary for OAR transcripts:
 * - Never split a user turn from its work trace (duration trace) or reply/approval/question/error.
 * - Never split a work trace (duration trace) from the reply/outcome of the same turn.
 * - Measure the gap before the next turn from when the previous entry ENDED (start + durationMs for work).
 */
export function shouldShowTurnTimeDivider(
  prev: OarGroupableEntry | null | undefined,
  curr: OarGroupableEntry | null | undefined,
): boolean {
  if (!prev || !curr) return false;
  if (prev.kind === "user" && RESPONSE_CONTINUATION_KINDS.has(curr.kind)) return false;
  if (RESPONSE_CONTINUATION_KINDS.has(prev.kind) && RESPONSE_CONTINUATION_KINDS.has(curr.kind)) return false;
  if (prev.kind === "work" && prev.state === "active") return false;
  return shouldShowTimeDivider(entryEndMs(prev), curr.at);
}

/**
 * Turn-based time section boundary for chief/legacy message lists:
 * Never insert a divider between a user prompt and its assistant reply (even if the turn took > 5m).
 */
export function shouldShowChiefTimeDivider(
  prev: { role?: string | null; at?: TimestampInput } | null | undefined,
  curr: { role?: string | null; at?: TimestampInput } | null | undefined,
): boolean {
  if (!prev || !curr) return false;
  if (prev.role === "user" && curr.role === "assistant") return false;
  return shouldShowTimeDivider(prev.at, curr.at);
}

export function oarEntryGroupState(
  entries: readonly OarGroupableEntry[],
  idx: number,
  hasTaskOrigin: boolean,
  firstUserIndex?: number,
  hasEarlier = false,
): {
  isFirstUser: boolean;
  isCoordinator: boolean;
  showDivider: boolean;
  groupedPrev: boolean;
  groupedNext: boolean;
} {
  const firstUserIdx = firstUserIndex ?? entries.findIndex((entry) => entry.kind === "user");
  const entry = entries[idx];
  const isFirstUser = !hasEarlier && entry?.kind === "user" && idx === firstUserIdx;
  const roleOf = (item: OarGroupableEntry | undefined, itemIdx: number) => {
    if (!item) return null;
    if (item.kind === "user") {
      if (item.sender === "coordinator") return "coordinator";
      if (item.sender === "owner") return "user";
      if (item.sender === "system") return "system";
      if (itemIdx === firstUserIdx && hasTaskOrigin && !hasEarlier) return "coordinator";
      return "user";
    }
    return item.kind;
  };
  const role = roleOf(entry, idx);
  const prev = entries[idx - 1];
  const next = entries[idx + 1];
  return {
    isFirstUser,
    isCoordinator: role === "coordinator",
    showDivider: shouldShowTurnTimeDivider(prev, entry),
    groupedPrev: isGroupedUserPair(
      prev ? { role: roleOf(prev, idx - 1)!, at: prev.at } : null,
      entry ? { role: role!, at: entry.at } : null,
    ),
    groupedNext: isGroupedUserPair(
      entry ? { role: role!, at: entry.at } : null,
      next ? { role: roleOf(next, idx + 1)!, at: next.at } : null,
    ),
  };
}

export type OarEntryGroupState = ReturnType<typeof oarEntryGroupState>;

/** The runner reports the working folder before it repeats the request, so the request comes from the task until then. */
export function withFirstRequest(items: TraceItem[], request: { text: string; at?: string | number | null; partial: boolean }): TraceItem[] {
  if (request.partial || !request.text || items.some((item) => item.kind === "user")) return items;
  return [{ key: "first-request", kind: "user", text: request.text, at: request.at == null ? undefined : new Date(request.at).getTime() }, ...items];
}
