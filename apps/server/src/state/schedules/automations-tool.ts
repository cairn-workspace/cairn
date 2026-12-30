import {
  type AutomationsToolInput,
  automationsToolInputSchema,
  type ScheduleKind,
  type ScheduleTriggerSpec,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { schedule } from '../../db/schema.js';
import { HttpError, parseWith } from '../../lib/errors.js';
import { listAutomationRuns } from './automation-pipeline.js';
import { runScheduleNow } from './schedule-run.js';
import {
  assertScheduleProjectWritable,
  assertValidTimezone,
  clearManualTriggerKeySql,
  createSchedule,
  deleteSchedule,
  listSchedules,
  notifyScheduleClock,
  ownerTimeZone,
  type ScheduleDeps,
  setScheduleEnabled,
  toScheduleRecord,
  updateSchedule,
  wallClockParts,
} from './schedules.js';

export interface AutomationToolContext {
  teamId: string;
  createdBy: string;
  currentThreadId?: string | undefined;
  currentTodoId?: string | undefined;
  workerOnly?: boolean;
}

type Deps = ScheduleDeps & { user: Parameters<typeof deleteSchedule>[0]['user'] };

function resolveTarget(
  input: NonNullable<Extract<AutomationsToolInput, { action: 'create' }>['target']>,
  ctx: AutomationToolContext,
): { todoId?: string; chiefThreadId?: string } {
  if (input.currentTodo === true) {
    if (ctx.currentTodoId === undefined)
      throw new HttpError(400, 'currentTodo target is unavailable');
    return { todoId: ctx.currentTodoId };
  }
  if (input.currentThread === true) {
    if (ctx.currentThreadId === undefined)
      throw new HttpError(400, 'currentThread target is unavailable');
    return { chiefThreadId: ctx.currentThreadId };
  }
  if (ctx.workerOnly === true) {
    if (input.todoId !== ctx.currentTodoId) {
      throw new HttpError(403, 'worker automations can only target their current todo');
    }
    return { todoId: ctx.currentTodoId as string };
  }
  if (input.todoId !== undefined) return { todoId: input.todoId };
  if (input.threadId !== undefined) return { chiefThreadId: input.threadId };
  throw new HttpError(400, 'automation target is required');
}

function clockFields(
  trigger: NonNullable<Extract<AutomationsToolInput, { action: 'create' }>['trigger']>,
  tz: string,
): {
  kind: ScheduleKind;
  at: number | null;
  cron: string | null;
} {
  const at = trigger.at ?? null;
  if (trigger.kind === 'custom' || trigger.kind === 'cron') {
    return { kind: 'cron', at: null, cron: trigger.cron ?? null };
  }
  if (trigger.kind === 'weekdays') {
    const { minute, hour } = wallClockParts(at ?? Date.now(), tz);
    return {
      kind: 'cron',
      at: null,
      cron: `${minute} ${hour} * * 1-5`,
    };
  }
  if (trigger.kind === 'event' || trigger.kind === 'webhook') {
    return { kind: trigger.kind, at: null, cron: null };
  }
  return { kind: trigger.kind, at, cron: trigger.cron ?? null };
}

function triggerSpecOf(
  trigger: NonNullable<Extract<AutomationsToolInput, { action: 'create' }>['trigger']>,
): ScheduleTriggerSpec | null {
  if (trigger.kind !== 'event' && trigger.kind !== 'webhook') return null;
  const spec: ScheduleTriggerSpec = {
    ...(trigger.topic !== undefined ? { topic: trigger.topic as 'todo.build.completed' } : {}),
    ...(trigger.filter !== undefined ? { filter: trigger.filter } : {}),
    ...(trigger.waitTimeoutMs !== undefined ? { wait: { timeoutMs: trigger.waitTimeoutMs } } : {}),
  };
  return Object.keys(spec).length === 0 ? null : spec;
}

function requireRow(db: Db, id: string, teamId: string): typeof schedule.$inferSelect {
  const row = db.select().from(schedule).where(eq(schedule.id, id)).get();
  if (!row || row.teamId !== teamId) throw new HttpError(404, `automation ${id} not found`);
  return row;
}

export function executeAutomationsTool(
  deps: Deps,
  rawInput: unknown,
  ctx: AutomationToolContext,
): unknown {
  const input = parseWith(automationsToolInputSchema, rawInput, 'params');
  switch (input.action) {
    case 'list': {
      const rows = listSchedules(deps, ctx.teamId);
      if (input.target === undefined) return rows;
      const target = resolveTarget(input.target, ctx);
      return rows.filter(
        (row) =>
          (target.todoId !== undefined && row.todoId === target.todoId) ||
          (target.chiefThreadId !== undefined && row.chiefThreadId === target.chiefThreadId),
      );
    }
    case 'get': {
      const row = requireRow(deps.db, input.id, ctx.teamId);
      return toScheduleRecord(deps, row);
    }
    case 'create': {
      if (
        ctx.workerOnly === true &&
        input.target.currentTodo !== true &&
        input.target.todoId === undefined
      ) {
        throw new HttpError(403, 'worker automations can only target their current todo');
      }
      const target = resolveTarget(input.target, ctx);
      if (ctx.workerOnly === true && target.todoId !== undefined) {
        const existingForTodo = deps.db
          .select({ id: schedule.id })
          .from(schedule)
          .where(eq(schedule.todoId, target.todoId))
          .get();
        if (existingForTodo !== undefined) {
          throw new HttpError(409, 'current todo already has an automation; update it instead');
        }
      }
      const tz = input.trigger.tz ?? ownerTimeZone(deps.db, ctx.teamId);
      assertValidTimezone(tz);
      const clock = clockFields(input.trigger, tz);
      return createSchedule(deps, {
        ...target,
        teamId: ctx.teamId,
        createdBy: ctx.createdBy,
        kind: clock.kind as never,
        at: clock.at,
        cron: clock.cron,
        tz,
        prompt: input.prompt,
        triggerSpec: triggerSpecOf(input.trigger) as never,
        precheckCommand: input.precheck?.command ?? null,
        ...(input.precheck?.timeoutMs !== undefined
          ? { precheckTimeoutMs: input.precheck.timeoutMs }
          : {}),
      } as never);
    }
    case 'update': {
      const existing = requireRow(deps.db, input.id, ctx.teamId);
      const trigger = input.trigger;
      const tz = trigger?.tz ?? existing.tz;
      assertValidTimezone(tz);
      const clock =
        trigger !== undefined
          ? clockFields(trigger, tz)
          : { kind: existing.kind, at: existing.at, cron: existing.cron };
      const updated = updateSchedule(deps, input.id, {
        teamId: ctx.teamId,
        todoId: existing.todoId ?? undefined,
        chiefThreadId: existing.chiefThreadId ?? undefined,
        projectId: existing.projectId,
        kind: clock.kind as never,
        at: clock.at,
        cron: clock.cron,
        tz,
        prompt: input.prompt ?? existing.prompt,
        triggerSpec:
          trigger !== undefined
            ? (triggerSpecOf(trigger) as never)
            : (existing.triggerSpec as never),
        precheckCommand:
          input.precheck === null ? null : (input.precheck?.command ?? existing.precheckCommand),
        precheckTimeoutMs: input.precheck?.timeoutMs ?? existing.precheckTimeoutMs,
      } as never);
      if (updated === null) throw new HttpError(404, `automation ${input.id} not found`);
      return updated.record;
    }
    case 'pause': {
      const row = requireRow(deps.db, input.id, ctx.teamId);
      assertScheduleProjectWritable(deps.db, ctx.teamId, row);
      deps.db
        .update(schedule)
        .set({
          enabled: false,
          nextRunAt: null,
          retryNotBefore: null,
          pausedReason: input.reason ?? 'paused',
          lastTriggerKey: clearManualTriggerKeySql(),
        })
        .where(and(eq(schedule.id, row.id), eq(schedule.teamId, ctx.teamId)))
        .run();
      notifyScheduleClock(deps.db, deps);
      return toScheduleRecord(deps, requireRow(deps.db, input.id, ctx.teamId));
    }
    case 'resume': {
      const record = setScheduleEnabled(deps, input.id, { enabled: true }, ctx.teamId);
      if (record === null) throw new HttpError(404, `automation ${input.id} not found`);
      return record;
    }
    case 'delete': {
      if (!deleteSchedule(deps, input.id, ctx.teamId)) {
        throw new HttpError(404, `automation ${input.id} not found`);
      }
      return { deleted: true, id: input.id };
    }
    case 'run_now':
      return runScheduleNow(deps as never, ctx.teamId, input.id);
    case 'runs':
      requireRow(deps.db, input.id, ctx.teamId);
      return listAutomationRuns(deps.db, input.id, input.limit ?? 20);
  }
}
