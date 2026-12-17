import type { MachineCapabilities, OarSessionStatus } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  chiefMessage as chiefMessageTable,
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import { askQuestionContentOf } from '../src/services/chief-question-store.js';
import { oarApprovalCardId } from '../src/services/oar-control-plane-hooks.js';
import { providerQuotaCooldownUntil } from '../src/services/oar-worker-dispatch.js';
import { bootServer, insertMachine, req } from './helpers.js';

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

describe('PUT /api/oar/sessions/:id/model handoff rules', () => {
  function seedRunner(s: ReturnType<typeof bootServer>) {
    const now = Date.now();
    const machineId = insertMachine(s, { name: 'runner-model-put' });
    const capabilities: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      runtimes: [
        {
          runtime: 'claude',
          installState: 'available',
          installable: true,
          authState: 'logged_in',
          models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
          probedAt: now,
        },
        {
          runtime: 'codebuddy',
          installState: 'available',
          installable: true,
          authState: 'logged_in',
          models: [{ id: 'hy4flash-free', name: 'HY4 Flash Free' }],
          probedAt: now,
        },
      ],
      accounts: {
        claude: {
          activeAccountId: 'acct-claude',
          accounts: [{ id: 'acct-claude', label: 'Claude', state: 'signed-in', paused: false }],
        },
        codebuddy: {
          activeAccountId: 'acct-cb',
          accounts: [{ id: 'acct-cb', label: 'CodeBuddy', state: 'signed-in', paused: false }],
        },
      },
    };
    s.db
      .update(machineTable)
      .set({ online: true, lastSeenAt: now, capabilities })
      .where(eq(machineTable.id, machineId))
      .run();
    return machineId;
  }

  test('hands off immediately when rate_limited session switches to a different model', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunner(s);
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );
    const now = Date.now();
    const sessionId = 'sess-put-handoff';
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        runtimeSessionId: 'native-1',
        machineId,
        status: 'rate_limited',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now - 5_000,
        updatedAt: now - 1_000,
      })
      .run();

    const res = await req(s.app, 'PUT', `/api/oar/sessions/${sessionId}/model`, {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(res.status).toBe(200);
    const updated = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(updated?.status).toBe('opening');
    expect(updated?.runtime).toBe('codebuddy');
    expect(updated?.runEpoch).toBe(2);
    expect(events.some((ev) => ev.type === 'oar.worker' && ev.sessionId === sessionId)).toBe(true);
  });

  test('does not hand off when rate_limited session receives the same unchanged model', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunner(s);
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );
    const now = Date.now();
    const sessionId = 'sess-put-unchanged';
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codebuddy',
        runtimeSessionId: 'native-2',
        machineId,
        status: 'rate_limited',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now - 5_000,
        updatedAt: now - 1_000,
      })
      .run();
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      model: 'hy4flash-free',
      modelChoice: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });

    const res = await req(s.app, 'PUT', `/api/oar/sessions/${sessionId}/model`, {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(res.status).toBe(200);
    const updated = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(updated?.status).toBe('rate_limited');
    expect(updated?.runEpoch).toBe(1);
    expect(events.some((ev) => ev.type === 'oar.worker')).toBe(false);
  });

  test('does not hand off when an active non-rate-limited session switches models', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunner(s);
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );
    const now = Date.now();
    const sessionId = 'sess-put-active';
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        runtimeSessionId: 'native-3',
        machineId,
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now - 5_000,
        updatedAt: now - 1_000,
      })
      .run();

    const res = await req(s.app, 'PUT', `/api/oar/sessions/${sessionId}/model`, {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(res.status).toBe(200);
    const updated = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(updated?.status).toBe('active');
    expect(updated?.runEpoch).toBe(1);
    expect(events.some((ev) => ev.type === 'oar.worker')).toBe(false);
  });
});
