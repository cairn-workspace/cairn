import { claudeRateBlock, isRegisteredMachine } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { type machine, team } from '../db/schema.js';
import { getTeamDesiredHarnessVersions } from './desired-harness-versions.js';
import {
  antigravityUsesHostLogin,
  githubPushCapable,
  hasDevinStaticProvider,
  type MachineIneligibility,
  machineEligibility,
  runnerVendorSignedIn,
  stepRuntimeFor,
} from './dispatch-eligibility.js';
import type { RouteProfile } from './routing-types.js';

type MachineRow = typeof machine.$inferSelect;

export interface WorkerStepFacts {
  agentRow: Pick<RouteProfile, 'machineId' | 'requiredCapabilities'>;
  model: Pick<RouteProfile, 'provider' | 'modelId'>;
  localProject: boolean;
  localMerge: boolean;
  githubPushRepo: string | null;
}

export function workerIneligibility(
  db: Db,
  machineRow: MachineRow,
  facts: WorkerStepFacts,
  catalog: ReadonlyArray<{ id: string; liveness?: 'alive' | 'dead' | 'unknown' }>,
  now: number,
): MachineIneligibility | null {
  const runtime = stepRuntimeFor(facts.model.provider);
  const harness = runtime === 'claude-code' ? 'claude' : runtime === 'pi' ? null : runtime;
  const devinStaticKeyed =
    harness === 'devin' ? hasDevinStaticProvider(db, machineRow.teamId) : false;
  const harnessSignedIn =
    harness === null ? true : runnerVendorSignedIn(machineRow, harness, { devinStaticKeyed });
  const ineligible = machineEligibility({
    machine: machineRow,
    agent: facts.agentRow,
    model: facts.model,
    catalog,
    localProject: facts.localProject,
    claudeRateBlocked: claudeRateBlock(machineRow.claudeRateLimits ?? [], now) !== null,
    claudeSubscriptionMissing: runtime === 'claude-code' && !harnessSignedIn,
    devinSubscriptionMissing: runtime === 'devin' && !harnessSignedIn,
    antigravitySubscriptionMissing: runtime === 'antigravity' && !harnessSignedIn,
    antigravityHostLogin:
      runtime === 'antigravity' && antigravityUsesHostLogin(db, machineRow.teamId),
    githubPushMissing:
      facts.githubPushRepo != null &&
      !githubPushCapable(machineRow.capabilities, facts.githubPushRepo, now),
    desiredHarnessVersions: getTeamDesiredHarnessVersions(db, machineRow.teamId),
  });
  return ineligible;
}

export function targetUnavailable(
  db: Db,
  target: MachineRow | undefined,
  teamId: string,
  facts: WorkerStepFacts,
  catalog: ReadonlyArray<{ id: string; liveness?: 'alive' | 'dead' | 'unknown' }>,
  now: number,
): boolean {
  return (
    target === undefined ||
    target.teamId !== teamId ||
    !target.online ||
    workerIneligibility(db, target, facts, catalog, now) !== null
  );
}

function soleOnlineMachineId(onlineIds: readonly string[]): string | null {
  return onlineIds.length === 1 ? (onlineIds[0] ?? null) : null;
}

export function teamDefaultMachineId(db: Pick<Db, 'select'>, teamId: string): string | null {
  return (
    db.select({ id: team.defaultMachineId }).from(team).where(eq(team.id, teamId)).get()?.id ?? null
  );
}

export function fallbackMachineId(
  teamMachines: readonly (Pick<MachineRow, 'id' | 'online' | 'kind' | 'lastSeenAt'> & {
    retiredAt?: number | null | undefined;
  })[],
  defaultMachineId: string | null,
): string | null {
  const machines = teamMachines.filter((row) => row.retiredAt == null && isRegisteredMachine(row));
  if (defaultMachineId !== null && machines.some((row) => row.id === defaultMachineId)) {
    return defaultMachineId;
  }
  const online = soleOnlineMachineId(machines.filter((row) => row.online).map((row) => row.id));
  if (online !== null) return online;
  return machines.length === 1 ? (machines[0]?.id ?? null) : null;
}
