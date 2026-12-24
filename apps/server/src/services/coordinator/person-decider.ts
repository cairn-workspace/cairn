import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { pairedDevice, user } from '../../db/schema.js';

export function isPersonDecider(db: Pick<Db, 'select'>, decider: string, teamId: string): boolean {
  if (decider === '' || decider === 'local-api' || decider.startsWith('im:')) return false;
  if (decider.startsWith('device:')) {
    const deviceId = decider.slice('device:'.length);
    if (deviceId === '') return false;
    return (
      db
        .select({ id: pairedDevice.id })
        .from(pairedDevice)
        .where(and(eq(pairedDevice.id, deviceId), eq(pairedDevice.teamId, teamId)))
        .get() !== undefined
    );
  }
  return db.select({ id: user.id }).from(user).where(eq(user.id, decider)).get() !== undefined;
}
