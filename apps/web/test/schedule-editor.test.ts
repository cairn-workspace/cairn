import type { ScheduleRecord } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { ApiError } from '../src/api/api-error.js';
import { mapSchedules } from '../src/api/mappers-resources.js';
import type { ScheduleRecord as DisplaySchedule } from '../src/fixtures/records.js';
import { EN } from '../src/i18n/en.js';
import { type TFunc, translate } from '../src/i18n/translate.js';
import { scheduleSummary, scheduleUnnamedCron } from '../src/pages/schedule-summary.js';
import {
  scheduleBody,
  scheduleDraft,
  scheduleEnded,
  schedulePauseReason,
  scheduleSaveError,
  scheduleTime,
  scheduleTitle,
  scheduleViewState,
  toWireSchedule,
} from '../src/schedules/schedule-model.js';

const NOW = Date.UTC(2026, 10, 4, 12);
const t: TFunc = (source, vars) => translate('zh', {}, source, vars);
const record: ScheduleRecord = {
  id: 'schedule-1', teamId: 'team-1', projectId: 'project-1', todoId: 'todo-1', chiefThreadId: null, kind: 'daily',
  cron: '0 9 * * *', prompt: 'Review the release', enabled: true, at: Date.UTC(2026, 10, 4, 1),
  tz: 'Asia/Shanghai', nextRunAt: NOW + 86_400_000, lastRunAt: NOW - 86_400_000,
  lastRunStatus: 'completed', pausedReason: null, createdBy: 'user-1',
  triggerSpec: null, precheckCommand: null, precheckTimeoutMs: 30_000, consecutiveFailures: 0, retryCount: 0, lastTriggerKey: null, lastPrecheckAt: null, lastPrecheckExitCode: null, lastPrecheckError: null, webhookMasked: null, webhookLastUsedAt: null, missedRunWindowMs: null,
  createdAt: NOW - 172_800_000,
  todo: { seqNum: 1, title: 'Release review', phase: 'done', projectName: 'cairn', ownerId: 'user-1' },
  thread: null,
};

