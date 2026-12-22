import { hostname } from 'node:os';
import type {
  ClaudeCodeReport,
  DesiredHarnessVersions,
  MachineAccountsCapabilities,
  MachineCapabilities,
  MachinePresenceBody,
  TranscriptRow,
} from '@cairn/shared';
import {
  claudeLoginSchema,
  computeMachineHarnessDrift,
  HOST_NAME_NEEDS_LOOPBACK_REFUSAL,
  HOST_NAME_TAKEN_REFUSAL,
  LOCAL_HOST_PROOF_REFUSAL,
  LOCAL_MACHINE_NEEDS_OWNER_REFUSAL,
  machineRecordSchema,
  machineStrain,
  mergeReportedCapabilities,
  parseReportedCapabilities,
  parseStoredCapabilities,
  RUNNER_ALREADY_SERVING_CODE,
  RUNNER_ALREADY_SERVING_REFUSAL,
  transcriptPromptRowId,
} from '@cairn/shared';
import { and, eq, inArray, isNotNull, isNull, lt, ne, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  apiKey,
  chiefMessage,
  computer,
  computerCall,
  machine,
  mcpConnector,
  oarSessionFollowup,
  project,
  routingRule,
  session,
  skillState,
  team,
  todo,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { hashCredential } from '../../lib/hash.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { newMachineToken } from '../../lib/keys.js';
import { KeyedWakeup } from '../../lib/wait-signal.js';
import { noteRelayVisibleSpeech } from '../coordinator/coordinator-relay-responsiveness.js';
import { stdioConnectorStatus } from '../integrations/mcp-servers.js';
import { emitTurnRow, emitTurnTextDelta } from '../oar/agent-turn-kernel.js';
import { turnFileSource } from '../projects/file-source.js';
import type { MachinePresenceFacet } from '../system/events.js';
import { includingArchived } from '../tasks/active-records.js';
import { NotFoundError } from '../tasks/builds.js';
import { availableRuntimes } from '../tasks/dispatch-eligibility.js';
import { syncAgentBrowserComputers } from './agent-browser-computer.js';
import { syncDesktopComputer } from './desktop-computer.js';
import {
  type MachineDeps,
  ownedStep,
  type ownedStepRow,
  stepMessageCreatedAt,
} from './machine-deps.js';
import type { MachineWakeHub } from './machine-wake-hub.js';

export type { MachinePresenceFacet } from '../system/events.js';
export {
  isChiefConversation,
  type MachineDeps,
  ownedStep,
  ownedStepRow,
  publishStepStatus,
  type StepRow,
  upsertChiefRow,
  upsertMessage,
} from './machine-deps.js';

export function normalizeAccountsForDiff(
  accounts: MachineAccountsCapabilities | null | undefined,
): Record<string, unknown> | null {
  if (accounts == null || typeof accounts !== 'object') return null;
  const entries = Object.entries(accounts).sort(([a], [b]) => a.localeCompare(b));
  const out: Record<string, unknown> = Object.create(null);
  for (const [vendor, slot] of entries) {
    if (slot == null || typeof slot !== 'object' || !Array.isArray(slot.accounts)) continue;
    out[vendor] = {
      ...slot,
      accounts: slot.accounts.map((entry) => {
        if (
          entry == null ||
          typeof entry !== 'object' ||
          entry.usage == null ||
          typeof entry.usage !== 'object'
        ) {
          return entry;
        }
        const normalizedUsage = Object.fromEntries(
          Object.entries(entry.usage).filter(([key]) => key !== 'updatedAt'),
        );
        return { ...entry, usage: normalizedUsage };
      }),
    };
  }
  return out;
}

export function fetchStop(
  deps: { db: Db },
  machine: { id: string | null },
  stepId: string,
): { discard: boolean | null } {
  void machine;
  // A stop request lands as the turn's `chief-stop-<stepId>` system row; the
  // in-server run reads it here instead of the retired stop-pending table.
  const stopped = deps.db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, `chief-stop-${stepId}`))
    .get();
  return { discard: stopped === undefined ? null : true };
}

export function findApiKeyByPlain(db: Db, plain: string) {
  return db
    .select()
    .from(apiKey)
    .where(eq(apiKey.keyHash, hashCredential(plain)))
    .get();
}

export { machineRunningCount, machineRunningCounts } from '../tasks/dispatch-eligibility.js';

