import type { ClaudeCodeReport, MachineCapabilities, MachinePresenceBody } from '@cairn/shared';
import {
  accountNeedsSignIn,
  isChiefSideThreadId,
  type MachineOfflineReason,
  machineStrain,
  mergeReportedCapabilities,
  parseStoredCapabilities,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { and, desc, eq, isNotNull, isNull, lt, notLike } from 'drizzle-orm';
import { reconcileSharedIdentityCooldownsOnPresence } from '../accounts/providers/shared-identity-cooldown.js';
import { chiefThread, machine } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { KeyedWakeup } from '../lib/wait-signal.js';
import { prewarmCoordinator } from '../runtime/coordinator/coordinator-context.js';
import { NotFoundError } from '../runtime/tasks/builds.js';
import type { MachinePresenceFacet } from '../system/events.js';
import { syncAgentBrowserComputers } from './agent-browser-computer.js';
import { syncDesktopComputer } from './desktop-computer.js';
import {
  hostKeyHeldByOther,
  notifyRetiredMachines,
  retireVerifiedDuplicatesInTx,
} from './machine-dedup.js';
import type { MachineDeps } from './machine-deps.js';
import { normalizeAccountsForDiff, parseCapabilitiesField } from './machine-records.js';
import type { MachineWakeHub } from './machine-wake-hub.js';

function hostReadiness(capabilities: MachineCapabilities | null | undefined): string {
  const accounts = Object.entries(capabilities?.accounts ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([vendor, slot]) => [
      vendor,
      slot?.activeAccountId ?? null,
      (slot?.accounts ?? []).map((account) => [account.id, account.state]),
    ]);
  const runtimes = (capabilities?.runtimes ?? [])
    .map((entry) => [entry.runtime, entry.installState, entry.authState].join(':'))
    .sort();
  return JSON.stringify([accounts, runtimes]);
}

function hasReadyLocalCoordinator(capabilities: MachineCapabilities | null | undefined): boolean {
  if (!capabilities) return false;
  const hasAccount = Object.values(capabilities.accounts ?? {}).some((slot) =>
    (slot?.accounts ?? []).some((account) => !accountNeedsSignIn(account)),
  );
  if (hasAccount) return true;
  return (capabilities.acp?.agents ?? []).some(
    (agent) => agent.status === 'available' && agent.source === 'config',
  );
}

function prewarmTeamMainCoordinator(db: MachineDeps['db'], teamId: string): void {
  const candidates = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.teamId, teamId),
        isNull(chiefThread.archivedAt),
        isNull(chiefThread.projectId),
        notLike(chiefThread.id, 'chief-digest-%'),
        notLike(chiefThread.id, 'chief-memory-%'),
        notLike(chiefThread.id, 'chief-background-%'),
      ),
    )
    .orderBy(desc(chiefThread.updatedAt), desc(chiefThread.createdAt))
    .all();
  const mainThread = candidates.find((candidate) => !isChiefSideThreadId(candidate.id));
  if (mainThread) {
    prewarmCoordinator(mainThread.id);
  }
}

