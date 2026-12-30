import { sweepIdleChiefUnread } from '../../integrations/notifications/notifications.js';
import { sweepPendingPushAlerts } from '../../integrations/notifications/push-alerts.js';
import { nowMs } from '../../lib/ids.js';
import {
  dispatchActionWakes,
  sweepExpiredActionProposals,
} from '../../runtime/actions/action-proposals.js';
import {
  drainEffects,
  effectRegistry,
  reconcileEffects,
} from '../../runtime/actions/external-effects.js';
import {
  ATTACHMENT_GC_INTERVAL_MS,
  type GcLogger,
  sweepAttachmentBatches,
  sweepStepSessions,
  sweepUploadParts,
} from '../../services/conversations/attachment-gc.js';
import { sweepIdleComposerDrafts } from '../../services/conversations/composer-drafts.js';
import { sweepCoordinatorQuotaRetries } from '../../services/coordinator/coordinator-quota-resume.js';
import { sweepOverlongChiefTurns } from '../../services/coordinator/coordinator-turns.js';
import { fireDueChiefWakes, sweepAbandonedChiefSteps } from '../../services/coordinator/service.js';
import { MACHINE_STALE_OFFLINE_MS, sweepStaleMachines } from '../../services/machines/machines.js';
import { sweepOfflineRunners } from '../../services/machines/runner-offline.js';
import { expireStalledStops } from '../../services/oar/oar-stop-timeout.js';
import { dispatchHostedCleanup } from '../../services/projects/hosted-cleanup.js';
import { sweepWaitingTaskTests } from '../../services/projects/main-catch-up.js';
import { sweepQuotaWaitSteps } from '../../services/providers/quota-wait.js';
import { retireSupersededWorkerSessions } from '../../services/tasks/build-stop.js';
import { sweepFailedRetries } from '../../services/tasks/needs-you.js';
import { repairStrandedWorkerTodos } from '../../services/tasks/stranded-todo-repair.js';
import { advanceMergeQueues } from '../../services/tasks/task-ship.js';
import { sweepOverlongAutomationRuns } from './automation-run-limit.js';
import type { DueClock } from './due-events.js';
import type { DueScheduleRow, SchedulerDeps } from './scheduler-fire.js';
import { dueSchedules } from './schedules.js';

export interface SchedulerOptions {
  tickMs: number;
  clock?: DueClock;
  logger?: {
    info?: (obj: object, msg?: string) => void;
    warn?: (obj: object, msg?: string) => void;
  };
}

export interface AttachmentGcRun {
  attachmentsDir: string;
  logger: GcLogger;
}

const HOST_SLEEP_GAP_MS = 60_000;
const HOST_SLEEPS_KEPT = 64;

