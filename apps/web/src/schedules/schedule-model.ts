import type { CreateScheduleBody, ScheduleRecord } from '@cairn/shared';
import type { TFunc } from '../i18n/translate.js';
import { describeError } from '../lib/error-copy.js';
import type { ScheduleRecord as DisplaySchedule } from '../types/records.js';

export type ScheduleTrigger =
  | 'once'
  | 'hourly'
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'custom'
  | 'event'
  | 'webhook';

export function isTriggerSchedule(trigger: ScheduleTrigger | string): boolean {
  return trigger === 'event' || trigger === 'webhook';
}
export interface ScheduleDraft {
  trigger: ScheduleTrigger;
  hour: string;
  minute: string;
  date: string;
  cron: string;
  prompt: string;
  precheckCommand: string;
}

const pad = (value: number) => String(value).padStart(2, '0');

function clockParts(at: number, tz: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? '';
  return {
    date: `${value('year')}-${value('month')}-${value('day')}`,
    hour: value('hour'),
    minute: value('minute'),
  };
}

/** Today's calendar date (`YYYY-MM-DD`) on the schedule's wall clock. */
export function scheduleToday(now: number, tz: string): string {
  return clockParts(now, tz).date;
}

export function scheduleTime(
  date: string,
  hour: string,
  minute: string,
  tz: string,
): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}$/.test(hour) || !/^\d{2}$/.test(minute))
    return null;
  const [year, month, day] = date.split('-').map(Number);
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    Number(hour) > 23 ||
    Number(minute) > 59
  )
    return null;
  const wall = Date.UTC(year, month - 1, day, Number(hour), Number(minute));
  let candidate = wall;
  try {
    for (let iteration = 0; iteration < 4; iteration += 1) {
      const parts = clockParts(candidate, tz);
      const [y, m, d] = parts.date.split('-').map(Number);
      if (y === undefined || m === undefined || d === undefined) return null;
      const rendered = Date.UTC(y, m - 1, d, Number(parts.hour), Number(parts.minute));
      const delta = wall - rendered;
      if (delta === 0) break;
      candidate += delta;
    }
    const actual = clockParts(candidate, tz);
    return actual.date === date && actual.hour === hour && actual.minute === minute
      ? candidate
      : null;
  } catch {
    return null;
  }
}

export function scheduleDraft(
  schedule: ScheduleRecord | null,
  now: number,
  tz = 'UTC',
): ScheduleDraft {
  const clock = clockParts(
    schedule === null ? now : (schedule.at ?? now + 86_400_000),
    schedule?.tz ?? tz,
  );
  if (schedule === null) {
    const [year = 0, month = 0, day = 0] = clock.date.split('-').map(Number);
    clock.date = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
  }
  const weekdays =
    schedule?.kind === 'cron' ? /^(\d{1,2}) (\d{1,2}) \* \* 1-5$/.exec(schedule.cron ?? '') : null;
  return {
    trigger:
      schedule?.kind === 'cron'
        ? weekdays === null
          ? 'custom'
          : 'weekdays'
        : (schedule?.kind ?? 'daily'),
    ...clock,
    hour: weekdays === null ? (schedule === null ? '09' : clock.hour) : pad(Number(weekdays[2])),
    minute:
      weekdays === null ? (schedule === null ? '00' : clock.minute) : pad(Number(weekdays[1])),
    cron: schedule?.cron ?? '0 9 * * 1-5',
    prompt: schedule?.prompt ?? '',
    precheckCommand: schedule?.precheckCommand ?? '',
  };
}

export function cronHasFiveFields(cron: string): boolean {
  return cron.trim().split(/\s+/).length === 5;
}

const SCHEDULE_PROMPT_TITLE_MAX = 72;

