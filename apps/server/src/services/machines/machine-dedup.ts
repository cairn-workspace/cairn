import { SSE_EVENT_TYPES } from '@cairn/shared';
import { and, eq, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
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
import { stdioConnectorStatus } from '../../integrations/mcp-servers.js';
import { hashCredential } from '../../lib/hash.js';
import { nowMs } from '../../lib/ids.js';
import type { MachinePresenceFacet } from '../../system/events.js';
import { includingArchived } from '../tasks/active-records.js';
import type { MachineDeps } from './machine-deps.js';

export function hostKeyHeldByOther(
  db: Db,
  teamId: string,
  hostKey: string,
  machineId: string,
): boolean {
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

export function notifyRetiredMachines(
  deps: Pick<MachineDeps, 'hub' | 'machineHub'>,
  teamId: string,
  retiredIds: readonly string[],
): void {
  for (const id of retiredIds) {
    deps.machineHub.revokeMachine(id);
    deps.hub.publish(teamId, () => ({
      type: SSE_EVENT_TYPES.machinePresence,
      machineId: id,
      online: false,
      facets: ['online'] satisfies MachinePresenceFacet[],
    }));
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
  db.update(project)
    .set({ preferredMachineId: target.id })
    .where(and(eq(project.teamId, dup.teamId), eq(project.preferredMachineId, dup.id)))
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

export function mergeMachineRowInTx(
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

export function retireHostnameDuplicatesInTx(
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

export function retireVerifiedDuplicatesInTx(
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