export function markPresence(
  deps: MachineDeps,
  machineId: string,
  body: MachinePresenceBody,
  admitOnline = true,
): void {
  const { db, hub } = deps;
  const row = db.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!row) throw new NotFoundError(`machine ${machineId}`);
  const becameOnline = admitOnline && !row.online;
  const previousLogin = row.claudeCodeReport?.login;
  const reportedLogin = body.claudeCode?.login;
  const loginChanged =
    body.claudeCode !== undefined &&
    (previousLogin?.state !== reportedLogin?.state ||
      previousLogin?.expiresAt !== reportedLogin?.expiresAt);
  const capabilities = parseCapabilitiesField(body.capabilities);
  const previousCapabilities = parseStoredCapabilities(row.capabilities) ?? null;
  const presenceNow = nowMs();
  const baseMerged =
    capabilities !== undefined
      ? mergeReportedCapabilities(previousCapabilities, capabilities, presenceNow)
      : undefined;
  const merged =
    baseMerged !== undefined
      ? reconcileSharedIdentityCooldownsOnPresence(
          { db, hub, machineHub: deps.machineHub },
          { teamId: row.teamId, machineId, merged: baseMerged, now: presenceNow },
        )
      : undefined;
  const reportedHostKey = body.hostKey ?? null;
  const legacyHostKeys = body.legacyHostKeys ?? [];
  const { retiredIds, computerChanged } = db.transaction(() => {
    const canRetireOnPresence =
      row.hostKey !== null &&
      legacyHostKeys.length > 0 &&
      (row.kind === 'local' || row.apiKeyId !== null) &&
      (row.hostKey === reportedHostKey || legacyHostKeys.includes(row.hostKey));
    const retired = canRetireOnPresence
      ? retireVerifiedDuplicatesInTx(deps, row, {
          hostKeys: legacyHostKeys,
          allowCrossApiKey: row.kind === 'local',
        })
      : [];
    const backfilledHostKey =
      reportedHostKey !== null &&
      row.hostKey === null &&
      !hostKeyHeldByOther(db, row.teamId, reportedHostKey, machineId)
        ? reportedHostKey
        : undefined;
    db.update(machine)
      .set({
        ...(admitOnline ? { online: true, offlineReason: null } : {}),
        ...(backfilledHostKey !== undefined ? { hostKey: backfilledHostKey } : {}),
        lastSeenAt: nowMs(),
        ...(body.cliVersion !== undefined ? { latestCliVersion: body.cliVersion } : {}),
        ...(body.claudeCode !== undefined ? { claudeCodeReport: body.claudeCode } : {}),
        ...(merged !== undefined ? { capabilities: merged } : {}),
      })
      .where(eq(machine.id, machineId))
      .run();
    if (merged !== undefined) syncDesktopComputer(db, row.teamId, machineId, merged);
    return {
      retiredIds: retired,
      computerChanged: syncAgentBrowserComputers(
        db,
        row.teamId,
        machineId,
        capabilities?.openBrowsers,
      ),
    };
  });
  notifyRetiredMachines(deps, row.teamId, retiredIds);
  if (admitOnline) machineOnlineWakeups.notify(machineId);
  const runtimeFingerprint = (
    claude: ClaudeCodeReport | null | undefined,
    caps: MachineCapabilities | null | undefined,
  ) =>
    JSON.stringify([
      claude?.bin?.version ?? null,
      claude?.update ?? null,
      caps?.devin?.version ?? null,
      caps?.devin?.update ?? null,
      (caps?.runtimes ?? [])
        .map((r) => [
          r.runtime,
          r.installState,
          r.version ?? null,
          r.verifiedVersion ?? null,
          r.authState,
          r.progress?.phase ?? null,
        ])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ]);
  const runtimeUpdateChanged =
    runtimeFingerprint(row.claudeCodeReport, row.capabilities) !==
    runtimeFingerprint(
      body.claudeCode !== undefined ? body.claudeCode : row.claudeCodeReport,
      merged !== undefined ? merged : row.capabilities,
    );
  const strainChanged =
    merged !== undefined &&
    machineStrain(row.capabilities?.hardware).join() !== machineStrain(merged.hardware).join();
  const antigravityChanged =
    merged !== undefined &&
    JSON.stringify(merged.antigravity) !== JSON.stringify(row.capabilities?.antigravity);
  const githubPushChanged =
    merged !== undefined &&
    JSON.stringify(merged.githubPush) !== JSON.stringify(row.capabilities?.githubPush);
  const desktopChanged =
    merged !== undefined &&
    JSON.stringify(merged.desktop) !== JSON.stringify(row.capabilities?.desktop);
  const machineToolsChanged =
    merged !== undefined &&
    JSON.stringify(merged.machineTools) !== JSON.stringify(row.capabilities?.machineTools);
  const ownBrowserChanged =
    merged !== undefined &&
    (merged.ownBrowser !== row.capabilities?.ownBrowser ||
      JSON.stringify(merged.ownBrowserStatus) !==
        JSON.stringify(row.capabilities?.ownBrowserStatus));
  const speechChanged =
    merged !== undefined &&
    JSON.stringify(merged.transcribe) !== JSON.stringify(row.capabilities?.transcribe);
  const accountsChanged =
    merged !== undefined &&
    JSON.stringify(normalizeAccountsForDiff(merged.accounts)) !==
      JSON.stringify(
        normalizeAccountsForDiff(previousCapabilities?.accounts ?? row.capabilities?.accounts),
      );
  const facets: MachinePresenceFacet[] = [];
  if (becameOnline) facets.push('online');
  if (loginChanged || accountsChanged) facets.push('accounts');
  if (desktopChanged || computerChanged) facets.push('desktop');
  if (runtimeUpdateChanged || antigravityChanged) facets.push('runtimes');
  if (machineToolsChanged || githubPushChanged || ownBrowserChanged) facets.push('tools');
  if (speechChanged) facets.push('speech');
  if (strainChanged) facets.push('strain');
  if (facets.length > 0) {
    const online = admitOnline || row.online;
    hub.publish(row.teamId, () => ({
      type: SSE_EVENT_TYPES.machinePresence,
      machineId,
      online,
      facets,
    }));
  }
  if (
    row.kind === 'local' &&
    merged !== undefined &&
    hostReadiness(merged) !== hostReadiness(previousCapabilities)
  ) {
    hub.publish(row.teamId, () => ({ type: 'chief.updated' }));
  }
  if (
    row.kind === 'local' &&
    merged !== undefined &&
    hasReadyLocalCoordinator(merged) &&
    (becameOnline || !hasReadyLocalCoordinator(previousCapabilities))
  ) {
    prewarmTeamMainCoordinator(db, row.teamId);
  }
  if (computerChanged) hub.publish(row.teamId, () => ({ type: 'computer.state' }));
  if (githubPushChanged) {
    deps.machineHub.wake(row.teamId);
  }
}

