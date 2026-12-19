import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { oarSessionFollowup } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  markOarFollowupDeliveredFromRecord,
  noteOarFollowupUserEchoFromRecord,
} from '../src/services/oar/oar-worker-dispatch.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-oar-followup-delivery';

describe('OAR follow-up delivery proof', () => {
  test('a runner user echo alone does not mark a follow-up delivered; input_delivery does', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'runner-delivery-proof' });
    const unsubscribe = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    try {
      const dispatch = await s.app.request('/api/oar/worker-sessions', {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          machineId,
          prompt: 'Inspect the repository',
          cwd: '/tmp/project',
          clientMessageId: 'dispatch-delivery-proof',
        }),
      });
      expect(dispatch.status).toBe(200);
      const body = (await dispatch.json()) as { session: { id: string } };
      const sessionId = body.session.id;
      const at = nowMs();
      s.db
        .insert(oarSessionFollowup)
        .values({
          id: 'followup-delivery-proof',
          sessionId,
          teamId: s.team.id,
          machineId,
          clientMessageId: 'auto-delivery-proof',
          text: 'continue',
          state: 'relayed',
          targetEpoch: 1,
          userRecordEmitted: 0,
          createdAt: at,
          updatedAt: at,
        })
        .run();
      const ledger = () =>
        s.db
          .select({
            state: oarSessionFollowup.state,
            userRecordEmitted: oarSessionFollowup.userRecordEmitted,
          })
          .from(oarSessionFollowup)
          .where(eq(oarSessionFollowup.id, 'followup-delivery-proof'))
          .get();

      noteOarFollowupUserEchoFromRecord(s.db, {
        oarSeq: 1,
        at,
        kind: 'user',
        payload: { text: 'continue', clientMessageId: 'auto-delivery-proof' },
        sessionId,
        runEpoch: 1,
        globalSeq: 1,
      });
      expect(ledger()).toMatchObject({ state: 'relayed', userRecordEmitted: 1 });

      markOarFollowupDeliveredFromRecord(s.db, {
        oarSeq: 2,
        at: at + 1,
        kind: 'lifecycle',
        payload: {
          event: 'input_delivery',
          clientMessageId: 'auto-delivery-proof',
          outcome: 'landed',
        },
        sessionId,
        runEpoch: 1,
        globalSeq: 2,
      });
      expect(ledger()).toMatchObject({ state: 'delivered', userRecordEmitted: 1 });
    } finally {
      unsubscribe();
      s.dispose();
    }
  });
});