function synthesizeInstalledAccountSlots(
  row: typeof machine.$inferSelect,
  parsedCapabilities: MachineCapabilities | null | undefined,
): MachineCapabilities | null | undefined {
  const devinInstalled = parsedCapabilities?.devin?.installed === true;
  const antigravityInstalled = parsedCapabilities?.antigravity?.installed === true;
  const claudeInstalled = row.claudeCodeReport?.installed === true;
  if (!devinInstalled && !antigravityInstalled && !claudeInstalled) return parsedCapabilities;
  const existing = parsedCapabilities?.accounts ?? {};
  let changed = false;
  const nextAccounts: NonNullable<MachineCapabilities['accounts']> = { ...existing };
  if (devinInstalled && nextAccounts.devin === undefined) {
    nextAccounts.devin = { activeAccountId: null, accounts: [] };
    changed = true;
  }
  if (antigravityInstalled && nextAccounts.antigravity === undefined) {
    nextAccounts.antigravity = { activeAccountId: null, accounts: [] };
    changed = true;
  }
  if (claudeInstalled && nextAccounts.claude === undefined) {
    nextAccounts.claude = { activeAccountId: null, accounts: [] };
    changed = true;
  }
  if (!changed) return parsedCapabilities;
  return {
    mcpServers: [],
    skills: [],
    ...(parsedCapabilities ?? {}),
    accounts: nextAccounts,
  };
}

export function toMachineRecord(
  row: typeof machine.$inferSelect,
  runningSteps?: number,
  desiredHarnessVersions?: DesiredHarnessVersions | null,
) {
  const login = claudeLoginSchema.safeParse(row.claudeCodeReport?.login);
  const parsedCapabilities = synthesizeInstalledAccountSlots(
    row,
    parseStoredCapabilities(row.capabilities),
  );
  const reportedHostname =
    row.claudeCodeReport?.hostname ??
    parsedCapabilities?.hostname ??
    (row.kind === 'local' ? hostname() : undefined);
  const harnessDrift =
    desiredHarnessVersions != null && Object.keys(desiredHarnessVersions).length > 0
      ? computeMachineHarnessDrift(
          { capabilities: parsedCapabilities, claudeCodeReport: row.claudeCodeReport },
          desiredHarnessVersions,
        )
      : undefined;
  return machineRecordSchema.parse({
    id: row.id,
    name: row.name,
    ...(reportedHostname !== undefined ? { hostname: reportedHostname } : {}),
    teamId: row.teamId,
    online: row.online,
    lastSeenAt: row.lastSeenAt,
    latestCliVersion: row.latestCliVersion,
    kind: row.kind,
    enabledRuntimes: availableRuntimes(row),
    acceptsAutoDispatch: row.acceptsAutoDispatch,
    ...(runningSteps !== undefined ? { runningSteps } : {}),
    capabilities: parsedCapabilities,
    ...(harnessDrift !== undefined ? { harnessDrift } : {}),
    ...(login.success ? { claudeLogin: login.data } : {}),
    syncHealth: row.syncHealth ?? null,
    ...(row.roleNote != null && row.roleNote !== '' ? { roleNote: row.roleNote } : {}),
    ...(Array.isArray(row.tags) && row.tags.length > 0 ? { tags: row.tags } : {}),
  });
}

function parseCapabilitiesField(raw: unknown): MachineCapabilities | undefined {
  if (raw === undefined) return undefined;
  return parseReportedCapabilities(raw);
}

function localMachineRow(db: Db, teamId: string, name: string) {
  if (name !== hostname()) return undefined;
  const byKind = db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.kind, 'local')))
    .get();
  if (byKind !== undefined) return byKind;
  return db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.name, name)))
    .get();
}

function presentedHostKeys(
  hostKey: string | null | undefined,
  legacyHostKeys: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of [hostKey, ...(legacyHostKeys ?? [])]) {
    if (key == null || key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function machinesByHostKeys(db: Db, teamId: string, keys: readonly string[]) {
  if (keys.length === 0) return [];
  return db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), inArray(machine.hostKey, [...keys])))
    .all();
}

function pickPrimaryHostMatch(
  matches: readonly (typeof machine.$inferSelect)[],
  hostKey: string | null,
  legacyHostKeys: readonly string[],
): typeof machine.$inferSelect | undefined {
  if (matches.length === 0) return undefined;
  const local = matches.find((row) => row.kind === 'local');
  if (local !== undefined) return local;
  if (hostKey !== null) {
    const exact = matches.find((row) => row.hostKey === hostKey);
    if (exact !== undefined) return exact;
  }
  for (const key of legacyHostKeys) {
    const legacy = matches.find((row) => row.hostKey === key);
    if (legacy !== undefined) return legacy;
  }
  return matches[0];
}

function hostKeyHeldByOther(db: Db, teamId: string, hostKey: string, machineId: string): boolean {
  return (
    db
      .select({ id: machine.id })
      .from(machine)
      .where(
        and(eq(machine.teamId, teamId), eq(machine.hostKey, hostKey), ne(machine.id, machineId)),
      )
      .get() !== undefined
  );
}

export function demoteMigratedLocalMachines(
  db: Db,
  host: { name: string; hostKey: string | null },
): number {
  const rows = db
    .select({
      id: machine.id,
      name: machine.name,
      hostKey: machine.hostKey,
      tokenHash: machine.tokenHash,
    })
    .from(machine)
    .where(and(eq(machine.kind, 'local'), isNull(machine.retiredAt)))
    .all();
  const demoteIds = rows
    .filter((row) => {
      if (row.name === host.name) return false;
      if (host.hostKey !== null && row.hostKey !== null) return row.hostKey !== host.hostKey;
      return row.hostKey === null && row.tokenHash !== null;
    })
    .map((row) => row.id);
  if (demoteIds.length === 0) return 0;
  return db
    .update(machine)
    .set({ kind: 'remote' })
    .where(and(inArray(machine.id, demoteIds), eq(machine.kind, 'local')))
    .run().changes;
}

