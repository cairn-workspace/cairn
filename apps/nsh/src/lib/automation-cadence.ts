import { type I18nKey, t } from "../i18n";

export interface Cadence {
  every: "once" | "minutes" | "hours" | "time";
  at: number | null;
  minutes?: number;
  hours: number;
  hour: number;
  minute: number;
  days: number[];
}

const DAY_KEYS: readonly I18nKey[] = [
  "cadence.day.0",
  "cadence.day.1",
  "cadence.day.2",
  "cadence.day.3",
  "cadence.day.4",
  "cadence.day.5",
  "cadence.day.6",
];

export const MIN_MINUTE_STEP = 5;
export const MINUTE_STEPS = [5, 10, 15, 30] as const;
export const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12] as const;
export const DAY_LABELS: readonly string[] = new Proxy([] as unknown as string[], {
  get(target, prop, receiver) {
    if (prop === "length") return DAY_KEYS.length;
    if (typeof prop === "string" && /^[0-6]$/.test(prop)) return t(DAY_KEYS[Number(prop)]!);
    return Reflect.get(target, prop, receiver);
  },
});
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
export const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
export const WEEKDAYS = [1, 2, 3, 4, 5];

export const DEFAULT_CADENCE: Cadence = { every: "time", at: null, minutes: 15, hours: 1, hour: 9, minute: 0, days: WEEKDAYS };

function sortedDays(days: readonly number[]): number[] {
  return [...new Set(days)].sort((a, b) => a - b);
}

export function cadenceCron(cadence: Cadence): string {
  const days = sortedDays(cadence.days);
  const dow = days.length === 7 ? "*" : days.join(",") === "1,2,3,4,5" ? "1-5" : days.join(",");
  if (cadence.every === "minutes") {
    const step = Math.max(MIN_MINUTE_STEP, Math.floor(cadence.minutes ?? MINUTE_STEPS[0]));
    return `*/${step} * * * ${dow}`;
  }
  return cadence.every === "hours"
    ? `${cadence.minute} ${cadence.hours === 1 ? "*" : `*/${cadence.hours}`} * * ${dow}`
    : `${cadence.minute} ${cadence.hour} * * ${dow}`;
}

function parseDays(field: string): number[] | null {
  if (field === "*") return EVERY_DAY;
  const out: number[] = [];
  for (const part of field.split(",")) {
    const match = /^([0-7])(?:-([0-7]))?$/.exec(part);
    if (!match) return null;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    for (let day = from; day <= to; day++) out.push(day % 7);
  }
  return sortedDays(out);
}

export function parseCadence(cron: string | null | undefined): Cadence | null {
  const fields = (cron ?? "").trim().split(/\s+/);
  if (fields.length !== 5 || fields[2] !== "*" || fields[3] !== "*") return null;
  const days = parseDays(fields[4]!);
  if (!days || days.length === 0) return null;
  if (fields[1] === "*") {
    const minStep = /^\*\/(\d{1,2})$/.exec(fields[0]!);
    if (minStep) {
      const minutes = Number(minStep[1]);
      if (minutes < MIN_MINUTE_STEP || minutes > 59) return null;
      return { ...DEFAULT_CADENCE, every: "minutes", minutes, days };
    }
    if (fields[0] === "*") return null;
  }
  const step = /^(?:\*|\*\/(\d{1,2}))$/.exec(fields[1]!);
  if (step && /^\d{1,2}$/.test(fields[0]!)) {
    return { ...DEFAULT_CADENCE, every: "hours", minute: Number(fields[0]), hours: Number(step[1] ?? 1), days };
  }
  if (!/^\d{1,2}$/.test(fields[0]!) || !/^\d{1,2}$/.test(fields[1]!)) return null;
  return { ...DEFAULT_CADENCE, every: "time", minute: Number(fields[0]), hour: Number(fields[1]), days };
}

function daysLabel(days: readonly number[]): string {
  const key = sortedDays(days).join(",");
  if (key === "0,1,2,3,4,5,6") return t("cadence.everyDay");
  if (key === "1,2,3,4,5") return t("cadence.weekdays");
  if (key === "0,6") return t("cadence.weekends");
  const list = WEEK_ORDER.filter((d) => days.includes(d))
    .map((d) => DAY_LABELS[d])
    .join(t("cadence.daySep"));
  return t("cadence.weeklyDays", { days: list });
}

export function clockLabel(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function dayLabel(at: Date, now: Date): string {
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const away = Math.round((midnight(at) - midnight(now)) / 86_400_000);
  if (away === 0) return t("cadence.today");
  if (away === 1) return t("cadence.tomorrow");
  if (away === 2) return t("cadence.dayAfterTomorrow");
  return at.getFullYear() === now.getFullYear()
    ? t("cadence.monthDay", { month: at.getMonth() + 1, day: at.getDate() })
    : t("cadence.yearMonthDay", { year: at.getFullYear(), month: at.getMonth() + 1, day: at.getDate() });
}

export function momentLabel(at: number, now = Date.now()): string {
  const date = new Date(at);
  return `${dayLabel(date, new Date(now))} ${clockLabel(date.getHours(), date.getMinutes())}`;
}

export function nextRun(cadence: Cadence, now = Date.now()): number | null {
  if (cadence.every === "once") return cadence.at !== null && cadence.at > now ? cadence.at : null;
  const start = new Date(now);
  if (cadence.every === "minutes") {
    const step = cadence.minutes ?? MINUTE_STEPS[0];
    if (!Number.isInteger(step) || step < MIN_MINUTE_STEP || step > 59) return null;
    for (let ahead = 0; ahead <= 7; ahead++) {
      const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + ahead);
      if (!cadence.days.includes(day.getDay())) continue;
      for (let hour = 0; hour < 24; hour++) {
        for (let minute = 0; minute < 60; minute += step) {
          const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute).getTime();
          if (at > now) return at;
        }
      }
    }
    return null;
  }
  for (let ahead = 0; ahead <= 7; ahead++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + ahead);
    if (!cadence.days.includes(day.getDay())) continue;
    const hours =
      cadence.every === "time" ? [cadence.hour] : Array.from({ length: 24 }, (_, h) => h).filter((h) => h % cadence.hours === 0);
    for (const hour of hours) {
      const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, cadence.minute).getTime();
      if (at > now) return at;
    }
  }
  return null;
}

