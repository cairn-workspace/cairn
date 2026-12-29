const CAIRN_SCHEDULE_TOOLS = new Set(['automations']);

const CREATE_TOOLS = new Set([
  'croncreate',
  'schedulewakeup',
  'create_cron_job',
  'update_cron_job',
]);

const MANAGE_TOOLS = new Set([
  'cronlist',
  'crondelete',
  'remotetrigger',
  'workflow',
  'delete_cron_job',
  'get_cron_job',
  'list_cron_jobs',
]);

export type ProviderScheduleToolKind = 'create' | 'manage';

function normalized(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s.-]+/g, '_');
}

function schedulerShaped(name: string): boolean {
  const compact = normalized(name);
  if (CAIRN_SCHEDULE_TOOLS.has(compact)) return false;
  if (compact.includes('cron')) return !compact.includes('current_time');
  if (!/(?:^|_)(?:schedule|scheduled|scheduler|wakeup|wake_up|reminder)(?:_|$)/.test(compact))
    return false;
  return /^(?:create|update|add|set|schedule|unschedule|enable|pause|resume|list|get|delete|remove|cancel)_/.test(
    compact,
  );
}

export function providerScheduleToolKind(name: string): ProviderScheduleToolKind | null {
  const compact = normalized(name);
  if (CAIRN_SCHEDULE_TOOLS.has(compact)) return null;
  if (CREATE_TOOLS.has(compact)) return 'create';
  if (MANAGE_TOOLS.has(compact)) return 'manage';
  if (!schedulerShaped(name)) return null;
  if (/^(?:create|update|add|set|schedule|wakeup|wake_up|reminder)/.test(compact)) return 'create';
  return 'manage';
}

export function isProviderScheduleTool(name: string): boolean {
  return providerScheduleToolKind(name) !== null;
}

export interface ProviderScheduleRequest {
  title: string;
  prompt: string;
  kind: 'once' | 'cron';
  at?: number;
  cron?: string;
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const CRON_FIELD =
  /^(?:\*|\*\/\d+|\d+|\d+-\d+|\d+(?:,\d+)*|\d+-\d+\/\d+|[A-Z]{3}(?:,[A-Z]{3})*|\?)$/;

function isCronExpression(value: string): boolean {
  const fields = value.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((field) => CRON_FIELD.test(field));
}

const RELATIVE_AT = /^now\s*\+\s*(\d+)\s*(minute|minutes|hour|hours|day|days|week|weeks)$/i;
const IN_AT = /^in\s+(\d+)\s*(minute|minutes|hour|hours|day|days|week|weeks)$/i;
const TOMORROW_AT = /^tomorrow(?:\s+(?:at\s+)?(\d{1,2}):(\d{2}))?$/i;
const TODAY_AT = /^today(?:\s+(?:at\s+)?(\d{1,2}):(\d{2}))?$/i;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const CLOCK_ONLY = /^(\d{1,2}):(\d{2})$/;

function wallClockInZone(atMs: number, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(atMs));
  const read = (type: string): number =>
    Number.parseInt(parts.find((part) => part.type === type)?.value ?? '0', 10);
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour') % 24,
    minute: read('minute'),
    second: read('second'),
  };
}