export function seedLocalMachine(
  db: Db,
  teamId: string,
): 'existing' | 'adopted' | 'created' | 'blocked' {
  const local = db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.kind, 'local')))
    .get();
  if (local) return 'existing';
  const byName = localMachineRow(db, teamId, hostname());
  if (byName !== undefined) {
    if (byName.tokenHash !== null || byName.apiKeyId !== null) return 'blocked';
    db.update(machine).set({ kind: 'local' }).where(eq(machine.id, byName.id)).run();
    return 'adopted';
  }
  db.insert(machine)
    .values({
      id: newRecordId(),
      teamId,
      name: hostname(),
      online: false,
      tokenHash: null,
      apiKeyId: null,
      latestCliVersion: null,
      kind: 'local',
    })
    .run();
  return 'created';
}

function adoptAsDefaultIfUnset(db: Db, teamId: string, machineId: string): void {
  const otherEnrolled = db
    .select({ id: machine.id })
    .from(machine)
    .where(
      and(
        eq(machine.teamId, teamId),
        ne(machine.id, machineId),
        isNotNull(machine.tokenHash),
        isNull(machine.retiredAt),
      ),
    )
    .get();
  if (otherEnrolled !== undefined) return;
  db.update(team)
    .set({ defaultMachineId: machineId })
    .where(and(eq(team.id, teamId), isNull(team.defaultMachineId)))
    .run();
}

export function beginMachineStarting(
  deps: Pick<MachineDeps, 'hub' | 'machineHub'>,
  machine: { id: string; teamId: string; online: boolean },
): void {
  deps.machineHub.beginStarting(machine.id, nowMs());
  if (machine.online) return;
  deps.hub.publish(machine.teamId, () => ({
    type: 'machine_presence',
    machineId: machine.id,
    online: false,
    facets: ['online'] satisfies MachinePresenceFacet[],
  }));
}

function upgradedHostKeyOf(
  db: Db,
  teamId: string,
  machineId: string,
  currentHostKey: string | null,
  nextHostKey: string | null,
  legacyHostKeys: readonly string[],
): string | undefined {
  if (
    nextHostKey !== null &&
    currentHostKey !== nextHostKey &&
    (currentHostKey === null || legacyHostKeys.includes(currentHostKey)) &&
    !hostKeyHeldByOther(db, teamId, nextHostKey, machineId)
  ) {
    return nextHostKey;
  }
  return undefined;
}

function notifyRetiredMachines(
  deps: Pick<MachineDeps, 'hub' | 'machineHub'>,
  teamId: string,
  retiredIds: readonly string[],
): void {
  for (const id of retiredIds) {
    deps.machineHub.revokeMachine(id);
    deps.hub.publish(teamId, () => ({
      type: 'machine_presence',
      machineId: id,
      online: false,
      facets: ['online'] satisfies MachinePresenceFacet[],
    }));
  }
}

