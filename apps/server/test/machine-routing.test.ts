import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { team } from '../src/db/schema.js';
import { teamDefaultMachineId } from '../src/services/machines/machine-routing.js';
import { bootServer } from './helpers.js';

test('teamDefaultMachineId reads the configured default machine from the team row', async () => {
  const s = await bootServer();
  try {
    expect(teamDefaultMachineId(s.db, s.team.id)).toBe(null);
    s.db
      .update(team)
      .set({ defaultMachineId: 'mach-preferred' })
      .where(eq(team.id, s.team.id))
      .run();
    expect(teamDefaultMachineId(s.db, s.team.id)).toBe('mach-preferred');
  } finally {
    s.dispose();
  }
});