function schedulePromptTitle(
  prompt: string | null | undefined,
  maxLength = SCHEDULE_PROMPT_TITLE_MAX,
): string | null {
  if (typeof prompt !== 'string') return null;
  for (const rawLine of prompt.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^(?:#{1,6}\s+|[-*•+]\s+|>\s+)+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned === '' || /^[-_*=~`]{3,}$/.test(cleaned)) continue;
    if (cleaned.length <= maxLength) return cleaned;
    return `${cleaned.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
  }
  return null;
}

export function scheduleContextLabel(
  schedule: Pick<DisplaySchedule, 'todo' | 'thread' | 'prompt'>,
): string | null {
  if (schedule.todo !== null) return null;
  if (schedulePromptTitle(schedule.prompt) === null) return null;
  const projectName = schedule.thread?.projectName?.trim() ?? '';
  if (projectName !== '') return projectName;
  const threadTitle = schedule.thread?.title?.trim() ?? '';
  return threadTitle !== '' ? threadTitle : null;
}

export function scheduleTitle(
  schedule: Pick<DisplaySchedule, 'todo' | 'thread' | 'prompt'>,
): string {
  if (schedule.todo !== null) return schedule.todo.title;
  const fromPrompt = schedulePromptTitle(schedule.prompt);
  if (fromPrompt !== null) return fromPrompt;
  if (schedule.thread?.title) return schedule.thread.title;
  return 'Coordinator';
}

export function scheduleBody(
  draft: ScheduleDraft,
  schedule: Pick<ScheduleRecord, 'todoId' | 'chiefThreadId' | 'projectId' | 'tz' | 'enabled'> & {
    kind?: ScheduleRecord['kind'];
    triggerSpec?: ScheduleRecord['triggerSpec'];
  },
  now: number,
): CreateScheduleBody {
  const base = {
    ...(schedule.todoId != null ? { todoId: schedule.todoId } : {}),
    ...(schedule.chiefThreadId != null ? { chiefThreadId: schedule.chiefThreadId } : {}),
    projectId: schedule.projectId,
    tz: schedule.tz,
    prompt: draft.prompt,
    precheckCommand: draft.precheckCommand.trim() === '' ? null : draft.precheckCommand.trim(),
    enabled: schedule.enabled,
  };
  if (draft.trigger === 'custom') {
    const cron = draft.cron.trim();
    if (!cronHasFiveFields(cron)) throw new Error('Cron 需要 5 段：分 时 日 月 周。');
    return { ...base, kind: 'cron', cron };
  }
  if (draft.trigger === 'weekdays')
    return { ...base, kind: 'cron', cron: `${Number(draft.minute)} ${Number(draft.hour)} * * 1-5` };
  if (draft.trigger === 'event') {
    const preserved =
      schedule.kind === 'event' && schedule.triggerSpec != null ? schedule.triggerSpec : null;
    return {
      ...base,
      kind: 'event',
      triggerSpec: preserved ?? { topic: 'todo.build.completed' },
    };
  }
  if (draft.trigger === 'webhook') {
    const preserved =
      schedule.kind === 'webhook' && schedule.triggerSpec != null ? schedule.triggerSpec : null;
    return {
      ...base,
      kind: 'webhook',
      ...(preserved !== null ? { triggerSpec: preserved } : {}),
    };
  }
  const at = scheduleTime(draft.date, draft.hour, draft.minute, schedule.tz);
  if (at === null) throw new Error('请选择这个时区里有效的日期和时间。');
  if (draft.trigger === 'once' && at <= now) throw new Error('单次定时要选一个将来的时间。');
  return { ...base, kind: draft.trigger, at };
}

export function scheduleViewState(
  schedule: ScheduleRecord,
): 'active' | 'paused' | 'disabled' | 'finished' {
  if (
    schedule.kind === 'once' &&
    schedule.nextRunAt === null &&
    schedule.lastRunAt !== null &&
    (schedule.lastRunStatus === 'completed' || schedule.lastRunStatus === 'no_update') &&
    schedule.pausedReason === null
  )
    return 'finished';
  if (!schedule.enabled) return schedule.pausedReason === null ? 'paused' : 'disabled';
  return 'active';
}

const PAUSE_REASONS: Record<string, string> = {
  'Task archived': '任务已归档，定时随之停用',
  'Thread archived': '对话已归档，定时随之停用',
  'Paused by worker': '执行任务的步骤暂停了它',
  'Paused after 10 consecutive scheduled runs without a human message':
    '连续 10 次定时运行均无人回复，已自动暂停',
  paused: '已暂停',
  retry_cap: '连续失败后已自动暂停',
  human_takeover: '你接管了对话，自动化已暂停',
};

export function schedulePauseReason(reason: string, t: TFunc): string {
  const trimmed = reason.trim();
  if (trimmed === '') return t('已暂停');
  const known = PAUSE_REASONS[trimmed];
  if (known !== undefined) return t(known);
  if (trimmed.startsWith('git commit failed')) return t('提交代码时被仓库检查拦下，本轮未能完成');
  return /\n|error|failed|exit|timed?\s*out/i.test(trimmed) ? t('运行出错，已停用') : reason;
}

const SCHEDULE_VALIDATION_KEYS: Record<string, true> = {
  'Cron 需要 5 段：分 时 日 月 周。': true,
  '请选择这个时区里有效的日期和时间。': true,
  '单次定时要选一个将来的时间。': true,
};

export function scheduleSaveError(failure: unknown, t: TFunc): string {
  if (failure instanceof Error) {
    const msg = failure.message;
    if (msg in SCHEDULE_VALIDATION_KEYS) return t(msg);
    if (/invalid schedule cron expression or timezone/i.test(msg)) {
      return t('Cron 表达式或时区有误，请检查后重试。');
    }
    if (/is archived|archived project/i.test(msg)) {
      return t('所属项目已归档，取消归档后才能修改或运行定时任务。');
    }
    if (/choose a future time/i.test(msg)) {
      return t('单次定时要选一个将来的时间。');
    }
  }
  return describeError(failure, t, { serverText: false }) ?? t('定时未能保存，请重试。');
}

export function scheduleEnded(schedule: {
  kind: string;
  enabled?: boolean;
  pausedReason?: string | null;
  lastRunAt?: number | null;
  nextRunAt: number | null;
}): boolean {
  if (schedule.kind !== 'once') return false;
  const pausedByUser =
    schedule.enabled === false && schedule.pausedReason == null && schedule.lastRunAt == null;
  return !pausedByUser && (schedule.enabled === false || schedule.nextRunAt === null);
}

export function toWireSchedule(schedule: DisplaySchedule): ScheduleRecord {
  return {
    ...schedule,
    chiefThreadId: schedule.chiefThreadId ?? null,
    cron: schedule.cron ?? null,
    prompt: schedule.prompt ?? '',
    enabled: schedule.enabled ?? true,
    pausedReason: schedule.pausedReason ?? null,
    lastRunAt: schedule.lastRunAt ?? null,
    lastRunStatus: schedule.lastRunStatus ?? null,
    lastRunError: schedule.lastRunError ?? null,
    triggerSpec: (schedule.triggerSpec ?? null) as ScheduleRecord['triggerSpec'],
    webhookMasked: schedule.webhookMasked ?? null,
    webhookLastUsedAt: schedule.webhookLastUsedAt ?? null,
    missedRunWindowMs: schedule.missedRunWindowMs ?? null,
    precheckCommand: schedule.precheckCommand ?? null,
    precheckTimeoutMs: schedule.precheckTimeoutMs ?? 30_000,
    consecutiveFailures: schedule.consecutiveFailures ?? 0,
    retryCount: schedule.retryCount ?? 0,
    lastTriggerKey: schedule.lastTriggerKey ?? null,
    lastPrecheckAt: schedule.lastPrecheckAt ?? null,
    lastPrecheckExitCode: schedule.lastPrecheckExitCode ?? null,
    lastPrecheckError: schedule.lastPrecheckError ?? null,
    createdAt: schedule.createdAt ?? null,
    thread: schedule.thread ?? null,
  };
}