export function enrollMachine(
  deps: MachineDeps,
  input: {
    keyId: string;
    teamId: string;
    name: string;
    cliVersion?: string;
    serverUrl: string;
    claudeCode?: ClaudeCodeReport;
    capabilities?: unknown;
    hostKey?: string;
    legacyHostKeys?: readonly string[];
    devicePublicKey?: string;
  },
): { machineId: string; token: string; teamId: string; serverUrl: string } {
  const { db } = deps;
  const name = input.name === hostname() ? `${input.name} runner` : input.name;
  const token = newMachineToken();
  const capabilities = parseCapabilitiesField(input.capabilities);
  const hostKey = input.hostKey ?? null;
  const legacyHostKeys = input.legacyHostKeys ?? [];
  const keys = presentedHostKeys(hostKey, legacyHostKeys);
  const byHost =
    machineByDeviceKey(db, input.teamId, input.devicePublicKey) ??
    pickPrimaryHostMatch(machinesByHostKeys(db, input.teamId, keys), hostKey, legacyHostKeys);
  const byKey =
    byHost === undefined
      ? db
          .select()
          .from(machine)
          .where(and(eq(machine.apiKeyId, input.keyId), eq(machine.teamId, input.teamId)))
          .get()
      : undefined;
  const existing = byHost ?? byKey;
  if (existing !== undefined && existing.kind === 'local') {
    throw new HttpError(403, LOCAL_MACHINE_NEEDS_OWNER_REFUSAL);
  }
  if (byHost !== undefined && byHost.apiKeyId !== input.keyId) {
    throw new HttpError(403, 'another enrollment owns this host key');
  }
  if (existing !== undefined && existing.retiredAt !== null) {
    throw new HttpError(403, 'a revoked machine re-registers through the authorize page');
  }
  refuseWhileRunnerServing(deps, existing);
  if (existing !== undefined) {
    const retiredIds = db.transaction(() => {
      const upgradedHostKey = upgradedHostKeyOf(
        db,
        input.teamId,
        existing.id,
        existing.hostKey,
        hostKey,
        legacyHostKeys,
      );
      db.update(machine)
        .set({
          tokenHash: token.hash,
          devicePublicKey: null,
          name,
          apiKeyId: input.keyId,
          retiredAt: null,
          ...(upgradedHostKey !== undefined ? { hostKey: upgradedHostKey } : {}),
          ...(input.cliVersion !== undefined ? { latestCliVersion: input.cliVersion } : {}),
          ...(input.claudeCode !== undefined ? { claudeCodeReport: input.claudeCode } : {}),
          ...(capabilities !== undefined
            ? {
                capabilities: mergeReportedCapabilities(
                  existing.capabilities,
                  capabilities,
                  nowMs(),
                ),
              }
            : {}),
        })
        .where(eq(machine.id, existing.id))
        .run();
      const updated = db.select().from(machine).where(eq(machine.id, existing.id)).get();
      if (updated === undefined) return [];
      const retired = [
        ...retireVerifiedDuplicatesInTx(deps, updated, { hostKeys: keys }),
        ...retireHostnameDuplicatesInTx(deps, updated, {
          hostKeys: keys,
          ownerApproved: false,
        }),
      ];
      const postRetireHostKey = upgradedHostKeyOf(
        db,
        input.teamId,
        existing.id,
        updated.hostKey,
        hostKey,
        legacyHostKeys,
      );
      if (postRetireHostKey !== undefined) {
        db.update(machine)
          .set({ hostKey: postRetireHostKey })
          .where(eq(machine.id, existing.id))
          .run();
      }
      return retired;
    });
    notifyRetiredMachines(deps, input.teamId, retiredIds);
    if (deps.machineHub.isConnected(existing.id)) deps.machineHub.revokeMachine(existing.id);
    beginMachineStarting(deps, existing);
    adoptAsDefaultIfUnset(db, input.teamId, existing.id);
    return {
      machineId: existing.id,
      token: token.plain,
      teamId: input.teamId,
      serverUrl: input.serverUrl,
    };
  }
  const machineId = newRecordId();
  const retiredIds = db.transaction(() => {
    db.insert(machine)
      .values({
        id: machineId,
        teamId: input.teamId,
        name,
        online: false,
        tokenHash: token.hash,
        apiKeyId: input.keyId,
        latestCliVersion: input.cliVersion ?? null,
        kind: 'remote',
        ...(hostKey !== null ? { hostKey } : {}),
        ...(input.claudeCode !== undefined ? { claudeCodeReport: input.claudeCode } : {}),
        ...(capabilities !== undefined
          ? { capabilities: mergeReportedCapabilities(null, capabilities, nowMs()) }
          : {}),
      })
      .run();
    const inserted = db.select().from(machine).where(eq(machine.id, machineId)).get();
    if (inserted === undefined) return [];
    const retired =
      keys.length > 0 ? retireVerifiedDuplicatesInTx(deps, inserted, { hostKeys: keys }) : [];
    return [
      ...retired,
      ...retireHostnameDuplicatesInTx(deps, inserted, {
        hostKeys: keys,
        ownerApproved: false,
      }),
    ];
  });
  notifyRetiredMachines(deps, input.teamId, retiredIds);
  beginMachineStarting(deps, { id: machineId, teamId: input.teamId, online: false });
  adoptAsDefaultIfUnset(db, input.teamId, machineId);
  return { machineId, token: token.plain, teamId: input.teamId, serverUrl: input.serverUrl };
}

function refuseWhileRunnerServing(
  deps: Pick<MachineDeps, 'machineHub'>,
  existing: { id: string } | undefined,
): void {
  if (existing === undefined || !deps.machineHub.isConnected(existing.id)) return;
  throw new HttpError(409, RUNNER_ALREADY_SERVING_REFUSAL, undefined, {
    code: RUNNER_ALREADY_SERVING_CODE,
  });
}

function machineByDeviceKey(db: Db, teamId: string, devicePublicKey: string | undefined) {
  if (devicePublicKey === undefined) return undefined;
  return db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.devicePublicKey, devicePublicKey)))
    .get();
}

function enrollmentExistingRow(
  db: Db,
  teamId: string,
  name: string | undefined,
  hostKey: string | null,
  legacyHostKeys: readonly string[] = [],
  devicePublicKey?: string,
) {
  const keys = presentedHostKeys(hostKey, legacyHostKeys);
  const byHost =
    machineByDeviceKey(db, teamId, devicePublicKey) ??
    pickPrimaryHostMatch(machinesByHostKeys(db, teamId, keys), hostKey, legacyHostKeys);
  if (byHost !== undefined) return byHost;
  return name === undefined ? undefined : localMachineRow(db, teamId, name);
}

