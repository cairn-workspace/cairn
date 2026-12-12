import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { bootServer } from './helpers.js';
import { seedScrubbedRealShapedWorld } from './scrubbed-real-shaped-fixture.js';

describe('the scrubbed real-shaped server fixture', () => {
  test('carries two active runners, one retired row, and an expired runner account', () => {
    const s = bootServer();
    try {
      const seeded = seedScrubbedRealShapedWorld(s);
      const active = s.db
        .select()
        .from(machineTable)
        .where(and(isNull(machineTable.retiredAt), isNotNull(machineTable.tokenHash)))
        .all();
      const retired = s.db
        .select()
        .from(machineTable)
        .where(eq(machineTable.id, seeded.retiredRunnerId))
        .get();
      const expiredAccount = active[0]?.capabilities?.accounts?.claude?.accounts.find(
        (entry) => entry.id === seeded.expiredSubscriptionId,
      );
      expect(active.map((row) => row.id).sort()).toEqual(seeded.activeRunnerIds.sort());
      expect(retired?.retiredAt).not.toBeNull();
      expect(retired?.tokenHash).toBeNull();
      expect(expiredAccount?.state).toBe('expired');
      expect(s.app).toBeDefined();
    } finally {
      s.dispose();
    }
  });
});
