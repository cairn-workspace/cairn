import { type DesiredHarnessVersions, desiredHarnessVersionsSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { team } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';

export function getTeamDesiredHarnessVersions(
  db: Pick<Db, 'select'>,
  teamId: string,
): DesiredHarnessVersions {
  const row = db
    .select({ desiredHarnessVersions: team.desiredHarnessVersions })
    .from(team)
    .where(eq(team.id, teamId))
    .get();
  if (!row?.desiredHarnessVersions) return {};
  const parsed = desiredHarnessVersionsSchema.safeParse(row.desiredHarnessVersions);
  return parsed.success ? parsed.data : {};
}

export function setTeamDesiredHarnessVersions(
  db: Pick<Db, 'select' | 'update'>,
  teamId: string,
  next: DesiredHarnessVersions,
): DesiredHarnessVersions {
  const now = nowMs();
  const normalized: DesiredHarnessVersions = {};
  for (const [runtime, pin] of Object.entries(next)) {
    if (pin === undefined) continue;
    (normalized as Record<string, typeof pin>)[runtime] = {
      version: pin.version.trim(),
      ...(pin.checksum !== undefined ? { checksum: pin.checksum.toLowerCase() } : {}),
      updatedAt: pin.updatedAt ?? now,
    };
  }
  const parsed = desiredHarnessVersionsSchema.parse(normalized);
  db.update(team)
    .set({ desiredHarnessVersions: Object.keys(parsed).length > 0 ? parsed : null })
    .where(eq(team.id, teamId))
    .run();
  return parsed;
}