export function describeCadence(cadence: Cadence): string {
  if (cadence.every === "once") {
    return cadence.at === null ? t("cadence.once") : t("cadence.momentOnce", { moment: momentLabel(cadence.at) });
  }
  const days = daysLabel(cadence.days);
  if (cadence.every === "minutes") {
    const step = t("cadence.everyNMinutes", { minutes: cadence.minutes ?? MINUTE_STEPS[0] });
    return days === t("cadence.everyDay") ? step : t("cadence.daysStep", { days, step });
  }
  if (cadence.every === "time") return `${days} ${clockLabel(cadence.hour, cadence.minute)}`;
  const step = cadence.hours === 1 ? t("cadence.everyHour") : t("cadence.everyNHours", { hours: cadence.hours });
  const label = days === t("cadence.everyDay") ? step : t("cadence.daysStep", { days, step });
  return cadence.minute === 0 ? label : t("cadence.atMinute", { label, minute: cadence.minute });
}

export interface ScheduleLike {
  kind: string;
  cron?: string | null;
  at?: number | null;
  tz?: string | null;
  prompt?: string | null;
}

export function deviceZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function foreignZone(tz: string | null | undefined): string | null {
  return tz && tz !== deviceZone() ? tz : null;
}

export function describeSchedule(schedule: ScheduleLike): string {
  const cadence = parseCadence(schedule.cron);
  const zone = foreignZone(schedule.tz);
  const zoned = zone ? t("cadence.zoneSuffix", { zone }) : "";
  if (cadence) return `${describeCadence(cadence)}${zoned}`;
  if (schedule.kind === "cron") return `Cron ${schedule.cron ?? ""}${zoned}`;
  if (schedule.kind === "hourly") return t("cadence.everyHour");
  if (schedule.kind === "webhook") return t("cadence.onWebhook");
  if (schedule.kind === "event") return t("cadence.onEvent");
  if (schedule.kind === "once") {
    return schedule.at ? t("cadence.momentOnce", { moment: momentLabel(schedule.at) }) : t("cadence.once");
  }
  const at = schedule.at ? new Date(schedule.at) : null;
  const prefix = schedule.kind === "weekly" ? t("cadence.weeklyPrefix") : t("cadence.everyDay");
  return at ? `${prefix} ${clockLabel(at.getHours(), at.getMinutes())}` : prefix;
}

const PAUSED_KEYS: Record<string, I18nKey> = {
  "Task archived": "cadence.paused.taskArchived",
  "Thread archived": "cadence.paused.threadArchived",
  "Paused by worker": "cadence.paused.byWorker",
  "Paused after 10 consecutive scheduled runs without a human message": "cadence.paused.tenRuns",
  human_takeover: "cadence.paused.humanTakeover",
  paused: "cadence.paused.generic",
};

const FAILED_KEYS: Record<string, I18nKey> = { "missed the run window": "cadence.failed.missedWindow" };

function failureText(raw: string): string {
  const line = raw.trim();
  const knownKey = FAILED_KEYS[line];
  const known = knownKey ? t(knownKey) : /^[^\n]*[\u4e00-\u9fff][^\n]*$/.test(line) ? line : "";
  return known ? t("cadence.failurePrefix", { reason: known }) : "";
}

export interface ScheduleRunState {
  kind: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRunStatus: string | null;
  lastRunError?: string | null;
  pausedReason: string | null;
}

export function scheduleState(s: ScheduleRunState, now = Date.now()): { text: string; failed: boolean } {
  const error = s.lastRunError ?? "";
  if (s.pausedReason) {
    const knownKey = PAUSED_KEYS[s.pausedReason.trim()];
    if (knownKey) return { text: t(knownKey), failed: false };
    if (s.pausedReason === "retry_cap") {
      return { text: t("cadence.state.retryCap", { failure: failureText(error) }), failed: true };
    }
    return { text: t("cadence.state.errorPaused", { failure: failureText(s.pausedReason) }), failed: true };
  }
  if (s.lastRunStatus === "skipped_running") return { text: t("cadence.state.skippedRunning"), failed: false };
  if (error) return { text: t("cadence.state.lastFailed", { failure: failureText(error) }), failed: true };
  if (s.kind === "once" && s.nextRunAt === null && s.lastRunAt !== null) return { text: t("cadence.state.ran"), failed: false };
  if (!s.enabled) return { text: t("cadence.state.disabled"), failed: false };
  if (s.kind === "once") return { text: "", failed: false };
  return {
    text: s.nextRunAt === null ? t("cadence.state.waitingTrigger") : t("cadence.state.nextAt", { moment: momentLabel(s.nextRunAt, now) }),
    failed: false,
  };
}

export function automationTitle(prompt: string | null | undefined): string {
  const line = (prompt ?? "").split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
  const clean = line.trim().replace(/^(?:#{1,6}\s+|[-*•]\s+|>\s+)+/, "");
  return clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
}