describe('schedule editor wire values', () => {
  test('schedule summaries use the saved timezone for the same raw anchor and next run', () => {
    const schedule: DisplaySchedule = { ...record, at: Date.UTC(2026, 10, 5, 14, 15), nextRunAt: Date.UTC(2026, 10, 5, 14, 15) };
    const now = Date.UTC(2026, 10, 5, 13);
    expect(scheduleSummary({ ...schedule, tz: 'America/New_York' }, now, t)).toBe('每天 09:15 · 下次 今天 09:15');
    expect(scheduleSummary({ ...schedule, tz: 'Asia/Shanghai' }, now, t)).toBe('每天 22:15 · 下次 今天 22:15');
  });
  test('weekly summaries name the weekday in the saved timezone', () => {
    const at = Date.UTC(2026, 10, 5, 20, 15);
    const schedule: DisplaySchedule = { ...record, kind: 'weekly', at, nextRunAt: at };
    expect(scheduleSummary({ ...schedule, tz: 'Asia/Shanghai' }, NOW, t)).toBe('每周五 04:15 · 下次 11月6日 04:15');
    expect(scheduleSummary({ ...schedule, tz: 'America/New_York' }, NOW, t)).toBe('每周四 15:15 · 下次 11月5日 15:15');
    const en: TFunc = (source, vars) => translate('en', EN, source, vars);
    expect(scheduleSummary({ ...schedule, tz: 'Asia/Shanghai' }, NOW, en)).toBe('Fri weekly at 04:15 · Next Nov 6 04:15');
  });
  test('cron rows read common expressions in words and keep any other expression verbatim', () => {
    const at = Date.UTC(2026, 10, 4, 22, 15);
    const cron = (expr: string): DisplaySchedule => ({ ...record, kind: 'cron', cron: expr, at, nextRunAt: at });
    expect(scheduleSummary(cron('15 */6 * * *'), NOW, t)).toBe('每 6 小时 · 下次 11月5日 06:15');
    expect(scheduleSummary(cron('30 8 * * 1-5'), NOW, t)).toBe('工作日 08:30 · 下次 11月5日 06:15');
    expect(scheduleSummary(cron('5 7 * * *'), NOW, t)).toBe('每天 07:05 · 下次 11月5日 06:15');
    expect(scheduleSummary(cron('0 9 1 * *'), NOW, t)).toBe('每月 1 日 09:00 · 下次 11月5日 06:15');
    expect(scheduleUnnamedCron(cron('15 */6 * * *'), t)).toBeNull();
    expect(scheduleUnnamedCron(cron('0 9 1,15 * *'), t)).toBe('0 9 1,15 * *');
    expect(scheduleUnnamedCron({ ...cron('0 9 1,15 * *'), kind: 'daily' }, t)).toBeNull();
  });
  test('Today follows the saved timezone across midnight rather than the fixed UTC+8 date', () => {
    const nextRunAt = Date.UTC(2026, 10, 5, 6, 15);
    const schedule: DisplaySchedule = { ...record, at: nextRunAt, nextRunAt, tz: 'America/New_York' };
    expect(scheduleSummary(schedule, Date.UTC(2026, 10, 5, 4, 30), t)).toBe('每天 01:15 · 下次 11月5日 01:15');
    expect(scheduleSummary(schedule, Date.UTC(2026, 10, 5, 5, 30), t)).toBe('每天 01:15 · 下次 今天 01:15');
  });
  test('actual mapped missing-next rows never show an epoch date in shared summaries', () => {
    const [schedule] = mapSchedules([{ ...record, kind: 'once', nextRunAt: null }]);
    expect(schedule).toBeDefined();
    if (schedule === undefined) throw new Error('Mapped schedule missing');
    expect(schedule.nextRunAt).toBe(0);
    const en: TFunc = (source, vars) => translate('en', EN, source, vars);
    expect(scheduleSummary(schedule, NOW, en)).toContain('No upcoming run');
    expect(scheduleSummary(schedule, NOW, t)).not.toContain('1月1日');
    expect(scheduleSummary({ ...schedule, kind: 'daily' }, NOW, en)).toContain('Next run unavailable');
  });
  test('recognizes weekdays and retains a custom expression without rewriting it', () => {
    expect(scheduleDraft({ ...record, kind: 'cron', cron: '15 8 * * 1-5' }, NOW).trigger).toBe('weekdays');
    const custom = scheduleDraft({ ...record, kind: 'cron', at: null, cron: '*/20 8-17 * * MON-FRI' }, NOW);
    expect(custom.trigger).toBe('custom');
    expect(custom.cron).toBe('*/20 8-17 * * MON-FRI');
  });
  test('weekdays use the real cron input variant and preserve the saved prompt and pause state', () => {
    const body = scheduleBody({ ...scheduleDraft(record, NOW), trigger: 'weekdays', hour: '08', minute: '15' }, { ...record, enabled: false }, NOW);
    expect(body).toEqual({ todoId: 'todo-1', projectId: 'project-1', tz: 'Asia/Shanghai', prompt: 'Review the release', precheckCommand: null, enabled: false, kind: 'cron', cron: '15 8 * * 1-5' });
  });
  test('custom cron is trimmed and sent without a made-up client parser', () => {
    const body = scheduleBody({ ...scheduleDraft(record, NOW), trigger: 'custom', cron: '  */20 8-17 * * MON-FRI  ' }, record, NOW);
    expect(body).toMatchObject({ kind: 'cron', cron: '*/20 8-17 * * MON-FRI' });
    expect(() => scheduleBody({ ...scheduleDraft(record, NOW), trigger: 'custom', cron: '* *' }, record, NOW)).toThrow('Cron 需要 5 段');
  });
  test('named timezone converts its wall clock rather than the browser timezone', () => {
    expect(scheduleTime('2026-11-05', '09', '15', 'Asia/Shanghai')).toBe(Date.UTC(2026, 10, 5, 1, 15));
    expect(scheduleTime('2026-11-05', '09', '15', 'America/New_York')).toBe(Date.UTC(2026, 10, 5, 14, 15));
  });
  test('invalid calendar values and skipped DST wall clocks stay invalid', () => {
    expect(scheduleTime('2026-02-30', '09', '00', 'UTC')).toBeNull();
    expect(scheduleTime('2026-03-08', '02', '30', 'America/New_York')).toBeNull();
  });
  test('past one-time values are rejected without silently changing the chosen date', () => {
    expect(() => scheduleBody({ ...scheduleDraft(record, NOW), trigger: 'once', date: '2026-11-04', hour: '09', minute: '00' }, record, NOW)).toThrow('单次定时要选一个将来的时间');
  });
  test('a finished once row is distinct from a paused or auto-disabled row', () => {
    expect(scheduleViewState({ ...record, kind: 'once', nextRunAt: null })).toBe('finished');
    expect(scheduleViewState({ ...record, enabled: false })).toBe('paused');
    expect(scheduleViewState({ ...record, enabled: false, pausedReason: 'Host removed' })).toBe('disabled');
  });
  test('only one-time schedules that ran or have no next run count as ended', () => {
    expect(scheduleEnded({ kind: 'once', enabled: true, nextRunAt: NOW })).toBe(false);
    expect(scheduleEnded({ kind: 'once', enabled: true, nextRunAt: null })).toBe(true);
    expect(scheduleEnded({ kind: 'daily', enabled: false, nextRunAt: null })).toBe(false);
  });
  test('a one-time schedule the user paused stays in the list, not in Ended', () => {
    expect(
      scheduleEnded({
        kind: 'once',
        enabled: false,
        pausedReason: null,
        lastRunAt: null,
        nextRunAt: null,
      }),
    ).toBe(false);
    expect(
      scheduleEnded({
        kind: 'once',
        enabled: false,
        pausedReason: 'Task archived',
        lastRunAt: null,
        nextRunAt: null,
      }),
    ).toBe(true);
    expect(
      scheduleEnded({
        kind: 'once',
        enabled: false,
        pausedReason: null,
        lastRunAt: NOW,
        nextRunAt: null,
      }),
    ).toBe(true);
  });
  test('pause reasons read as plain Chinese and an agent-written reason is kept', () => {
    const t = ((key: string) => key) as TFunc;
    expect(schedulePauseReason('Task archived', t)).toBe('任务已归档，定时随之停用');
    expect(schedulePauseReason('git commit failed (1): pnpm-lock.yaml is staged\nhusky - pre-commit script failed (code 1)', t)).toBe('提交代码时被仓库检查拦下，本轮未能完成');
    expect(schedulePauseReason('Invalid cron expression: error at field 2', t)).toBe('运行出错，已停用');
    expect(schedulePauseReason('等 PR 合并后再继续', t)).toBe('等 PR 合并后再继续');
  });
  test('a completed once row paused during its run stays finished when it has no pause reason', () => {
    const finished = { ...record, kind: 'once' as const, nextRunAt: null, enabled: false };
    expect(scheduleViewState(finished)).toBe('finished');
    expect(scheduleViewState({ ...finished, pausedReason: 'Host removed' })).toBe('disabled');
  });
  test('editing a saved off-grid minute preserves it without expanding the form choices', () => {
    const offGrid = { ...record, at: Date.UTC(2026, 10, 4, 1, 7), cron: '7 9 * * *' };
    const draft = scheduleDraft(offGrid, NOW);
    expect(draft.minute).toBe('07');
    expect(scheduleBody(draft, offGrid, NOW)).toMatchObject({ kind: 'daily', at: offGrid.at });
  });

  test('a new schedule defaults to the next civil date across spring DST without changing existing anchors', () => {
    const saturdayLate = Date.UTC(2026, 2, 8, 4, 30);
    expect(scheduleDraft(null, saturdayLate, 'America/New_York').date).toBe('2026-03-08');
    expect(scheduleDraft({ ...record, at: saturdayLate, tz: 'America/New_York' }, saturdayLate).date).toBe('2026-03-07');
    expect(scheduleDraft({ ...record, kind: 'cron', at: null, tz: 'America/New_York' }, saturdayLate).date).toBe('2026-03-09');
  });

  test('an event schedule maps its trigger and posts the build-completion spec without a time anchor', () => {
    const triggered: ScheduleRecord = {
      ...record,
      kind: 'event',
      at: null,
      cron: null,
      nextRunAt: null,
      triggerSpec: { topic: 'todo.build.completed' },
    };
    const draft = scheduleDraft(triggered, NOW);
    expect(draft.trigger).toBe('event');
    expect(
      scheduleBody(
        draft,
        { todoId: 'todo-1', chiefThreadId: null, projectId: 'project-1', tz: 'UTC', enabled: true },
        NOW,
      ),
    ).toEqual({
      todoId: 'todo-1',
      projectId: 'project-1',
      tz: 'UTC',
      prompt: 'Review the release',
      precheckCommand: null,
      enabled: true,
      kind: 'event',
      triggerSpec: { topic: 'todo.build.completed' },
    });
    expect(scheduleViewState(triggered)).toBe('active');
  });

  test('a webhook schedule maps its trigger and posts a bare webhook body', () => {
    const hooked: ScheduleRecord = {
      ...record,
      kind: 'webhook',
      at: null,
      cron: null,
      nextRunAt: null,
      triggerSpec: null,
    precheckCommand: null,
    precheckTimeoutMs: 30_000,
    consecutiveFailures: 0,
    retryCount: 0,
    lastTriggerKey: null,
    lastPrecheckAt: null,
    lastPrecheckExitCode: null,
    lastPrecheckError: null,
      webhookMasked: 'cairn-wh-abc…wxyz',
    };
    const draft = scheduleDraft(hooked, NOW);
    expect(draft.trigger).toBe('webhook');
    expect(
      scheduleBody(
        draft,
        { todoId: 'todo-1', chiefThreadId: null, projectId: 'project-1', tz: 'UTC', enabled: true },
        NOW,
      ),
    ).toEqual({
      todoId: 'todo-1',
      projectId: 'project-1',
      tz: 'UTC',
      prompt: 'Review the release',
      precheckCommand: null,
      enabled: true,
      kind: 'webhook',
    });
  });

  test('trigger summaries name the trigger and read waiting instead of a missing date', () => {
    const [eventRow] = mapSchedules([
      {
        ...record,
        kind: 'event',
        at: null,
        cron: null,
        nextRunAt: null,
        triggerSpec: { topic: 'todo.build.completed' },
      },
    ]);
    const [hookRow] = mapSchedules([
      {
        ...record,
        kind: 'webhook',
        at: null,
        cron: null,
        nextRunAt: null,
        triggerSpec: null,
      },
    ]);
    expect(scheduleSummary(eventRow as DisplaySchedule, NOW, t)).toBe('事件触发 · 等待触发');
    expect(scheduleSummary(hookRow as DisplaySchedule, NOW, t)).toBe('Webhook 触发 · 等待触发');
    expect(scheduleSummary(eventRow as DisplaySchedule, NOW, t)).not.toContain('1月1日');
  });

  test('maps, displays, edits, and translates pause reasons for Coordinator-thread schedules without a todo', () => {
    const wire = {
      ...record,
      projectId: null,
      todoId: null,
      chiefThreadId: 'chief-thread-1',
      prompt: '每天早上 9 点总结竞品',
      pausedReason: 'Thread archived',
      todo: null,
      thread: { id: 'chief-thread-1', title: 'Coordinator', projectName: '' },
    } as ScheduleRecord;
    const [mapped] = mapSchedules([wire]);
    expect(mapped).toBeDefined();
    expect(scheduleTitle(mapped!)).toBe('每天早上 9 点总结竞品');
    expect(scheduleTitle({ ...mapped!, prompt: '' })).toBe('Coordinator');
    expect(scheduleTitle({ ...mapped!, thread: null })).toBe('每天早上 9 点总结竞品');
    expect(schedulePauseReason('Thread archived', t)).toBe('对话已归档，定时随之停用');
    expect(toWireSchedule(mapped!).chiefThreadId).toBe('chief-thread-1');
    const draft = scheduleDraft(toWireSchedule(mapped!), NOW);
    const body = scheduleBody(
      draft,
      { todoId: null, chiefThreadId: 'chief-thread-1', projectId: null, tz: 'Asia/Shanghai', enabled: true },
      NOW,
    );
    expect(body).toEqual({
      chiefThreadId: 'chief-thread-1',
      projectId: null,
      tz: 'Asia/Shanghai',
      prompt: '每天早上 9 点总结竞品',
      precheckCommand: null,
      enabled: true,
      kind: 'daily',
      at: expect.any(Number),
    });
  });

  test('maps server cron and archived-project errors to specific actionable copy', () => {
    const en: TFunc = (source, vars) => translate('en', EN, source, vars);
    const badCron = new ApiError(400, 'invalid schedule cron expression or timezone');
    expect(scheduleSaveError(badCron, t)).toBe('Cron 表达式或时区有误，请检查后重试。');
    expect(scheduleSaveError(badCron, en)).toBe(
      'The cron expression or timezone is invalid. Check it and try again.',
    );

    const archived = new ApiError(409, 'project p1 is archived; unarchive it before changing it');
    expect(scheduleSaveError(archived, t)).toBe(
      '所属项目已归档，取消归档后才能修改或运行定时任务。',
    );
    expect(scheduleSaveError(archived, en)).toBe(
      'This project is archived. Unarchive it before editing or running schedules.',
    );
  });
});