/** Whether an enrollment may claim the server host's own runner identity. A
 * machine name is self-reported and is not a credential: claiming the local
 * runner (by name or by hostKey) needs proof that the enrollment was started on
 * the host itself, and once the row knows a hostKey the enrollment must present
 * that same one. */
export function localEnrollmentRefusal(
  db: Db,
  input: {
    teamId: string;
    name?: string;
    hostKey?: string;
    legacyHostKeys?: readonly string[];
    fromLocalHost: boolean;
  },
): string | null {
  const namesThisHost = input.name === hostname();
  const hostKey = input.hostKey ?? null;
  const legacyHostKeys = input.legacyHostKeys ?? [];
  const keys = presentedHostKeys(hostKey, legacyHostKeys);
  const keySet = new Set(keys);
  const byHost = pickPrimaryHostMatch(
    machinesByHostKeys(db, input.teamId, keys),
    hostKey,
    legacyHostKeys,
  );
  const row =
    byHost ??
    (input.name === undefined ? undefined : localMachineRow(db, input.teamId, input.name));
  if (row?.kind !== 'local' && !namesThisHost) return null;
  if (row !== undefined && row.kind !== 'local') {
    if (byHost === undefined) {
      return HOST_NAME_TAKEN_REFUSAL;
    }
    if (!input.fromLocalHost) {
      return HOST_NAME_NEEDS_LOOPBACK_REFUSAL;
    }
    const localRow = db
      .select()
      .from(machine)
      .where(and(eq(machine.teamId, input.teamId), eq(machine.kind, 'local')))
      .get();
    if (
      localRow !== undefined &&
      (localRow.tokenHash !== null ||
        localRow.retiredAt !== null ||
        (localRow.hostKey !== null && !keySet.has(localRow.hostKey)))
    ) {
      return LOCAL_HOST_PROOF_REFUSAL;
    }
    return null;
  }
  if (!input.fromLocalHost) return HOST_NAME_NEEDS_LOOPBACK_REFUSAL;
  if (row !== undefined && row.hostKey !== null && !keySet.has(row.hostKey)) {
    return LOCAL_HOST_PROOF_REFUSAL;
  }
  return null;
}

