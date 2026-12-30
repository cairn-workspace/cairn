import type { Scheduler } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { chief, dueEvent, project, schedule } from '../../db/schema.js';
import {
  notificationAwayEventId,
  processNotificationAwayDue,
  registerNotificationDelivery,
  setNotificationClockListener,
} from '../../integrations/notifications/notification-router.js';
import { nowMs } from '../../lib/ids.js';
import {
  dispatchActionWakes,
  sweepExpiredActionProposals,
} from '../../runtime/actions/action-proposals.js';
import { fireDueChiefWakes } from '../../services/coordinator/service.js';
import { dispatchHostedCleanup } from '../../services/projects/hosted-cleanup.js';
import { createPrAutoFixWatcher, PR_WATCH_INTERVAL_MS } from '../../services/tasks/pr-autofix.js';
import { handoffUnclaimedOwnershipWake, ownershipHandoffEventId } from '../../system/owner.js';
import { createDueRunner, type DueClock } from './due-events.js';
import { createScheduleRunner, type SchedulerDeps } from './scheduler-fire.js';
import { type AttachmentGcRun, createTickRunner, type SchedulerOptions } from './scheduler-tick.js';
import { repairStuckManualTriggerKeys, setScheduleClockListener } from './schedules.js';

export function createScheduler(
  deps: SchedulerDeps,
  opts: SchedulerOptions,
  gc?: AttachmentGcRun | null,
): Scheduler {
  registerNotificationDelivery(deps.db, deps.vapidKeys ?? null);
  let dueStarted = false;
  const prAutoFixWatcher = createPrAutoFixWatcher(deps, {
    githubFetch: deps.githubFetch ?? fetch,
    ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
  });
  const { runSchedule } = createScheduleRunner(deps);
  const { runTick, tick, stopGc } = createTickRunner(deps, opts, gc, runSchedule);

  const clock: DueClock = opts.clock ?? {
    now: nowMs,
    setTimer(callback, delayMs) {
      const handle = setTimeout(() => void callback(), delayMs);
      handle.unref?.();
      return handle;
    },
    clearTimer(handle) {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };

  function scheduleDeadline(row: { nextRunAt: number; retryNotBefore: number | null }): number {
    if (row.retryNotBefore !== null && row.retryNotBefore > row.nextRunAt)
      return row.retryNotBefore;
    return row.nextRunAt;
  }

  function archivedProject(projectId: string | null): boolean {
    if (projectId === null) return false;
    const projectRow = deps.db.select().from(project).where(eq(project.id, projectId)).get();
    return projectRow?.archivedAt != null;
  }

  function syncDueSources(): void {
    const liveSchedules = new Set<string>();
    for (const row of deps.db.select().from(schedule).all()) {
      if (!row.enabled || row.pausedReason !== null) {
        continue;
      }
      const effectiveNextRunAt = row.nextRunAt;
      if (effectiveNextRunAt === null || archivedProject(row.projectId)) continue;
      const id = `schedule:${row.id}`;
      liveSchedules.add(id);
      const deadline = scheduleDeadline({
        nextRunAt: effectiveNextRunAt,
        retryNotBefore: row.retryNotBefore,
      });
      const existing = deps.db.select().from(dueEvent).where(eq(dueEvent.id, id)).get();
      const now = clock.now();
      const deferred = existing !== undefined && deadline <= now && existing.dueAt > now;
      if (!deferred && (!existing || existing.dueAt !== deadline)) {
        dueRunner.upsert({ id, kind: 'schedule', dueAt: deadline });
      }
    }
    for (const event of deps.db.select().from(dueEvent).all()) {
      if (event.kind === 'schedule' && !liveSchedules.has(event.id)) {
        deps.db.delete(dueEvent).where(eq(dueEvent.id, event.id)).run();
      }
    }
    let wakeAt: number | null = null;
    for (const row of deps.db.select().from(chief).all()) {
      for (const wake of row.wakes) {
        const at = wake.at;
        if (typeof at !== 'number') continue;
        if (wakeAt === null || at < wakeAt) wakeAt = at;
      }
    }
    if (wakeAt === null) {
      deps.db.delete(dueEvent).where(eq(dueEvent.id, 'wake:next')).run();
      return;
    }
    const existingWake = deps.db.select().from(dueEvent).where(eq(dueEvent.id, 'wake:next')).get();
    const now = clock.now();
    const backedOff =
      existingWake !== undefined && existingWake.attempts > 0 && existingWake.dueAt > now;
    if (
      !backedOff &&
      (!existingWake ||
        wakeAt < existingWake.dueAt ||
        (existingWake.attempts === 0 && existingWake.dueAt !== wakeAt))
    ) {
      dueRunner.upsert({ id: 'wake:next', kind: 'wake', dueAt: wakeAt });
    }
  }

  const dueRunner = createDueRunner(
    deps.db,
    clock,
    {
      sweep: (_event, now) => runTick(now),
      'pr-watch': async (_event, now) => {
        await prAutoFixWatcher.sweep(now);
        return { rescheduleAt: now + PR_WATCH_INTERVAL_MS };
      },
      schedule: async (event, now) => {
        const id = event.id.slice('schedule:'.length);
        const row = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
        if (!row?.enabled || row.nextRunAt === null || archivedProject(row.projectId)) {
          return { rescheduleAt: null };
        }
        if (row.retryNotBefore !== null && row.retryNotBefore > now) {
          return { rescheduleAt: row.retryNotBefore };
        }
        if (row.nextRunAt > now) return { rescheduleAt: row.nextRunAt };
        await runSchedule(row, now);
        const after = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
        if (!after?.enabled || after.nextRunAt === null || archivedProject(after.projectId)) {
          return { rescheduleAt: null };
        }
        if (after.retryNotBefore !== null && after.retryNotBefore > now) {
          return { rescheduleAt: Math.max(after.nextRunAt, after.retryNotBefore) };
        }
        if (after.nextRunAt <= now) return { rescheduleAt: now + opts.tickMs };
        return { rescheduleAt: after.nextRunAt };
      },
      'ownership-handoff': (event, now) => {
        const prefix = ownershipHandoffEventId('');
        if (!event.id.startsWith(prefix)) return { rescheduleAt: null };
        return {
          rescheduleAt: handoffUnclaimedOwnershipWake(deps, event.id.slice(prefix.length), now),
        };
      },
      'notification-away': (event, now) => {
        const prefix = notificationAwayEventId('');
        if (!event.id.startsWith(prefix)) return { rescheduleAt: null };
        return processNotificationAwayDue(deps, event.id.slice(prefix.length), now);
      },
      wake: (_event, now) => {
        fireDueChiefWakes(deps, now);
        return { rescheduleAt: null };
      },
    },
    syncDueSources,
  );

  function ensureDue(id: string, kind: string, intervalMs: number): void {
    const existing = deps.db.select().from(dueEvent).where(eq(dueEvent.id, id)).get();
    if (existing) return;
    dueRunner.upsert({ id, kind, dueAt: clock.now(), intervalMs });
  }

  return {
    tick,
    start() {
      if (dueStarted) return;
      dueStarted = true;
      repairStuckManualTriggerKeys(deps.db);
      deps.db.delete(dueEvent).where(eq(dueEvent.id, 'gc:coordinator-snapshots')).run();
      deps.db.delete(dueEvent).where(eq(dueEvent.id, 'poll:ci')).run();
      sweepExpiredActionProposals(deps.db, nowMs(), deps.convHub);
      dispatchActionWakes(deps);
      if (deps.reposDir) dispatchHostedCleanup(deps.db, deps.reposDir);
      setScheduleClockListener(deps.db, () => dueRunner.arm());
      setNotificationClockListener(deps.db, () => dueRunner.arm());
      ensureDue('sweep:main', 'sweep', opts.tickMs);
      ensureDue('poll:pr-watch', 'pr-watch', PR_WATCH_INTERVAL_MS);
      dueRunner.arm();
    },
    stop() {
      dueStarted = false;
      setScheduleClockListener(deps.db, null);
      setNotificationClockListener(deps.db, null);
      dueRunner.stop();
      stopGc();
    },
  };
}