function zoneOffsetMs(atMs: number, timeZone: string): number {
  const wall = wallClockInZone(atMs, timeZone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  return asUtc - atMs;
}

function epochOf(wall: WallClock, timeZone: string): number {
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  return asUtc - zoneOffsetMs(asUtc, timeZone);
}

function addDays(wall: WallClock, days: number): WallClock {
  const date = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + days));
  return {
    ...wall,
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function relativeMs(count: number, unit: string): number {
  const size = 60_000;
  if (unit.startsWith('hour')) return count * 60 * size;
  if (unit.startsWith('day')) return count * 24 * 60 * size;
  if (unit.startsWith('week')) return count * 7 * 24 * 60 * size;
  return count * size;
}

export function parseScheduleAt(raw: string, nowMs: number, timeZone: string): number | null {
  const text = raw.trim();
  if (text === '') return null;
  const relative = RELATIVE_AT.exec(text) ?? IN_AT.exec(text);
  if (relative !== null) {
    const count = Number.parseInt(relative[1] ?? '', 10);
    if (!Number.isFinite(count)) return null;
    return nowMs + relativeMs(count, (relative[2] ?? 'minute').toLowerCase());
  }
  const wall = wallClockInZone(nowMs, timeZone);
  const tomorrow = TOMORROW_AT.exec(text);
  if (tomorrow !== null) {
    const day = addDays(wall, 1);
    if (tomorrow[1] === undefined) return epochOf(day, timeZone);
    return epochOf(
      { ...day, hour: Number(tomorrow[1]), minute: Number(tomorrow[2]), second: 0 },
      timeZone,
    );
  }
  const today = TODAY_AT.exec(text);
  if (today !== null) {
    if (today[1] === undefined) return epochOf(wall, timeZone);
    return epochOf(
      { ...wall, hour: Number(today[1]), minute: Number(today[2]), second: 0 },
      timeZone,
    );
  }
  const date = DATE_TIME.exec(text);
  if (date !== null) {
    return epochOf(
      {
        year: Number(date[1]),
        month: Number(date[2]),
        day: Number(date[3]),
        hour: Number(date[4] ?? 0),
        minute: Number(date[5] ?? 0),
        second: Number(date[6] ?? 0),
      },
      timeZone,
    );
  }
  const clock = CLOCK_ONLY.exec(text);
  if (clock !== null) {
    const at = { hour: Number(clock[1]), minute: Number(clock[2]), second: 0 };
    const candidate = epochOf({ ...wall, ...at }, timeZone);
    return candidate > nowMs ? candidate : epochOf({ ...addDays(wall, 1), ...at }, timeZone);
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function textField(args: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

function objectArgs(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
        return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function promptOf(args: Record<string, unknown>): string | null {
  return textField(args, [
    'query',
    'prompt',
    'message',
    'task',
    'text',
    'instructions',
    'description',
  ]);
}

function titleOf(args: Record<string, unknown>, prompt: string): string {
  return textField(args, ['title', 'name']) ?? prompt.replace(/\s+/g, ' ').slice(0, 50);
}

function rruleStart(raw: string): string | null {
  const match = /DTSTART:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(raw);
  if (match === null) return null;
  return `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:${match[6]}`;
}

export function providerScheduleRequestOf(
  name: string,
  rawArgs: unknown,
  nowMs: number,
  timeZone: string,
): ProviderScheduleRequest | null {
  if (providerScheduleToolKind(name) !== 'create') return null;
  const args = objectArgs(rawArgs);
  if (args === null) return null;
  const prompt = promptOf(args);
  if (prompt === null) return null;
  const title = titleOf(args, prompt);
  const cron = textField(args, ['cron', 'cron_expression', 'cronExpression']);
  if (cron !== null && isCronExpression(cron)) {
    return { title, prompt, kind: 'cron', cron };
  }
  const delay =
    typeof args.delaySeconds === 'number'
      ? args.delaySeconds
      : typeof args.delay_seconds === 'number'
        ? args.delay_seconds
        : null;
  if (delay !== null && Number.isFinite(delay) && delay >= 0) {
    return { title, prompt, kind: 'once', at: nowMs + delay * 1000 };
  }
  const at = textField(args, ['at', 'time', 'runAt', 'run_at', 'when', 'wakeAt', 'wake_at']);
  if (at !== null) {
    const parsed = parseScheduleAt(at, nowMs, timeZone);
    if (parsed !== null) return { title, prompt, kind: 'once', at: parsed };
  }
  const schedule = textField(args, ['schedule']);
  if (schedule === null) return null;
  if (
    textField(args, ['schedule_type', 'scheduleType']) === 'rrule' ||
    schedule.includes('RRULE:')
  ) {
    const start = rruleStart(schedule);
    const parsed = start === null ? null : parseScheduleAt(start, nowMs, timeZone);
    return parsed === null ? null : { title, prompt, kind: 'once', at: parsed };
  }
  if (isCronExpression(schedule)) return { title, prompt, kind: 'cron', cron: schedule };
  const parsed = parseScheduleAt(schedule, nowMs, timeZone);
  return parsed === null ? null : { title, prompt, kind: 'once', at: parsed };
}
