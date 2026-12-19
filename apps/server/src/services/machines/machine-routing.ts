import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { team } from '../../db/schema.js';

export function teamDefaultMachineId(db: Pick<Db, 'select'>, teamId: string): string | null {
  return (
    db.select({ id: team.defaultMachineId }).from(team).where(eq(team.id, teamId)).get()?.id ?? null
  );
}
