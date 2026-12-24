import { randomUUID } from 'node:crypto';
import {
  isServerVersionNewer,
  type MachineCapabilities,
  parseReportedCapabilities,
  parseStoredCapabilities,
  type RunnerAutoUpdateReason,
  type RunnerUpdatePolicy,
  runnerNeedsVersionUpdate,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import type { TeamStreamHub } from '../system/events.js';
import type { ReleaseWatcher } from '../system/release-watcher.js';
import { readServerVersionInfo } from '../system/server-version.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { readRunnerPackages } from './runner-packages.js';

export type RunnerUpdateMachineState =
  | 'queued'
  | 'downloading'
  | 'waiting-idle'
  | 'swapping'
  | 'updated'
  | 'rolled-back'
  | 'failed'
  | 'skipped';

export interface RunnerUpdateMachineEntry {
  readonly machineId: string;
  readonly machineName: string;
  readonly fromVersion: string | null;
  readonly targetVersion: string;
  status: RunnerUpdateMachineState;
  activeTaskCount?: number;
  reason?: RunnerAutoUpdateReason | 'offline' | 'up-to-date' | 'unsupported' | 'dispatch-failed';
  failedVersion?: string;
  restoredVersion?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface RunnerUpdateBatch {
  readonly batchId: string;
  readonly teamId: string;
  readonly targetVersion: string;
  readonly updatePolicy: RunnerUpdatePolicy;
  readonly maxConcurrency: number;
  readonly keepTerminals: boolean;
  readonly stopOnFailure: boolean;
  status: 'running' | 'completed' | 'completed_with_errors';
  readonly startedAt: number;
  finishedAt?: number;
  readonly machines: RunnerUpdateMachineEntry[];
}

export interface RunnerUpdateTeamStatus {
  readonly targetVersion: string | null;
  readonly outdatedMachineIds: string[];
  readonly activeBatch: RunnerUpdateBatch | null;
}

export interface SingleRunnerUpdateResult {
  readonly ok: boolean;
  readonly machineId: string;
  readonly targetVersion: string | null;
  readonly status: 'started' | 'up-to-date' | 'unsupported' | 'rolled-back';
  readonly updatePolicy: RunnerUpdatePolicy;
  readonly keepTerminals: boolean;
}

interface PendingMachineUpdate {
  readonly targetVersion: string;
  readonly updatePolicy: RunnerUpdatePolicy;
  readonly keepTerminals: boolean;
  readonly batchId?: string;
}

export interface RunnerUpdateContext {
  readonly db: Db;
  readonly hub: TeamStreamHub;
  readonly machineHub: MachineWakeHub;
  readonly deployRecordPath?: string;
  readonly runnerPackagesDir?: string;
  readonly releaseWatcher?: ReleaseWatcher;
  runnerUpdateOrchestrator?: RunnerUpdateOrchestrator;
}

export interface RunnerUpdateOrchestrator {
  resolveTargetVersion(ctx: RunnerUpdateContext): string | null;
  listOutdatedOnlineRunners(
    ctx: RunnerUpdateContext,
    teamId: string,
    overrideTarget?: string,
  ): string[];
  getPendingUpdatePolicy(machineId: string): RunnerUpdatePolicy | undefined;
  triggerSingleRunnerUpdate(
    ctx: RunnerUpdateContext,
    teamId: string,
    machineId: string,
    opts?: {
      targetVersion?: string;
      updatePolicy?: RunnerUpdatePolicy;
      keepTerminals?: boolean;
    },
  ): SingleRunnerUpdateResult;
  startUpdateAll(
    ctx: RunnerUpdateContext,
    teamId: string,
    opts?: {
      machineIds?: readonly string[];
      maxConcurrency?: number;
      targetVersion?: string;
      updatePolicy?: RunnerUpdatePolicy;
      keepTerminals?: boolean;
      stopOnFailure?: boolean;
    },
  ): RunnerUpdateBatch;
  onMachinePresence(
    ctx: RunnerUpdateContext,
    machineId: string,
    teamId: string,
    reportedCapabilities: unknown,
  ): void;
  getTeamStatus(
    ctx: RunnerUpdateContext,
    teamId: string,
    overrideTarget?: string,
  ): RunnerUpdateTeamStatus;
}

function resolveLatestVersion(
  latestRelease: string | null,
  serverVersion: string | null,
): string | null {
  if (latestRelease !== null && serverVersion !== null) {
    return isServerVersionNewer(latestRelease, serverVersion) ? latestRelease : serverVersion;
  }
  return latestRelease ?? serverVersion;
}

function isInFlight(status: RunnerUpdateMachineState): boolean {
  return status === 'downloading' || status === 'waiting-idle' || status === 'swapping';
}

function isErrorTerminal(status: RunnerUpdateMachineState): boolean {
  return status === 'rolled-back' || status === 'failed';
}

function isTerminal(status: RunnerUpdateMachineState): boolean {
  return (
    status === 'updated' || status === 'rolled-back' || status === 'failed' || status === 'skipped'
  );
}

function effectiveCapsOf(reported: unknown, stored: unknown): MachineCapabilities | null {
  return (
    (reported !== undefined ? parseReportedCapabilities(reported) : undefined) ??
    parseStoredCapabilities(stored) ??
    null
  );
}

export function createRunnerUpdateOrchestrator(): RunnerUpdateOrchestrator {
  const batchesByTeam = new Map<string, RunnerUpdateBatch>();
  const pendingByMachine = new Map<string, PendingMachineUpdate>();

  function resolveTargetVersion(ctx: RunnerUpdateContext): string | null {
    const serverVersion = readServerVersionInfo({ deployRecordPath: ctx.deployRecordPath }).version;
    const packages = readRunnerPackages(ctx.runnerPackagesDir);
    const latestRunner =
      (packages.ok ? packages.manifest.version : null) ??
      ctx.releaseWatcher?.latestRunnerRelease?.() ??
      null;
    return (
      latestRunner ??
      resolveLatestVersion(ctx.releaseWatcher?.latestRelease() ?? null, serverVersion)
    );
  }

  function listOutdatedOnlineRunners(
    ctx: RunnerUpdateContext,
    teamId: string,
    overrideTarget?: string,
  ): string[] {
    const targetVersion = overrideTarget ?? resolveTargetVersion(ctx);
    if (targetVersion === null) return [];
    const rows = ctx.db
      .select()
      .from(machine)
      .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
      .all();
    const outdated: string[] = [];
    for (const row of rows) {
      if (!row.online || !ctx.machineHub.isConnected(row.id)) continue;
      const caps = parseStoredCapabilities(row.capabilities);
      if (caps == null) continue;
      const autoUpdate = caps.runnerAutoUpdate;
      if (autoUpdate?.supported !== true || autoUpdate.state === 'unsupported') continue;
      if (autoUpdate.state === 'rolled-back' && autoUpdate.failedVersion === targetVersion) {
        continue;
      }
      if (caps.runnerReleaseVersion === targetVersion) continue;
      if (!runnerNeedsVersionUpdate(caps, targetVersion)) continue;
      outdated.push(row.id);
    }
    return outdated;
  }

  function finalizeBatchIfDone(batch: RunnerUpdateBatch): void {
    if (batch.status !== 'running') return;
    if (!batch.machines.every((m) => isTerminal(m.status))) return;
    const hasErrors = batch.machines.some((m) => isErrorTerminal(m.status));
    batch.status = hasErrors ? 'completed_with_errors' : 'completed';
    batch.finishedAt = Date.now();
  }

  function dispatchNextQueued(ctx: RunnerUpdateContext, batch: RunnerUpdateBatch): void {
    if (batch.status !== 'running') return;
    if (batch.stopOnFailure && batch.machines.some((m) => isErrorTerminal(m.status))) {
      for (const entry of batch.machines) {
        if (entry.status === 'queued') {
          entry.status = 'skipped';
          entry.reason = 'failed';
          entry.finishedAt = Date.now();
        }
      }
      finalizeBatchIfDone(batch);
      return;
    }
    let active = batch.machines.filter((m) => isInFlight(m.status)).length;
    for (const entry of batch.machines) {
      if (active >= batch.maxConcurrency) break;
      if (entry.status !== 'queued') continue;
      const now = Date.now();
      const sent = ctx.machineHub.sendToMachine(entry.machineId, {
        type: 'runner.update',
        targetVersion: batch.targetVersion,
        updatePolicy: batch.updatePolicy,
        batchId: batch.batchId,
        keepTerminals: batch.keepTerminals,
      });
      if (!sent) {
        entry.status = 'failed';
        entry.reason = 'dispatch-failed';
        entry.finishedAt = now;
        continue;
      }
      entry.status = 'downloading';
      entry.startedAt = now;
      pendingByMachine.set(entry.machineId, {
        targetVersion: batch.targetVersion,
        updatePolicy: batch.updatePolicy,
        keepTerminals: batch.keepTerminals,
        batchId: batch.batchId,
      });
      active += 1;
    }
    finalizeBatchIfDone(batch);
  }

  function triggerSingleRunnerUpdate(
    ctx: RunnerUpdateContext,
    teamId: string,
    machineId: string,
    opts?: { targetVersion?: string; updatePolicy?: RunnerUpdatePolicy; keepTerminals?: boolean },
  ): SingleRunnerUpdateResult {
    const row = ctx.db
      .select()
      .from(machine)
      .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
      .get();
    if (!row) throw notFound(`machine ${machineId}`);
    if (!row.online || !ctx.machineHub.isConnected(row.id)) {
      throw new HttpError(409, 'machine is offline');
    }
    const updatePolicy: RunnerUpdatePolicy = opts?.updatePolicy ?? 'drain';
    const keepTerminals = opts?.keepTerminals ?? true;
    const targetVersion = opts?.targetVersion ?? resolveTargetVersion(ctx);
    const caps = parseStoredCapabilities(row.capabilities);
    const autoUpdate = caps?.runnerAutoUpdate;
    if (autoUpdate?.supported !== true || autoUpdate.state === 'unsupported') {
      return {
        ok: false,
        machineId: row.id,
        targetVersion,
        status: 'unsupported',
        updatePolicy,
        keepTerminals,
      };
    }
    if (targetVersion === null || caps?.runnerReleaseVersion === targetVersion) {
      return {
        ok: true,
        machineId: row.id,
        targetVersion,
        status: 'up-to-date',
        updatePolicy,
        keepTerminals,
      };
    }
    if (autoUpdate.state === 'rolled-back' && autoUpdate.failedVersion === targetVersion) {
      return {
        ok: false,
        machineId: row.id,
        targetVersion,
        status: 'rolled-back',
        updatePolicy,
        keepTerminals,
      };
    }
    if (!runnerNeedsVersionUpdate(caps, targetVersion)) {
      return {
        ok: true,
        machineId: row.id,
        targetVersion,
        status: 'up-to-date',
        updatePolicy,
        keepTerminals,
      };
    }
    const sent = ctx.machineHub.sendToMachine(row.id, {
      type: 'runner.update',
      targetVersion,
      updatePolicy,
      keepTerminals,
    });
    if (!sent) throw new HttpError(409, 'machine is offline');
    pendingByMachine.set(row.id, { targetVersion, updatePolicy, keepTerminals });
    return {
      ok: true,
      machineId: row.id,
      targetVersion,
      status: 'started',
      updatePolicy,
      keepTerminals,
    };
  }

  function startUpdateAll(
    ctx: RunnerUpdateContext,
    teamId: string,
    opts?: {
      machineIds?: readonly string[];
      maxConcurrency?: number;
      targetVersion?: string;
      updatePolicy?: RunnerUpdatePolicy;
      keepTerminals?: boolean;
      stopOnFailure?: boolean;
    },
  ): RunnerUpdateBatch {
    const targetVersion = opts?.targetVersion ?? resolveTargetVersion(ctx);
    if (targetVersion === null) throw new HttpError(409, 'no target runner version available');
    const updatePolicy: RunnerUpdatePolicy = opts?.updatePolicy ?? 'drain';
    const maxConcurrency = Math.max(1, Math.min(8, Math.floor(opts?.maxConcurrency ?? 1)));
    const keepTerminals = opts?.keepTerminals ?? true;
    const stopOnFailure = opts?.stopOnFailure ?? false;

    const filterSet =
      opts?.machineIds !== undefined && opts.machineIds.length > 0
        ? new Set(opts.machineIds)
        : null;
    const rows = ctx.db
      .select()
      .from(machine)
      .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
      .all()
      .filter((row) => filterSet === null || filterSet.has(row.id));

    const now = Date.now();
    const entries: RunnerUpdateMachineEntry[] = [];
    for (const row of rows) {
      const caps = parseStoredCapabilities(row.capabilities);
      const fromVersion = caps?.runnerReleaseVersion ?? null;
      const autoUpdate = caps?.runnerAutoUpdate;
      if (!row.online || !ctx.machineHub.isConnected(row.id)) {
        entries.push({
          machineId: row.id,
          machineName: row.name,
          fromVersion,
          targetVersion,
          status: 'skipped',
          reason: 'offline',
          finishedAt: now,
        });
        continue;
      }
      if (autoUpdate?.supported !== true || autoUpdate.state === 'unsupported') {
        entries.push({
          machineId: row.id,
          machineName: row.name,
          fromVersion,
          targetVersion,
          status: 'skipped',
          reason: 'unsupported',
          finishedAt: now,
        });
        continue;
      }
      if (autoUpdate.state === 'rolled-back' && autoUpdate.failedVersion === targetVersion) {
        entries.push({
          machineId: row.id,
          machineName: row.name,
          fromVersion,
          targetVersion,
          status: 'rolled-back',
          ...(autoUpdate.reason != null ? { reason: autoUpdate.reason } : {}),
          ...(autoUpdate.failedVersion != null ? { failedVersion: autoUpdate.failedVersion } : {}),
          ...(autoUpdate.restoredVersion != null
            ? { restoredVersion: autoUpdate.restoredVersion }
            : {}),
          finishedAt: now,
        });
        continue;
      }
      if (fromVersion === targetVersion || !runnerNeedsVersionUpdate(caps, targetVersion)) {
        entries.push({
          machineId: row.id,
          machineName: row.name,
          fromVersion,
          targetVersion,
          status: 'skipped',
          reason: 'up-to-date',
          finishedAt: now,
        });
        continue;
      }
      entries.push({
        machineId: row.id,
        machineName: row.name,
        fromVersion,
        targetVersion,
        status: 'queued',
      });
    }

    const batch: RunnerUpdateBatch = {
      batchId: `rup_${randomUUID().slice(0, 12)}`,
      teamId,
      targetVersion,
      updatePolicy,
      maxConcurrency,
      keepTerminals,
      stopOnFailure,
      status: 'running',
      startedAt: now,
      machines: entries,
    };
    batchesByTeam.set(teamId, batch);
    dispatchNextQueued(ctx, batch);
    ctx.hub.publish(teamId, () => ({
      type: SSE_EVENT_TYPES.machinePresence,
      machineId: entries[0]?.machineId ?? teamId,
      online: true,
    }));
    return batch;
  }

  function onMachinePresence(
    ctx: RunnerUpdateContext,
    machineId: string,
    teamId: string,
    reportedCapabilities: unknown,
  ): void {
    const pending = pendingByMachine.get(machineId);
    const batch = batchesByTeam.get(teamId);
    if (pending === undefined && batch === undefined) return;
    const caps = effectiveCapsOf(reportedCapabilities, undefined);
    if (caps === null) return;
    const autoUpdate = caps.runnerAutoUpdate;
    const currentVersion = caps.runnerReleaseVersion ?? null;

    if (pending !== undefined) {
      if (
        currentVersion === pending.targetVersion ||
        autoUpdate?.state === 'rolled-back' ||
        autoUpdate?.state === 'failed'
      ) {
        pendingByMachine.delete(machineId);
      }
    }

    if (batch === undefined || batch.status !== 'running') return;
    const entry = batch.machines.find((m) => m.machineId === machineId);
    if (entry === undefined || isTerminal(entry.status)) return;

    const now = Date.now();
    if (currentVersion === batch.targetVersion) {
      entry.status = 'updated';
      delete entry.activeTaskCount;
      entry.finishedAt = now;
      dispatchNextQueued(ctx, batch);
      return;
    }
    if (autoUpdate === undefined) return;
    if (autoUpdate.state === 'downloading') {
      entry.status = 'downloading';
      delete entry.activeTaskCount;
      return;
    }
    if (autoUpdate.state === 'waiting-idle') {
      entry.status = 'waiting-idle';
      if (autoUpdate.activeTaskCount !== undefined)
        entry.activeTaskCount = autoUpdate.activeTaskCount;
      return;
    }
    if (autoUpdate.state === 'swapping') {
      entry.status = 'swapping';
      delete entry.activeTaskCount;
      return;
    }
    if (autoUpdate.state === 'rolled-back') {
      entry.status = 'rolled-back';
      delete entry.activeTaskCount;
      if (autoUpdate.reason != null) entry.reason = autoUpdate.reason;
      if (autoUpdate.failedVersion != null) entry.failedVersion = autoUpdate.failedVersion;
      if (autoUpdate.restoredVersion != null) entry.restoredVersion = autoUpdate.restoredVersion;
      entry.finishedAt = now;
      dispatchNextQueued(ctx, batch);
      return;
    }
    if (autoUpdate.state === 'failed') {
      entry.status = 'failed';
      delete entry.activeTaskCount;
      if (autoUpdate.reason != null) entry.reason = autoUpdate.reason;
      entry.finishedAt = now;
      dispatchNextQueued(ctx, batch);
    }
  }

  return {
    resolveTargetVersion,
    listOutdatedOnlineRunners,
    getPendingUpdatePolicy: (machineId: string) => pendingByMachine.get(machineId)?.updatePolicy,
    triggerSingleRunnerUpdate,
    startUpdateAll,
    onMachinePresence,
    getTeamStatus(
      ctx: RunnerUpdateContext,
      teamId: string,
      overrideTarget?: string,
    ): RunnerUpdateTeamStatus {
      const targetVersion = overrideTarget ?? resolveTargetVersion(ctx);
      const outdatedMachineIds =
        targetVersion === null ? [] : listOutdatedOnlineRunners(ctx, teamId, targetVersion);
      return {
        targetVersion,
        outdatedMachineIds,
        activeBatch: batchesByTeam.get(teamId) ?? null,
      };
    },
  };
}

export function runnerUpdateOrchestratorOf(ctx: RunnerUpdateContext): RunnerUpdateOrchestrator {
  ctx.runnerUpdateOrchestrator ??= createRunnerUpdateOrchestrator();
  return ctx.runnerUpdateOrchestrator;
}
