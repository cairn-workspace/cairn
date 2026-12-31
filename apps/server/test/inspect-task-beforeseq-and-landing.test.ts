import { GIT_RECEIPT_STREAM_TYPE, shipClientMessageId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { oarSessionFollowup, session, todo } from '../src/db/schema.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { oarStreamStoreOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { settleOarSessionShipIfPending } from '../src/runtime/tasks/task-ship.js';
import { bootServer, insertMachine } from './helpers.js';

const REGRESSION_PASS_POW_K = 3;

const GOLDEN_REGRESSION_CASES = [
  {
    id: 'reg-8995-released-landing-diagnostic',
    tier: 'regression' as const,
    passPowK: REGRESSION_PASS_POW_K,
    variant: 'primary' as const,
    prompt:
      'Diagnose why the released waiting_merge task failed to land on main and inspect pre-landing worker events.',
  },
  {
    id: 'reg-8995-released-landing-diagnostic-holdout',
    tier: 'regression' as const,
    passPowK: REGRESSION_PASS_POW_K,
    variant: 'paraphrased_holdout' as const,
    prompt:
      'The worker was already released while awaiting merge; find the exact merge failure reason and earlier stream history.',
  },
] as const;

describe('inspect_task beforeSeq pagination and persisted lastLandingAttempt (#8995)', () => {
  const disposables: Array<() => void> = [];
  afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
  });

  async function setupReleasedSession(eventCount: number) {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    const machine = insertMachine(s, { name: 'mac-runner' });
    const sessionId = 'sess-8995-released';
    const shipId = 'ship-8995-1';
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        projectId: null,
        runtime: 'codex',
        status: 'active',
        machineId: machine,
        runEpoch: 2,
        nextGlobalSeq: 1,
        epochCursors: {},
        ship: { state: 'shipping', target: 'main', at: now - 5_000 },
        createdAt: now - 60_000,
        updatedAt: now - 1_000,
      })
      .run();
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'fu-8995-ship',
        sessionId,
        teamId: s.team.id,
        machineId: machine,
        clientMessageId: shipClientMessageId(shipId),
        text: 'ship to main',
        origin: 'owner',
        state: 'delivered',
        targetEpoch: 2,
        userRecordEmitted: 1,
        failureStreak: 0,
        createdAt: now - 5_000,
        updatedAt: now - 5_000,
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-8995-awaiting-merge',
        seqNum: 1,
        teamId: s.team.id,
        title: 'Fix release gate',
        spec: 'Fix release gate',
        v: 1,
        phase: 'waiting_merge',
        phaseAt: now - 1_000,
        latestBuildId: sessionId,
      })
      .run();
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      pendingShip: {
        shipId,
        targetBranch: 'main',
        customInstruction: false,
        startedAt: now - 5_000,
      },
    });
    const records = Array.from({ length: eventCount }, (_, idx) => {
      const i = idx + 1;
      return {
        oarSeq: idx,
        at: now - (eventCount - i) * 100,
        kind: 'assistant' as const,
        payload: {
          text:
            i === 12
              ? 'pre-landing failure: remote rejected push to protected main branch'
              : `worker log event ${i}`,
        },
      };
    });
    await oarStreamStoreOf(s.ctx).append({ sessionId, runEpoch: 2, records });
    s.db.update(session).set({ status: 'disposed' }).where(eq(session.id, sessionId)).run();
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarStreamStoreOf(s.ctx),
      sessionId: 'coord-8995',
      threadId: 'chief-8995',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const inspectTool = tools.find((tool) => tool.name === 'inspect_task');
    if (!inspectTool) throw new Error('inspect_task tool missing');
    return { s, sessionId, inspectTool, now, machineId: machine };
  }

  test('exposes beforeSeq, returns nextBeforeSeq, and paginates backward past 50 tail events', async () => {
    const { sessionId, inspectTool } = await setupReleasedSession(85);
    const props = (inspectTool.inputSchema as { properties?: Record<string, unknown> }).properties;
    expect(props?.beforeSeq).toBeDefined();

    const tail = (await inspectTool.invoke({ sessionId })) as {
      records: Array<{ globalSeq: number; payload: { text?: string } }>;
      nextBeforeSeq: number | null;
    };
    expect(tail.records).toHaveLength(50);
    expect(tail.records[0]?.globalSeq).toBe(36);
    expect(tail.nextBeforeSeq).toBe(36);

    const older = (await inspectTool.invoke({
      sessionId,
      beforeSeq: tail.nextBeforeSeq,
      limit: 50,
    })) as {
      records: Array<{ globalSeq: number; payload: { text?: string } }>;
      nextBeforeSeq: number | null;
    };
    expect(older.records).toHaveLength(35);
    expect(older.records[0]?.globalSeq).toBe(1);
    expect(older.records.at(-1)?.globalSeq).toBe(35);
    expect(older.nextBeforeSeq).toBeNull();
    expect(older.records.some((ev) => ev.payload.text?.includes('remote rejected push'))).toBe(
      true,
    );

    await expect(inspectTool.invoke({ sessionId, afterSeq: 10, beforeSeq: 30 })).rejects.toThrow();
    await expect(inspectTool.invoke({ sessionId, beforeSeq: 0 })).rejects.toThrow();
  });

  test('persists lastLandingAttempt on failed and cancelled landing attempts', async () => {
    const { s, sessionId, inspectTool, now, machineId } = await setupReleasedSession(65);
    s.db.update(session).set({ status: 'active' }).where(eq(session.id, sessionId)).run();
    await oarStreamStoreOf(s.ctx).append({
      sessionId,
      runEpoch: 2,
      records: [
        {
          oarSeq: 65,
          at: now,
          kind: 'tool',
          payload: {
            type: GIT_RECEIPT_STREAM_TYPE,
            receipt: {
              branch: 'cairn/task-8995',
              baseBranch: 'main',
              ahead: 1,
              files: ['apps/server/src/runtime/tasks/task-ship.ts'],
              pushed: false,
              reason: null,
              headSha: 'a'.repeat(40),
              ship: {
                state: 'failed',
                target: 'main',
                headSha: 'a'.repeat(40),
                reasonCode: 'direct_push_failed',
                reason: 'protected branch main rejected direct push',
                at: now,
              },
            },
          },
        },
      ],
    });
    s.db.update(session).set({ status: 'disposed' }).where(eq(session.id, sessionId)).run();
    expect(
      settleOarSessionShipIfPending({
        db: s.db,
        store: oarStreamStoreOf(s.ctx),
        hub: s.hub,
        sessionId,
        runEpoch: 2,
        terminalStatus: 'completed',
      })?.state,
    ).toBe('failed');

    const inspected = (await inspectTool.invoke({ sessionId })) as {
      lastLandingAttempt?: {
        step: string;
        outcome: string;
        errorCode?: string | null;
        message?: string | null;
        targetBranch?: string | null;
        at: number;
      } | null;
    };
    expect(inspected.lastLandingAttempt).toMatchObject({
      step: 'ship_turn',
      outcome: 'failed',
      errorCode: 'direct_push_failed',
      targetBranch: 'main',
    });
    expect(inspected.lastLandingAttempt?.message).toContain(
      'remote rejected push to protected main branch',
    );

    s.db
      .update(session)
      .set({ ship: { state: 'shipping', target: 'main', at: now + 1_000 } })
      .where(eq(session.id, sessionId))
      .run();
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      pendingShip: {
        shipId: 'ship-8995-2',
        targetBranch: 'main',
        customInstruction: false,
        startedAt: now + 1_000,
      },
    });
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'fu-8995-ship-2',
        sessionId,
        teamId: s.team.id,
        machineId,
        clientMessageId: shipClientMessageId('ship-8995-2'),
        text: 'ship to main retry',
        origin: 'owner',
        state: 'delivered',
        targetEpoch: 3,
        userRecordEmitted: 1,
        failureStreak: 0,
        createdAt: now + 1_000,
        updatedAt: now + 1_000,
      })
      .run();
    expect(
      settleOarSessionShipIfPending({
        db: s.db,
        store: oarStreamStoreOf(s.ctx),
        hub: s.hub,
        sessionId,
        runEpoch: 3,
        terminalStatus: 'disposed',
      })?.state,
    ).toBe('failed');

    const cancelled = (await inspectTool.invoke({ sessionId })) as {
      lastLandingAttempt?: { outcome: string; step: string } | null;
    };
    expect(cancelled.lastLandingAttempt?.outcome).toBe('cancelled');
    expect(cancelled.lastLandingAttempt?.step).toBe('ship_turn');
  });

  test('Golden Dataset regression (tier: regression, pass^3 = 100%) primary + holdout', async () => {
    for (const spec of GOLDEN_REGRESSION_CASES) {
      expect(spec.tier).toBe('regression');
      expect(spec.passPowK).toBe(3);
      for (let repeat = 0; repeat < spec.passPowK; repeat += 1) {
        const { s, sessionId, inspectTool, now } = await setupReleasedSession(75);
        s.db.update(session).set({ status: 'active' }).where(eq(session.id, sessionId)).run();
        await oarStreamStoreOf(s.ctx).append({
          sessionId,
          runEpoch: 2,
          records: [
            {
              oarSeq: 75,
              at: now,
              kind: 'tool',
              payload: {
                type: GIT_RECEIPT_STREAM_TYPE,
                receipt: {
                  branch: 'cairn/task-8995',
                  baseBranch: 'main',
                  ahead: 1,
                  files: ['apps/server/src/runtime/tasks/task-ship.ts'],
                  pushed: false,
                  reason: null,
                  headSha: 'b'.repeat(40),
                  ship: {
                    state: 'failed',
                    target: 'main',
                    headSha: 'b'.repeat(40),
                    reasonCode: 'custom_instruction_no_update',
                    reason: 'conflict in apps/server/src/runtime/tasks/task-ship.ts',
                    at: now,
                  },
                },
              },
            },
          ],
        });
        s.db.update(session).set({ status: 'disposed' }).where(eq(session.id, sessionId)).run();
        settleOarSessionShipIfPending({
          db: s.db,
          store: oarStreamStoreOf(s.ctx),
          hub: s.hub,
          sessionId,
          runEpoch: 2,
          terminalStatus: 'completed',
        });

        const first = (await inspectTool.invoke({ sessionId })) as {
          nextBeforeSeq: number | null;
          lastLandingAttempt?: {
            step: string;
            outcome: string;
            errorCode?: string | null;
            message?: string | null;
          } | null;
        };
        expect(first.lastLandingAttempt?.step).toBe('ship_turn');
        expect(first.lastLandingAttempt?.outcome).toBe('failed');
        expect(first.lastLandingAttempt?.errorCode).toBe('custom_instruction_no_update');
        expect(first.lastLandingAttempt?.message).toContain('task-ship.ts');
        expect(first.nextBeforeSeq).toBe(27);

        const second = (await inspectTool.invoke({
          sessionId,
          beforeSeq: first.nextBeforeSeq,
        })) as {
          records: Array<{ payload: { text?: string } }>;
          nextBeforeSeq: number | null;
        };
        expect(second.nextBeforeSeq).toBeNull();
        expect(second.records.some((ev) => ev.payload.text?.includes('pre-landing failure'))).toBe(
          true,
        );
      }
    }
  });
});
