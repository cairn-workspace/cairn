import type { MachineCapabilities } from '@cairn/shared';
import {
  cleanMachineDisplayName,
  isInternalRunner,
  machineDisplayName,
} from '@cairn/shared/machine-display-name';
import { and, asc, eq, isNotNull, isNull, notExists, or } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { machine, runnerBootstrapJob } from '../db/schema.js';

export function machineRowDisplayName(row: {
  name: string;
  capabilities?: MachineCapabilities | null;
}): string {
  return machineDisplayName({ name: row.name, capabilities: row.capabilities });
}

function machineRowCleanDisplayName(row: {
  name: string;
  capabilities?: MachineCapabilities | null;
  claudeCodeReport?: { hostname?: string | undefined } | null;
}): string {
  const reportedHostname = row.claudeCodeReport?.hostname;
  const capabilities =
    row.capabilities?.hostname === undefined && reportedHostname !== undefined
      ? { ...(row.capabilities ?? {}), hostname: reportedHostname }
      : row.capabilities;
  return cleanMachineDisplayName({ name: row.name, capabilities });
}

export function coordinatorMachineNames(db: Db, teamId: string): Map<string, string> {
  const rows = db
    .select({
      id: machine.id,
      name: machine.name,
      tags: machine.tags,
      capabilities: machine.capabilities,
      claudeCodeReport: machine.claudeCodeReport,
      retiredAt: machine.retiredAt,
    })
    .from(machine)
    .where(eq(machine.teamId, teamId))
    .orderBy(asc(machine.id))
    .all()
    .filter((row) => !isInternalRunner({ name: row.name, tags: row.tags }));
  const names = new Map<string, string>();
  const seen = new Map<string, number>();
  for (const row of rows.filter((entry) => entry.retiredAt === null)) {
    const base = machineRowCleanDisplayName(row);
    const key = base.toLowerCase();
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    names.set(row.id, count === 1 ? base : `${base} (${count})`);
  }
  for (const row of rows.filter((entry) => entry.retiredAt !== null)) {
    names.set(row.id, machineRowCleanDisplayName(row));
  }
  return names;
}

/** One-click connect stores the row first; the computer counts once its runner has reported. */
export function activeMachineOf(db: Db, teamId: string) {
  return and(
    eq(machine.teamId, teamId),
    isNull(machine.retiredAt),
    or(
      eq(machine.online, true),
      isNotNull(machine.lastSeenAt),
      notExists(
        db
          .select({ id: runnerBootstrapJob.id })
          .from(runnerBootstrapJob)
          .where(eq(runnerBootstrapJob.machineId, machine.id)),
      ),
    ),
  );
}

export function selectActiveTeamMachines(db: Db, teamId: string) {
  return db.select().from(machine).where(activeMachineOf(db, teamId)).all();
}