export function createTickRunner(
  deps: SchedulerDeps,
  opts: SchedulerOptions,
  gc: AttachmentGcRun | null | undefined,
  runSchedule: (row: DueScheduleRow, now: number) => Promise<void>,
): {
  runTick: (now: number) => Promise<void>;
  tick: (now?: number) => Promise<void>;
  stopGc: () => void;
} {
  let alertsSweeping = false;
  let effectsSweeping = false;
  let quotaWaitsSweeping = false;
  let strandedRepairing = false;
  let lastGcAt = 0;
  let lastSweepWallAt: number | null = null;
  let hostWokeAt = Number.NEGATIVE_INFINITY;
  const hostSleeps: Array<{ from: number; to: number }> = [];
  const sleptSince = (from: number): number =>
    hostSleeps.reduce((sum, nap) => sum + Math.max(0, nap.to - Math.max(nap.from, from)), 0);
  let gcImmediate: NodeJS.Immediate | null = null;
  let gcBatches: ReturnType<typeof sweepAttachmentBatches> | null = null;

  function advanceGc(): void {
    if (!gc || !gcBatches) return;
    try {
      if (gcBatches.next().done) {
        gcBatches = null;
        gcImmediate = null;
        return;
      }
      gcImmediate = setImmediate(advanceGc);
      gcImmediate.unref();
    } catch (err) {
      gcBatches = null;
      gcImmediate = null;
      gc.logger.info(
        { err: err instanceof Error ? err.message : String(err) },
        'attachment gc failed (scheduler continues)',
      );
    }
  }

  function runTick(now: number): Promise<void> {
    const wall = nowMs();
    if (lastSweepWallAt !== null && wall - lastSweepWallAt > opts.tickMs + HOST_SLEEP_GAP_MS) {
      hostWokeAt = wall;
      hostSleeps.push({ from: lastSweepWallAt + opts.tickMs, to: wall });
      if (hostSleeps.length > HOST_SLEEPS_KEPT) hostSleeps.shift();
    }
    lastSweepWallAt = wall;
    const hostSettling = wall - hostWokeAt < MACHINE_STALE_OFFLINE_MS;
    sweepExpiredActionProposals(deps.db, now, deps.convHub);
    dispatchActionWakes(deps);
    if (deps.reposDir) dispatchHostedCleanup(deps.db, deps.reposDir, now);
    const pending: Promise<void>[] = [];
    if (!alertsSweeping) {
      alertsSweeping = true;
      void sweepPendingPushAlerts(deps.db, undefined, now)
        .catch(() => {
          process.stderr.write('Push alert recovery failed\n');
        })
        .finally(() => {
          alertsSweeping = false;
        });
    }
    if (!effectsSweeping) {
      effectsSweeping = true;
      void (async () => {
        await reconcileEffects(deps.db, effectRegistry, now);
        await drainEffects(deps.db, effectRegistry, { now });
      })()
        .catch(() => {
          process.stderr.write('External effects recovery failed\n');
        })
        .finally(() => {
          effectsSweeping = false;
        });
    }
    for (const row of dueSchedules(deps, now)) pending.push(runSchedule(row, now));
    sweepIdleChiefUnread(deps, now);
    fireDueChiefWakes(deps, now);
    sweepCoordinatorQuotaRetries(deps, now);
    if (!hostSettling) sweepStaleMachines(deps);
    sweepOverlongChiefTurns(deps, now, sleptSince);
    sweepOverlongAutomationRuns(deps, now, sleptSince);
    if (!hostSettling) {
      sweepAbandonedChiefSteps(deps, now);
    }
    const oarWorkers = deps.oarWorkers?.();
    if (oarWorkers !== undefined) {
      advanceMergeQueues(oarWorkers);
      sweepWaitingTaskTests(oarWorkers, now);
    }
    retireSupersededWorkerSessions(deps);
    if (oarWorkers !== undefined && !strandedRepairing) {
      strandedRepairing = true;
      pending.push(
        repairStrandedWorkerTodos(
          {
            db: deps.db,
            hub: deps.hub,
            user: deps.user,
            ...(deps.machineHub !== undefined ? { machineHub: deps.machineHub } : {}),
            ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
            store: oarWorkers.store,
            ...(oarWorkers.dataDir !== undefined ? { dataDir: oarWorkers.dataDir } : {}),
            ...(deps.attachmentsDir !== undefined ? { attachmentsDir: deps.attachmentsDir } : {}),
            dispatchDeps: oarWorkers,
          },
          now,
        )
          .then(() => undefined)
          .catch(() => {
            process.stderr.write('Stranded task repair failed\n');
          })
          .finally(() => {
            strandedRepairing = false;
          }),
      );
    }
    if (!quotaWaitsSweeping) {
      quotaWaitsSweeping = true;
      pending.push(
        sweepQuotaWaitSteps(deps, now)
          .then(() => undefined)
          .catch(() => {
            process.stderr.write('Quota wait sweep failed\n');
          })
          .finally(() => {
            quotaWaitsSweeping = false;
          }),
      );
    }
    if (!hostSettling) sweepOfflineRunners(deps, now);
    expireStalledStops(deps.db, { now });
    void sweepFailedRetries(deps).catch(() => {});
    if (
      gc !== undefined &&
      gc !== null &&
      gcBatches === null &&
      now - lastGcAt >= ATTACHMENT_GC_INTERVAL_MS
    ) {
      lastGcAt = now;
      try {
        gcBatches = sweepAttachmentBatches(
          { db: deps.db, attachmentsDir: gc.attachmentsDir, logger: gc.logger },
          now,
        );
        sweepIdleComposerDrafts(deps.db, now);
        advanceGc();
        sweepStepSessions(
          { db: deps.db, attachmentsDir: gc.attachmentsDir, logger: gc.logger },
          now,
        );
        sweepUploadParts({ attachmentsDir: gc.attachmentsDir, logger: gc.logger }, now);
      } catch (err) {
        gc.logger.info(
          { err: err instanceof Error ? err.message : String(err) },
          'attachment gc failed (scheduler continues)',
        );
      }
    }
    return Promise.all(pending).then(() => undefined);
  }

  function tick(now = nowMs()): Promise<void> {
    try {
      return runTick(now);
    } catch (err) {
      process.stderr.write(
        `Scheduler tick failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return Promise.resolve();
    }
  }

  function stopGc(): void {
    if (gcImmediate !== null) clearImmediate(gcImmediate);
    gcImmediate = null;
    gcBatches = null;
  }

  return { runTick, tick, stopGc };
}
