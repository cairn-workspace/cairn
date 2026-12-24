import { readFileSync } from 'node:fs';
import { countLines } from '../../../scripts/testing/split-contract-helper.mjs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import * as schedules from '../src/services/schedules/schedules.js';

const schedulesDir = resolve(import.meta.dirname, '../src/services/schedules');


describe('schedules service split contract (#6216)', () => {
  test('keeps schedules.ts as a thin facade and bounds each domain sub-module', () => {
    expect(countLines(join(schedulesDir, 'schedules.ts'))).toBeLessThanOrEqual(120);
    const subModules = [
      'schedule-cadence.ts',
      'schedule-dispatch.ts',
      'schedule-crud.ts',
      'schedule-history.ts',
    ];
    for (const file of subModules) {
      expect(countLines(join(schedulesDir, file)), file).toBeLessThanOrEqual(700);
    }
  });

  test('preserves every public runtime export on schedules.ts', () => {
    const expectedExports = [
      'clearManualTriggerKeySql',
      'MANUAL_TRIGGER_KEY_PREFIX',
      'WORKER_SCHEDULE_MIN_INTERVAL_MS',
      'isWorkerSchedule',
      'serverTimezone',
      'ownerTimeZone',
      'isValidTimezone',
      'assertValidTimezone',
      'wallClockParts',
      'isTriggerKind',
      'isRecurring',
      'cronExpressionFor',
      'computeNextRunAt',
      'toScheduleRecord',
      'listSchedules',
      'assertScheduleProjectWritable',
      'assertScheduleTargetActive',
      'createSchedule',
      'updateSchedule',
      'deleteSchedule',
      'reenableSchedule',
      'setScheduleEnabled',
      'dueSchedules',
      'setScheduleClockListener',
      'notifyScheduleClock',
      'clearScheduleDueEvent',
      'clearManualTriggerKey',
      'repairStuckManualTriggerKeys',
      'updateNextRunAt',
      'updateNextRunAtIfUnmoved',
      'pauseSchedule',
      'ARCHIVED_SCHEDULE_PAUSE_REASON',
      'pauseTodoSchedule',
      'parseThreadCadence',
      'assertWorkerScheduleInterval',
      'workerScheduleRunHistory',
      'scheduleFailureIsTransient',
      'DISPATCH_CIRCUIT_BREAK_FAILURES',
      'SCHEDULE_FAILURE_RETRY_BACKOFF_MS',
      'recordScheduleFailure',
      'MISSED_RUN_WINDOW_MS',
      'applyMissedRunWindow',
      'recordScheduledDelivery',
      'quietScheduledTurns',
      'quietChiefMessageSql',
      'recordScheduledSessionFailure',
      'settleScheduledSessionCompletion',
      'formatScheduleFailureNotice',
      'notifyScheduleTarget',
      'finishScheduledStep',
    ] as const;
    for (const key of expectedExports) {
      expect(key in schedules, `missing export: ${key}`).toBe(true);
    }
  });
});