export function authorizeEnrollmentMachine(
  deps: MachineDeps,
  input: {
    teamId: string;
    name: string;
    serverUrl: string;
    ownerApproved: boolean;
    fromLocalHost: boolean;
    hostKey?: string;
    legacyHostKeys?: readonly string[];
    devicePublicKey?: string;
    retireToken?: string;
  },
): { machineId: string; token: string; teamId: string; serverUrl: string } {
  const { db } = deps;
  const token = newMachineToken();
  const isLocal = input.name === hostname();
  const hostKey = input.hostKey ?? null;
  const legacyHostKeys = input.legacyHostKeys ?? [];
  const keys = presentedHostKeys(hostKey, legacyHostKeys);
  const existing = enrollmentExistingRow(
    db,
    input.teamId,
    input.name,
    hostKey,
    legacyHostKeys,
    input.devicePublicKey,
  );
  const claimsLocal = existing?.kind === 'local' || isLocal;
  if (claimsLocal && !input.ownerApproved) {
    throw new HttpError(403, LOCAL_MACHINE_NEEDS_OWNER_REFUSAL);
  }
  if (existing !== undefined && existing.retiredAt !== null && !input.ownerApproved) {
    throw new HttpError(403, 'a revoked machine requires owner approval to re-register');
  }
  if (existing !== undefined && existing.apiKeyId !== null && !input.ownerApproved) {
    throw new HttpError(403, 'only the owner can adopt an api-key machine');
  }
  const refusal = localEnrollmentRefusal(db, {
    teamId: input.teamId,
    name: input.name,
    hostKey: input.hostKey,
    legacyHostKeys,
    fromLocalHost: input.fromLocalHost,
  });
  if (refusal !== null) {
    throw new HttpError(403, refusal);
  }
  refuseWhileRunnerServing(deps, existing);
  const retireToken = input.ownerApproved ? input.retireToken : undefined;
  if (existing) {
    const promotesToLocal = existing.kind !== 'local' && isLocal;
    const retiredIds = db.transaction(() => {
      const upgradedHostKey = upgradedHostKeyOf(
        db,
        input.teamId,
        existing.id,
        existing.hostKey,
        hostKey,
        legacyHostKeys,
      );
      db.update(machine)
        .set({
          tokenHash: token.hash,
          devicePublicKey: null,
          name: existing.kind === 'local' || isLocal ? hostname() : input.name,
          apiKeyId: null,
          retiredAt: null,
          ...(existing.kind === 'local' || isLocal ? { kind: 'local' as const } : {}),
          ...(upgradedHostKey !== undefined ? { hostKey: upgradedHostKey } : {}),
        })
        .where(eq(machine.id, existing.id))
        .run();
      const retired: string[] = [];
      if (promotesToLocal) {
        const unclaimedLocal = db
          .select()
          .from(machine)
          .where(
            and(
              eq(machine.teamId, input.teamId),
              eq(machine.kind, 'local'),
              ne(machine.id, existing.id),
              isNull(machine.tokenHash),
              isNull(machine.hostKey),
              isNull(machine.retiredAt),
            ),
          )
          .get();
        if (unclaimedLocal !== undefined) {
          mergeMachineRowInTx(db, existing, unclaimedLocal);
          retired.push(unclaimedLocal.id);
        }
      }
      const updated = db.select().from(machine).where(eq(machine.id, existing.id)).get();
      if (updated !== undefined && input.ownerApproved) {
        retired.push(
          ...retireVerifiedDuplicatesInTx(deps, updated, {
            hostKeys: keys,
            allowCrossApiKey: true,
            ...(retireToken !== undefined ? { retireToken } : {}),
          }),
          ...retireHostnameDuplicatesInTx(deps, updated, {
            hostKeys: keys,
            ownerApproved: true,
          }),
        );
        const postRetireHostKey = upgradedHostKeyOf(
          db,
          input.teamId,
          existing.id,
          updated.hostKey,
          hostKey,
          legacyHostKeys,
        );
        if (postRetireHostKey !== undefined) {
          db.update(machine)
            .set({ hostKey: postRetireHostKey })
            .where(eq(machine.id, existing.id))
            .run();
        }
      }
      return retired;
    });
    notifyRetiredMachines(deps, input.teamId, retiredIds);
    if (deps.machineHub.isConnected(existing.id)) deps.machineHub.revokeMachine(existing.id);
    beginMachineStarting(deps, existing);
    adoptAsDefaultIfUnset(db, input.teamId, existing.id);
    return {
      machineId: existing.id,
      token: token.plain,
      teamId: input.teamId,
      serverUrl: input.serverUrl,
    };
  }
  const machineId = newRecordId();
  const retiredIds = db.transaction(() => {
    db.insert(machine)
      .values({
        id: machineId,
        teamId: input.teamId,
        name: input.name,
        online: false,
        tokenHash: token.hash,
        apiKeyId: null,
        latestCliVersion: null,
        kind: isLocal ? 'local' : 'remote',
        ...(hostKey !== null ? { hostKey } : {}),
      })
      .run();
    const inserted = db.select().from(machine).where(eq(machine.id, machineId)).get();
    if (inserted === undefined || !input.ownerApproved) return [];
    if (keys.length === 0 && retireToken === undefined) {
      return retireHostnameDuplicatesInTx(deps, inserted, {
        hostKeys: keys,
        ownerApproved: true,
      });
    }
    return retireVerifiedDuplicatesInTx(deps, inserted, {
      hostKeys: keys,
      allowCrossApiKey: true,
      ...(retireToken !== undefined ? { retireToken } : {}),
    });
  });
  notifyRetiredMachines(deps, input.teamId, retiredIds);
  beginMachineStarting(deps, { id: machineId, teamId: input.teamId, online: false });
  adoptAsDefaultIfUnset(db, input.teamId, machineId);
  return { machineId, token: token.plain, teamId: input.teamId, serverUrl: input.serverUrl };
}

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
  const merged =
    capabilities !== undefined
      ? mergeReportedCapabilities(previousCapabilities, capabilities, nowMs())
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
        ...(admitOnline ? { online: true } : {}),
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
      computerChanged: syncAgentBrowserComputers(db, machineId, capabilities?.openBrowsers),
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
  if (machineToolsChanged || githubPushChanged) facets.push('tools');
  if (strainChanged) facets.push('strain');
  if (facets.length > 0) {
    const online = admitOnline || row.online;
    hub.publish(row.teamId, () => ({ type: 'machine_presence', machineId, online, facets }));
  }
  if (
    row.kind === 'local' &&
    merged !== undefined &&
    hostReadiness(merged) !== hostReadiness(previousCapabilities)
  ) {
    hub.publish(row.teamId, () => ({ type: 'chief.updated' }));
  }
  if (computerChanged) hub.publish(row.teamId, () => ({ type: 'computer.state' }));
  if (githubPushChanged) {
    deps.machineHub.wake(row.teamId);
  }
}

