export interface Cadence {
  every: "once" | "hours" | "time";
  at: number | null;
  hours: number;
  hour: number;
  minute: number;
  days: number[];
}

export const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12] as const;
export const DAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"] as const;
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
export const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
export const WEEKDAYS = [1, 2, 3, 4, 5];

export const DEFAULT_CADENCE: Cadence = { every: "time", at: null, hours: 1, hour: 9, minute: 0, days: WEEKDAYS };

function sortedDays(days: readonly number[]): number[] {
  return [...new Set(days)].sort((a, b) => a - b);
}

export function cadenceCron(cadence: Cadence): string {
  const days = sortedDays(cadence.days);
  const dow = days.length === 7 ? "*" : days.join(",") === "1,2,3,4,5" ? "1-5" : days.join(",");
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
  const step = /^(?:\*|\*\/(\d{1,2}))$/.exec(fields[1]!);
  if (step && /^\d{1,2}$/.test(fields[0]!)) {
    return { ...DEFAULT_CADENCE, every: "hours", minute: Number(fields[0]), hours: Number(step[1] ?? 1), days };
  }
  if (!/^\d{1,2}$/.test(fields[0]!) || !/^\d{1,2}$/.test(fields[1]!)) return null;
  return { ...DEFAULT_CADENCE, every: "time", minute: Number(fields[0]), hour: Number(fields[1]), days };
}

function daysLabel(days: readonly number[]): string {
  const key = sortedDays(days).join(",");
  if (key === "0,1,2,3,4,5,6") return "每天";
  if (key === "1,2,3,4,5") return "工作日";
  if (key === "0,6") return "周末";
  return `每周${WEEK_ORDER.filter((d) => days.includes(d)).map((d) => DAY_LABELS[d]).join("、")}`;
}

export function clockLabel(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function dayLabel(at: Date, now: Date): string {
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const away = Math.round((midnight(at) - midnight(now)) / 86_400_000);
  if (away === 0) return "今天";
  if (away === 1) return "明天";
  if (away === 2) return "后天";
  const date = `${at.getMonth() + 1}月${at.getDate()}日`;
  return at.getFullYear() === now.getFullYear() ? date : `${at.getFullYear()}年${date}`;
}

export function momentLabel(at: number, now = Date.now()): string {
  const date = new Date(at);
  return `${dayLabel(date, new Date(now))} ${clockLabel(date.getHours(), date.getMinutes())}`;
}

export function nextRun(cadence: Cadence, now = Date.now()): number | null {
  if (cadence.every === "once") return cadence.at !== null && cadence.at > now ? cadence.at : null;
  const start = new Date(now);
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
  if (cadence.every === "once") return cadence.at === null ? "一次" : `${momentLabel(cadence.at)}，一次`;
  const days = daysLabel(cadence.days);
  if (cadence.every === "time") return `${days} ${clockLabel(cadence.hour, cadence.minute)}`;
  const step = cadence.hours === 1 ? "每小时" : `每 ${cadence.hours} 小时`;
  const label = days === "每天" ? step : `${days}${step}`;
  return cadence.minute === 0 ? label : `${label}，第 ${cadence.minute} 分钟`;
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
  const zoned = zone ? `（${zone} 时间）` : "";
  if (cadence) return `${describeCadence(cadence)}${zoned}`;
  if (schedule.kind === "cron") return `Cron ${schedule.cron ?? ""}${zoned}`;
  if (schedule.kind === "hourly") return "每小时";
  if (schedule.kind === "webhook") return "收到 Webhook 时";
  if (schedule.kind === "event") return "事件触发时";
  if (schedule.kind === "once") return schedule.at ? `${momentLabel(schedule.at)}，一次` : "一次";
  const at = schedule.at ? new Date(schedule.at) : null;
  const prefix = schedule.kind === "weekly" ? "每周" : "每天";
  return at ? `${prefix} ${clockLabel(at.getHours(), at.getMinutes())}` : prefix;
}

const PAUSED: Record<string, string> = {
  "Task archived": "任务已归档，已暂停",
  "Thread archived": "对话已归档，已暂停",
  "Paused by worker": "执行时被暂停",
  "Paused after 10 consecutive scheduled runs without a human message": "连续 10 次没有人回复，已暂停",
  human_takeover: "你接管了对话，已暂停",
  paused: "已暂停",
};

const FAILED: Record<string, string> = { "missed the run window": "错过了运行时间" };

function failureText(raw: string): string {
  const line = raw.trim();
  const known = FAILED[line] ?? (/^[^\n]*[\u4e00-\u9fff][^\n]*$/.test(line) ? line : "");
  return known ? `：${known}` : "";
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
    const known = PAUSED[s.pausedReason.trim()];
    if (known) return { text: known, failed: false };
    if (s.pausedReason === "retry_cap") return { text: `连续失败，已暂停${failureText(error)}`, failed: true };
    return { text: `出错了，已暂停${failureText(s.pausedReason)}`, failed: true };
  }
  if (s.lastRunStatus === "skipped_running") return { text: "上次跳过：前一次还没跑完", failed: false };
  if (error) return { text: `上次失败${failureText(error)}`, failed: true };
  if (s.kind === "once" && s.nextRunAt === null && s.lastRunAt !== null) return { text: "已运行", failed: false };
  if (!s.enabled) return { text: "已关闭", failed: false };
  if (s.kind === "once") return { text: "", failed: false };
  return { text: s.nextRunAt === null ? "等待触发" : `下次 ${momentLabel(s.nextRunAt, now)}`, failed: false };
}

export function automationTitle(prompt: string | null | undefined): string {
  const line = (prompt ?? "").split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
  const clean = line.trim().replace(/^(?:#{1,6}\s+|[-*•]\s+|>\s+)+/, "");
  return clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
}
