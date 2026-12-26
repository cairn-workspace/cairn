import { t } from "../i18n";
import { MONTH_SHORT_KEYS } from "./format";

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
}

export function oarEntryGroupState(
  entries: readonly OarGroupableEntry[],
  idx: number,
  hasTaskOrigin: boolean,
): {
  isFirstUser: boolean;
  isCoordinator: boolean;
  showDivider: boolean;
  groupedPrev: boolean;
  groupedNext: boolean;
} {
  const firstUserIdx = entries.findIndex((entry) => entry.kind === "user");
  const entry = entries[idx];
  const isFirstUser = entry?.kind === "user" && idx === firstUserIdx;
  const roleOf = (item: OarGroupableEntry | undefined, itemIdx: number) => {
    if (!item) return null;
    if (
      item.kind === "user" &&
      (item.sender === "coordinator" || (itemIdx === firstUserIdx && hasTaskOrigin))
    ) {
      return "coordinator";
    }
    return item.kind === "user" ? "user" : item.kind;
  };
  const role = roleOf(entry, idx);
  const prev = entries[idx - 1];
  const next = entries[idx + 1];
  return {
    isFirstUser,
    isCoordinator: role === "coordinator",
    showDivider: shouldShowTimeDivider(prev?.at, entry?.at),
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

export function oarRecordGroupProps<TOrigin>(
  group: ReturnType<typeof oarEntryGroupState>,
  origin: TOrigin | null,
) {
  return {
    groupedPrev: group.groupedPrev,
    groupedNext: group.groupedNext,
    hideFooter: group.groupedNext,
    isCoordinator: group.isCoordinator,
    coordinatorOrigin: origin,
    isFirstOrigin: group.isFirstUser && origin !== null,
  };
}