function reassignMachineReferencesInTx(
  db: Db,
  target: Pick<typeof machine.$inferSelect, 'id' | 'teamId'>,
  dup: Pick<typeof machine.$inferSelect, 'id' | 'teamId'>,
): void {
  if (target.teamId !== dup.teamId) {
    throw new Error('cannot merge machines across teams');
  }
  db.update(routingRule)
    .set({ machineId: target.id, updatedAt: nowMs() })
    .where(eq(routingRule.machineId, dup.id))
    .run();
  db.update(project)
    .set({ localMachineId: target.id })
    .where(and(eq(project.teamId, dup.teamId), eq(project.localMachineId, dup.id)))
    .run();
  db.update(team)
    .set({ defaultMachineId: target.id })
    .where(eq(team.defaultMachineId, dup.id))
    .run();
  for (const entry of db
    .select({ id: todo.id, v: todo.v, routeOverride: todo.routeOverride })
    .from(todo)
    .where(and(eq(todo.teamId, dup.teamId), isNotNull(todo.routeOverride), includingArchived()))
    .all()) {
    if (entry.routeOverride?.machineId !== dup.id) continue;
    db.update(todo)
      .set({ routeOverride: { ...entry.routeOverride, machineId: target.id }, v: entry.v + 1 })
      .where(eq(todo.id, entry.id))
      .run();
  }
  db.update(computer).set({ machineId: target.id }).where(eq(computer.machineId, dup.id)).run();
  db.update(computerCall)
    .set({ machineId: target.id })
    .where(eq(computerCall.machineId, dup.id))
    .run();
  db.update(session).set({ machineId: target.id }).where(eq(session.machineId, dup.id)).run();
  db.update(oarSessionFollowup)
    .set({ machineId: target.id })
    .where(eq(oarSessionFollowup.machineId, dup.id))
    .run();
  const updatedAt = nowMs();
  for (const row of db
    .select({ id: mcpConnector.id, machineAvailability: mcpConnector.machineAvailability })
    .from(mcpConnector)
    .where(
      and(
        eq(mcpConnector.teamId, dup.teamId),
        eq(mcpConnector.transport, 'stdio'),
        isNotNull(mcpConnector.machineAvailability),
      ),
    )
    .all()) {
    const dupStatus = row.machineAvailability?.[dup.id];
    if (dupStatus === undefined || row.machineAvailability === null) continue;
    const { [dup.id]: _removed, ...rest } = row.machineAvailability;
    const next = rest[target.id] === undefined ? { ...rest, [target.id]: dupStatus } : rest;
    db.update(mcpConnector)
      .set({ machineAvailability: next, ...stdioConnectorStatus(next), updatedAt })
      .where(eq(mcpConnector.id, row.id))
      .run();
  }
  for (const state of db
    .select({ skillId: skillState.skillId, machineIds: skillState.machineIds })
    .from(skillState)
    .where(isNotNull(skillState.machineIds))
    .all()) {
    if (!state.machineIds?.includes(dup.id)) continue;
    const nextIds = Array.from(
      new Set(state.machineIds.map((id) => (id === dup.id ? target.id : id))),
    );
    db.update(skillState)
      .set({ machineIds: nextIds })
      .where(eq(skillState.skillId, state.skillId))
      .run();
  }
}

function mergeMachineRowInTx(
  db: Db,
  target: Pick<typeof machine.$inferSelect, 'id' | 'teamId'>,
  dup: Pick<typeof machine.$inferSelect, 'id' | 'teamId'>,
): void {
  reassignMachineReferencesInTx(db, target, dup);
  db.delete(machine).where(eq(machine.id, dup.id)).run();
}

function normalizeHostname(name: string | null | undefined): string | null {
  if (name == null) return null;
  const normalized = name
    .trim()
    .replace(/\.local$/i, '')
    .toLowerCase();
  return normalized === '' ? null : normalized;
}

function retireHostnameDuplicatesInTx(
  deps: Pick<MachineDeps, 'db' | 'machineHub'>,
  target: typeof machine.$inferSelect,
  opts: { hostKeys: readonly string[]; ownerApproved: boolean },
): string[] {
  if (opts.hostKeys.length > 0) return [];
  const targetHost = normalizeHostname(target.name);
  if (targetHost === null) return [];
  const candidates = deps.db
    .select()
    .from(machine)
    .where(
      and(
        eq(machine.teamId, target.teamId),
        eq(machine.online, false),
        isNull(machine.retiredAt),
        ne(machine.id, target.id),
        ne(machine.kind, 'local'),
      ),
    )
    .all();
  const retiredIds: string[] = [];
  const retiredAt = nowMs();
  for (const dup of candidates) {
    if (deps.machineHub.isConnected(dup.id) || hasActiveMachineWork(deps.db, dup.id)) continue;
    if (!opts.ownerApproved && dup.hostKey !== null) continue;
    const matchesName = normalizeHostname(dup.name) === targetHost;
    const matchesReported = normalizeHostname(dup.capabilities?.hostname) === targetHost;
    if (!matchesName && !matchesReported) continue;
    reassignMachineReferencesInTx(deps.db, target, dup);
    deps.db
      .update(machine)
      .set({ online: false, tokenHash: null, retiredAt })
      .where(eq(machine.id, dup.id))
      .run();
    retiredIds.push(dup.id);
  }
  return retiredIds;
}

function hasActiveMachineWork(db: Db, machineId: string): boolean {
  const activeCall = db
    .select({ id: computerCall.id })
    .from(computerCall)
    .where(
      and(
        eq(computerCall.machineId, machineId),
        inArray(computerCall.state, ['dispatched', 'running']),
      ),
    )
    .get();
  return activeCall !== undefined;
}

