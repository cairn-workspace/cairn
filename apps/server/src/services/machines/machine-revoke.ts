import { and, eq, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import {
  machine,
  mcpConnector,
  oarSessionFollowup,
  PENDING_FOLLOWUP_STATES,
  project,
  routingRule,
  session,
  skillState,
  team,
  todo,
} from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { stdioConnectorStatus } from '../integrations/mcp-servers.js';
import { includingArchived } from '../tasks/active-records.js';
import type { MachineDeps } from './machine-deps.js';
import { markOffline } from './machines.js';

export function deleteMachineRecord(
  db: MachineDeps['db'],
  teamId: string,
  machineId: string,
): { isCurrentDefault: boolean; nextDefaultId: string | null } {
  const now = nowMs();
  return db.transaction((tx) => {
    tx.update(session).set({ machineId: null }).where(eq(session.machineId, machineId)).run();
    tx.delete(oarSessionFollowup)
      .where(
        and(
          eq(oarSessionFollowup.machineId, machineId),
          inArray(oarSessionFollowup.state, [...PENDING_FOLLOWUP_STATES]),
        ),
      )
      .run();
    tx.update(routingRule)
      .set({ machineId: null, updatedAt: now })
      .where(eq(routingRule.machineId, machineId))
      .run();
    tx.update(project)
      .set({ localMachineId: null })
      .where(and(eq(project.teamId, teamId), eq(project.localMachineId, machineId)))
      .run();
    tx.update(project)
      .set({ preferredMachineId: null })
      .where(and(eq(project.teamId, teamId), eq(project.preferredMachineId, machineId)))
      .run();

    const overriddenTodos = tx
      .select({ id: todo.id, v: todo.v, routeOverride: todo.routeOverride })
      .from(todo)
      .where(and(eq(todo.teamId, teamId), isNotNull(todo.routeOverride), includingArchived()))
      .all();
    for (const entry of overriddenTodos) {
      if (entry.routeOverride?.machineId !== machineId) continue;
      const { machineId: _removed, ...rest } = entry.routeOverride;
      const nextOverride = Object.keys(rest).length > 0 ? rest : null;
      tx.update(todo)
        .set({ routeOverride: nextOverride, v: entry.v + 1 })
        .where(eq(todo.id, entry.id))
        .run();
    }

    const connectors = tx
      .select({ id: mcpConnector.id, machineAvailability: mcpConnector.machineAvailability })
      .from(mcpConnector)
      .where(
        and(
          eq(mcpConnector.teamId, teamId),
          eq(mcpConnector.transport, 'stdio'),
          isNotNull(mcpConnector.machineAvailability),
        ),
      )
      .all();
    for (const row of connectors) {
      if (row.machineAvailability?.[machineId] === undefined) continue;
      const { [machineId]: _revoked, ...remaining } = row.machineAvailability;
      tx.update(mcpConnector)
        .set({ machineAvailability: remaining, ...stdioConnectorStatus(remaining), updatedAt: now })
        .where(eq(mcpConnector.id, row.id))
        .run();
    }

    const skills = tx
      .select({ skillId: skillState.skillId, machineIds: skillState.machineIds })
      .from(skillState)
      .where(isNotNull(skillState.machineIds))
      .all();
    for (const row of skills) {
      if (!row.machineIds?.includes(machineId)) continue;
      const filtered = row.machineIds.filter((entry) => entry !== machineId);
      tx.update(skillState)
        .set({ machineIds: filtered.length > 0 ? filtered : null })
        .where(eq(skillState.skillId, row.skillId))
        .run();
    }

    const isCurrentDefault =
      tx
        .select({ defaultMachineId: team.defaultMachineId })
        .from(team)
        .where(eq(team.id, teamId))
        .get()?.defaultMachineId === machineId;
    let nextDefaultId: string | null = null;
    if (isCurrentDefault) {
      const remaining = tx
        .select({ id: machine.id, online: machine.online })
        .from(machine)
        .where(
          and(
            eq(machine.teamId, teamId),
            ne(machine.id, machineId),
            isNull(machine.retiredAt),
            isNotNull(machine.tokenHash),
          ),
        )
        .all()
        .sort(
          (a, b) => Number(b.online) - Number(a.online) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
      nextDefaultId = remaining[0]?.id ?? null;
      tx.update(team)
        .set({ defaultMachineId: nextDefaultId })
        .where(and(eq(team.id, teamId), eq(team.defaultMachineId, machineId)))
        .run();
    }

    tx.delete(machine).where(eq(machine.id, machineId)).run();
    return { isCurrentDefault, nextDefaultId };
  });
}

export function revokeMachineToken(
  deps: Pick<MachineDeps, 'db' | 'hub' | 'machineHub'>,
  machineId: string,
): void {
  deps.db
    .update(machine)
    .set({
      tokenHash: null,
      devicePublicKey: null,
      retiredAt: nowMs(),
    })
    .where(eq(machine.id, machineId))
    .run();
  deps.db
    .update(team)
    .set({ defaultMachineId: null })
    .where(eq(team.defaultMachineId, machineId))
    .run();
  markOffline(deps, machineId, 'closed');
  deps.machineHub.revokeMachine(machineId);
}
