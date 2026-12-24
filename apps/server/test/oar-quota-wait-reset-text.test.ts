import { eq } from 'drizzle-orm';
import { afterEach, expect, test } from 'vitest';
import { machine as machineTable, session as sessionTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { quotaWaitForSession } from '../src/services/providers/quota-wait.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

test('a monthly usage limit that states its reset waits until the reset instead of probing every 30 minutes', async () => {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'monthly-limit-runner' });
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const created = await s.app.request('/api/machine/oar/sessions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      runtimeSessionId: 'pi-monthly',
    }),
  });
  const sessionId = ((await created.json()) as { session: { id: string } }).session.id;

  const before = Date.now();
  const appended = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: before,
          kind: 'error',
          payload: {
            event: 'turn_ended',
            outcome: 'failed',
            failure: 'quota',
            reason:
              '429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly, resets in 10d 2h). To keep going now, an owner or admin can turn on Use balance."}',
          },
        },
      ],
    }),
  });
  expect(appended.status).toBe(200);

  expect(s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status).toBe(
    'rate_limited',
  );
  const wait = quotaWaitForSession({ db: s.db }, sessionId);
  const tenDaysTwoHours = (10 * 24 + 2) * 60 * 60_000;
  expect(wait?.probeAt).toBeGreaterThanOrEqual(before + tenDaysTwoHours);
  expect(wait?.probeAt).toBeLessThan(Date.now() + tenDaysTwoHours + 1_000);
});