function retireVerifiedDuplicatesInTx(
  deps: Pick<MachineDeps, 'db' | 'machineHub'>,
  target: typeof machine.$inferSelect,
  proof: {
    hostKeys?: readonly string[];
    retireToken?: string;
    allowCrossApiKey?: boolean;
  },
): string[] {
  const keys = (proof.hostKeys ?? []).filter((key) => key !== '');
  const tokenHash = proof.retireToken !== undefined ? hashCredential(proof.retireToken) : null;
  if (keys.length === 0 && tokenHash === null) return [];
  const credentialMatch =
    keys.length > 0 && tokenHash !== null
      ? or(inArray(machine.hostKey, keys), eq(machine.tokenHash, tokenHash))
      : keys.length > 0
        ? inArray(machine.hostKey, keys)
        : eq(machine.tokenHash, tokenHash as string);
  const candidates = deps.db
    .select()
    .from(machine)
    .where(
      and(
        eq(machine.teamId, target.teamId),
        eq(machine.online, false),
        isNull(machine.retiredAt),
        ne(machine.id, target.id),
        ne(machine.kind, 'local'),
        credentialMatch,
      ),
    )
    .all();
  const keySet = new Set(keys);
  const retiredIds: string[] = [];
  for (const dup of candidates) {
    if (deps.machineHub.isConnected(dup.id) || hasActiveMachineWork(deps.db, dup.id)) continue;
    const provedByHostKey = dup.hostKey !== null && keySet.has(dup.hostKey);
    const provedByToken = tokenHash !== null && dup.tokenHash === tokenHash;
    if (!provedByHostKey && !provedByToken) continue;
    if (proof.allowCrossApiKey !== true && dup.apiKeyId !== target.apiKeyId) continue;
    mergeMachineRowInTx(deps.db, target, dup);
    retiredIds.push(dup.id);
  }
  return retiredIds;
}

export const machineOnlineWakeups = new KeyedWakeup();

export function markConnected(deps: Pick<MachineDeps, 'db' | 'hub'>, machineId: string): void {
  const { db, hub } = deps;
  const row = db.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!row) return;
  db.update(machine)
    .set({ online: true, lastSeenAt: nowMs() })
    .where(eq(machine.id, machineId))
    .run();
  machineOnlineWakeups.notify(machineId);
  if (!row.online) {
    hub.publish(row.teamId, () => ({
      type: 'machine_presence',
      machineId,
      online: true,
      facets: ['online'] satisfies MachinePresenceFacet[],
    }));
  }
}

export function markOffline(deps: Pick<MachineDeps, 'db' | 'hub'>, machineId: string): void {
  const { db, hub } = deps;
  const row = db.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!row?.online) return;
  db.update(machine).set({ online: false }).where(eq(machine.id, machineId)).run();
  hub.publish(row.teamId, () => ({
    type: 'machine_presence',
    machineId,
    online: false,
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
      markOffline(deps, machineId);
      continue;
    }
    deps.hub.publish(row.teamId, () => ({
      type: 'machine_presence',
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
    markOffline(deps, row.id);
  }
}

function hasVisibleAssistantTranscriptContent(content: unknown): boolean {
  if (typeof content === 'string') return content.trim() !== '';
  if (Array.isArray(content)) return content.some(hasVisibleAssistantTranscriptContent);
  if (content === null || typeof content !== 'object') return false;
  const record = content as { kind?: unknown; type?: unknown; text?: unknown; content?: unknown };
  if (
    record.type === 'thinking' ||
    record.kind === 'toolcall' ||
    record.kind === 'thinking' ||
    record.kind === 'bg_task' ||
    record.kind === 'agent_todo'
  ) {
    return false;
  }
  if (typeof record.text === 'string') return record.text.trim() !== '';
  if (typeof record.content === 'string') return record.content.trim() !== '';
  return false;
}

export function reportTranscriptDelta(
  deps: MachineDeps,
  machineId: string | null,
  stepId: string,
  text: string,
): void {
  const row = ownedStep(deps, machineId, stepId);
  if (text === '') return;
  if (text.trim() !== '') noteRelayVisibleSpeech(deps.db, row, machineId);
  emitTurnTextDelta(deps, row, text);
}

export function storeTranscriptRow(
  deps: MachineDeps,
  owned: ReturnType<typeof ownedStepRow>,
  stepId: string,
  row: TranscriptRow,
  proof?: { workspace?: string | undefined; generation?: number | undefined },
): void {
  if (row.role === 'assistant' && hasVisibleAssistantTranscriptContent(row.content)) {
    noteRelayVisibleSpeech(deps.db, owned, owned.machineId);
  }
  const origin =
    row.role === 'user' && row.id === transcriptPromptRowId(stepId) ? 'task-prompt' : null;
  emitTurnRow(
    deps,
    owned,
    {
      id: row.id,
      role: row.role,
      content: row.content,
      createdAt: stepMessageCreatedAt(owned, row.createdAt),
    },
    {
      origin,
      fileSource: turnFileSource(deps.db, owned, row.role, proof),
    },
  );
}
