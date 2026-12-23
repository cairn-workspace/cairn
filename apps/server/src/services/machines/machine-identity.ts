import { hostname } from 'node:os';
import type { ClaudeCodeReport } from '@cairn/shared';
import {
  HOST_NAME_NEEDS_LOOPBACK_REFUSAL,
  HOST_NAME_TAKEN_REFUSAL,
  LOCAL_HOST_PROOF_REFUSAL,
  LOCAL_MACHINE_NEEDS_OWNER_REFUSAL,
  mergeReportedCapabilities,
  RUNNER_ALREADY_SERVING_CODE,
  RUNNER_ALREADY_SERVING_REFUSAL,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { and, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine, team } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { newMachineToken } from '../../lib/keys.js';
import type { MachinePresenceFacet } from '../system/events.js';
import {
  hostKeyHeldByOther,
  mergeMachineRowInTx,
  notifyRetiredMachines,
  retireHostnameDuplicatesInTx,
  retireVerifiedDuplicatesInTx,
} from './machine-dedup.js';
import type { MachineDeps } from './machine-deps.js';
import { parseCapabilitiesField } from './machine-records.js';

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
    type: SSE_EVENT_TYPES.machinePresence,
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