export const machineOnlineWakeups = new KeyedWakeup();

export function markConnected(deps: Pick<MachineDeps, 'db' | 'hub'>, machineId: string): void {
  const { db, hub } = deps;
  const row = db.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!row) return;
  db.update(machine)
    .set({ online: true, offlineReason: null, lastSeenAt: nowMs() })
    .where(eq(machine.id, machineId))
    .run();
  machineOnlineWakeups.notify(machineId);
  if (!row.online) {
    hub.publish(row.teamId, () => ({
      type: SSE_EVENT_TYPES.machinePresence,
      machineId,
      online: true,
      offlineReason: null,
      facets: ['online'] satisfies MachinePresenceFacet[],
    }));
  }
}

export function markOffline(
  deps: Pick<MachineDeps, 'db' | 'hub'>,
  machineId: string,
  reason: MachineOfflineReason = 'connection_lost',
): void {
  const { db, hub } = deps;
  const row = db.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!row?.online) return;
  db.update(machine)
    .set({ online: false, offlineReason: reason })
    .where(eq(machine.id, machineId))
    .run();
  hub.publish(row.teamId, () => ({
    type: SSE_EVENT_TYPES.machinePresence,
    machineId,
    online: false,
    offlineReason: reason,
    facets: ['online'] satisfies MachinePresenceFacet[],
  }));
}

export const MACHINE_STALE_OFFLINE_MS = 150_000;

export function sweepStaleMachines(
  deps: Pick<MachineDeps, 'db' | 'hub'> & { machineHub?: MachineWakeHub | undefined },
  now: number = nowMs(),
): void {
  const { db } = deps;
  for (const machineId of deps.machineHub?.expireStarting(now) ?? []) {
    if (deps.machineHub?.isConnected(machineId)) continue;
    const row = db
      .select({ teamId: machine.teamId, online: machine.online })
      .from(machine)
      .where(eq(machine.id, machineId))
      .get();
    if (row === undefined) continue;
    if (row.online) {
      markOffline(deps, machineId, 'connection_lost');
      continue;
    }
    deps.hub.publish(row.teamId, () => ({
      type: SSE_EVENT_TYPES.machinePresence,
      machineId,
      online: false,
      facets: ['online'] satisfies MachinePresenceFacet[],
    }));
  }
  const stale = db
    .select({ id: machine.id })
    .from(machine)
    .where(
      and(
        eq(machine.online, true),
        isNotNull(machine.lastSeenAt),
        lt(machine.lastSeenAt, now - MACHINE_STALE_OFFLINE_MS),
      ),
    )
    .all();
  for (const row of stale) {
    deps.machineHub?.cancelGrace(row.id);
    markOffline(deps, row.id, 'connection_lost');
  }
}
