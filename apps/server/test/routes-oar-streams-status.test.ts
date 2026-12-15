import type { OarSessionStatus } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  chiefMessage as chiefMessageTable,
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { askQuestionContentOf } from '../src/services/chief-question-store.js';
import { oarApprovalCardId } from '../src/services/oar-control-plane-hooks.js';
import { providerQuotaCooldownUntil } from '../src/services/oar-worker-dispatch.js';
import { bootServer, insertMachine } from './helpers.js';

describe('routes-oar-streams worker status sync and quota exit', () => {
  test.each([
    { reported: 'rate_limited', expectedPhase: 'failed', expectsCooldown: true, closesCard: true },
    { reported: 'interrupted', expectedPhase: 'stopped', expectsCooldown: false, closesCard: true },
    { reported: 'disposed', expectedPhase: 'stopped', expectsCooldown: false, closesCard: true },
    { reported: 'failed', expectedPhase: 'failed', expectsCooldown: false, closesCard: true },
    { reported: 'completed', expectedPhase: 'done', expectsCooldown: false, closesCard: true },
    {
      reported: 'waiting_question',
      expectedPhase: 'building',
      expectsCooldown: false,
      closesCard: false,
    },
  ] as ReadonlyArray<{
    reported: OarSessionStatus;
    expectedPhase: string;
    expectsCooldown: boolean;
    closesCard: boolean;
  }>)(
    'POST /api/machine/oar/sessions/:id/status ($reported) syncs todo phase ($expectedPhase) and card lifecycle',
    async ({ reported, expectedPhase, expectsCooldown, closesCard }) => {
      const s = await bootServer();
      try {
        const now = Date.now();
        const mId = insertMachine(s, { name: `runner-${reported}` });
        const mToken = `token-${reported}`;
        s.db
          .update(machineTable)
          .set({ tokenHash: sha256Hex(mToken) })
          .where(eq(machineTable.id, mId))
          .run();
        const projectId = `proj-${reported}`;
        const sessionId = `sess-${reported}`;
        const todoId = `todo-${reported}`;
        s.db
          .insert(projectTable)
          .values({ id: projectId, teamId: s.team.id, name: projectId })
          .run();
        s.db
          .insert(sessionTable)
          .values({
            id: sessionId,
            teamId: s.team.id,
            projectId,
            kind: 'worker',
            runtime: 'devin',
            machineId: mId,
            status: 'active',
            runEpoch: 1,
            epochCursors: {},
            createdAt: now,
            updatedAt: now,
          })
          .run();
        s.db
          .insert(todoTable)
          .values({
            id: todoId,
            teamId: s.team.id,
            projectId,
            seqNum: 1,
            title: `worker task ${reported}`,
            spec: 'test',
            phase: 'building',
            phaseAt: now,
            latestBuildId: sessionId,
            createdBy: s.user.id,
            v: 1,
          })
          .run();

        const pendingApproval = s.app.request('/api/machine/oar/approvals', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${mToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            sessionId,
            runEpoch: 1,
            requestId: `req-${reported}`,
            type: 'exec_command',
            text: `Approve ${reported}?`,
          }),
        });
        const cardId = oarApprovalCardId(sessionId, `req-${reported}`);
        let cardRow: typeof chiefMessageTable.$inferSelect | undefined;
        for (let i = 0; i < 40; i += 1) {
          cardRow = s.db
            .select()
            .from(chiefMessageTable)
            .where(eq(chiefMessageTable.id, cardId))
            .get();
          if (cardRow !== undefined) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(askQuestionContentOf(cardRow?.content)?.status).toBe('pending');

        const res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${mToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            sessionId,
            status: reported,
            runEpoch: 1,
          }),
        });
        expect(res.status).toBe(200);

        const row = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
        expect(row?.phase).toBe(expectedPhase);

        const updatedCard = s.db
          .select()
          .from(chiefMessageTable)
          .where(eq(chiefMessageTable.id, cardId))
          .get();
        if (closesCard) {
          expect(askQuestionContentOf(updatedCard?.content)?.status).not.toBe('pending');
          await pendingApproval;
        } else {
          expect(askQuestionContentOf(updatedCard?.content)?.status).toBe('pending');
        }

        if (expectsCooldown) {
          expect(providerQuotaCooldownUntil(s.db, s.team.id, 'devin')).not.toBeNull();
        }
      } finally {
        s.dispose();
      }
    },
  );
});
