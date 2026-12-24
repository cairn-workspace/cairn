import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';

export function normalizeTeamMachineIds(
  db: Db,
  teamId: string,
  machineIds: readonly string[] | null | undefined,
): string[] | null | undefined {
  if (machineIds === undefined) return undefined;
  if (machineIds === null) return null;
  const unique = [...new Set(machineIds)];
  if (unique.length === 0) return null;
  const rows = db
    .select({ id: machine.id })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), inArray(machine.id, unique), isNull(machine.retiredAt)))
    .all();
  const known = new Set(rows.map((r) => r.id));
  const missing = unique.find((id) => !known.has(id));
  if (missing !== undefined) {
    throw new HttpError(400, `invalid body at machineIds: machine "${missing}" not found`);
  }
  return unique;
}
