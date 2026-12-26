import { type I18nKey, t } from "../i18n";

export const TIME_DIVIDER_GAP_MS = 5 * 60 * 1000;

export type TimestampInput = string | number | null | undefined;

const MONTH_SHORT_KEYS: readonly I18nKey[] = [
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
