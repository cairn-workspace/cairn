import {
  ACCOUNT_SWITCH_EVENT,
  GIT_RECEIPT_STREAM_TYPE,
  RUNNER_PROTOCOL_VERSION,
  shipClientMessageId,
  WORKER_COMPACTION_EVENT,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { settleAutomaticAccountSwitchOnTurnEnd } from '../src/accounts/providers/automatic-account-switch.js';
import { oarSessionFollowup, project, session, team, todo } from '../src/db/schema.js';
import { oarControlPlaneDepsOf } from '../src/routes/oar-streams/shared.js';
import { applyWorkerShadowHandoff } from '../src/runtime/oar/oar-session-handoff.js';
import {
  oarHandoffDepsOf,
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../src/runtime/oar/oar-worker-dispatch-context.js';
import {
  bootServer,
  insertMachine,
  machineHeaders,
  machineToken,
  runnerConfirmingAccountChanges,
} from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('ship quota completion guard and worker switch/compaction stream records', () => {
  test('settles already-landed ship as shipped/done on quota failure without auto-switching or resending ship, while leaving sibling task intact', async () => {
    const s = bootServer({ authToken: 'owner-ship-quota' });
    disposables.push(() => s.dispose());
    const now = Date.now();
    const teamId = s.team.id;
    s.db.update(team).set({ automaticAccountSwitching: true }).where(eq(team.id, teamId)).run();
    s.db
      .insert(project)
      .values({
        id: 'p-ship-quota',
        teamId,
        name: 'cairn',
        repoKind: 'github',
        githubRepo: 'cairn-workspace/cairn',
        baseBranch: 'main',
      })
      .run();

    const mId = insertMachine(s, {
      name: 'Mac',
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        accounts: {
          antigravity: {
            activeAccountId: 'acct-a',
            accounts: [
              { id: 'acct-a', label: 'a@cairn.test', state: 'signed-in', paused: false },
              { id: 'acct-b', label: 'b@cairn.test', state: 'signed-in', paused: false },
            ],
          },
        },
      },
    });
    const token = machineToken(s, mId);
    const runner = runnerConfirmingAccountChanges(s, mId);
    disposables.push(runner.release);

    const shipId = 'ship_landed_1';
    s.db
      .insert(session)
      .values([
        {
          id: 'sess-ship',
          teamId,
          kind: 'worker',
          runtime: 'antigravity',
          machineId: mId,
          projectId: 'p-ship-quota',
          status: 'active',
          runEpoch: 3,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          createdAt: now,
          updatedAt: now,
          ship: { state: 'shipping', target: 'main', at: now },
        },
        {
          id: 'sess-sibling',
          teamId,
          kind: 'worker',
          runtime: 'antigravity',
          machineId: mId,
          projectId: 'p-ship-quota',
          status: 'active',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    s.db
      .insert(todo)
      .values([
        {
          id: 'todo-ship',
          teamId,
          projectId: 'p-ship-quota',
          title: 'Ship task',
          spec: 'Land fix',
          phase: 'waiting_merge',
          phaseAt: now,
          latestBuildId: 'sess-ship',
          lastRunAt: now,
          seqNum: 1,
          orderIndex: 0,
          v: 1,
          createdBy: s.user.id,
          ownerId: s.user.id,
        },
        {
          id: 'todo-sibling',
          teamId,
          projectId: 'p-ship-quota',
          title: 'Sibling task',
          spec: 'Keep running',
          phase: 'building',
          phaseAt: now,
          latestBuildId: 'sess-sibling',
          lastRunAt: now,
          seqNum: 2,
          orderIndex: 1,
          v: 1,
          createdBy: s.user.id,
          ownerId: s.user.id,
        },
      ])
      .run();

    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'ofu-ship-1',
        sessionId: 'sess-ship',
        teamId,
        machineId: mId,
        clientMessageId: shipClientMessageId(shipId),
        text: 'Land approved changes',
        state: 'delivered',
        targetEpoch: 3,
        userRecordEmitted: 1,
        createdAt: now,
        updatedAt: now,
        origin: 'coordinator',
      })
      .run();

    const store = oarStreamStoreOf(s.ctx);
    store.writeSessionMetadata('sess-ship', {
      prompt: 'Land fix',
      model: 'gemini-pro-orchestrator-neon',
      accountId: 'acct-a',
      projectId: 'p-ship-quota',
      workspace: {
        repoKind: 'github',
        projectId: 'p-ship-quota',
        cloneUrl: 'https://github.com/cairn-workspace/cairn.git',
        baseBranch: 'main',
        branch: 'cairn/task-sess-ship',
      },
      pendingShip: { shipId, targetBranch: 'main', customInstruction: false, startedAt: now },
    });
    store.writeSessionMetadata('sess-sibling', {
      prompt: 'Keep running',
      model: 'gemini-pro-orchestrator-neon',
      accountId: 'acct-a',
      projectId: 'p-ship-quota',
    });

    await store.appendServerOwned({
      sessionId: 'sess-ship',
      runEpoch: 3,
      records: [
        {
          oarSeq: 0,
          at: now,
          kind: 'error',
          payload: {
            event: 'turn_ended',
            outcome: 'failed',
            failure: 'quota',
            reason:
              '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h48m19s.',
          },
        },
        {
          oarSeq: 1,
          at: now + 1000,
          kind: 'tool',
          payload: {
            type: GIT_RECEIPT_STREAM_TYPE,
            name: GIT_RECEIPT_STREAM_TYPE,
            title: 'Git receipt',
            stage: 'ended',
            result: 'ok',
            output: {
              branch: 'main',
              headSha: '195b5da50a276ebff06ae78ddaa6ae0a0967cd16',
              ahead: 0,
              files: [],
              pushed: true,
              reason: null,
              ship: {
                state: 'shipped',
                target: 'main',
                headSha: '195b5da50a276ebff06ae78ddaa6ae0a0967cd16',
                at: now + 900,
              },
            },
          },
        },
      ],
    });

    const res = await s.app.request('/api/machine/oar/sessions/sess-ship/status', {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({
        sessionId: 'sess-ship',
        status: 'failed',
        runEpoch: 3,
      }),
    });
    expect(res.status).toBe(200);

    const updatedShipSession = s.db.select().from(session).where(eq(session.id, 'sess-ship')).get();
    expect(updatedShipSession?.runEpoch).toBe(3);
    expect(updatedShipSession?.ship?.state).toBe('shipped');
    const updatedTodo = s.db.select().from(todo).where(eq(todo.id, 'todo-ship')).get();
    expect(updatedTodo?.phase).toBe('done');

    const workerResends = runner.frames.filter((ev) => ev.type === 'oar.worker');
    expect(workerResends).toHaveLength(0);

    const siblingSession = s.db.select().from(session).where(eq(session.id, 'sess-sibling')).get();
    expect(siblingSession?.status).toBe('active');
    expect(siblingSession?.runEpoch).toBe(1);

    const patchForQuota = runner.frames.filter((ev) => ev.type.startsWith('machine.account.'));
    expect(patchForQuota.length).toBeGreaterThanOrEqual(1);
  });

  test('appends enriched account_switch and worker compaction lifecycle records into worker stream', async () => {
    const s = bootServer({ authToken: 'owner-switch-compact' });
    disposables.push(() => s.dispose());
    const now = Date.now();
    const teamId = s.team.id;
    s.db.update(team).set({ automaticAccountSwitching: true }).where(eq(team.id, teamId)).run();
    s.db
      .insert(project)
      .values({
        id: 'p-sw-cp',
        teamId,
        name: 'cairn',
        repoKind: 'github',
        githubRepo: 'cairn-workspace/cairn',
        baseBranch: 'main',
      })
      .run();

    const mId = insertMachine(s, {
      name: 'Mac',
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        accounts: {
          antigravity: {
            activeAccountId: 'acct-a',
            accounts: [
              { id: 'acct-a', label: 'a@cairn.test', state: 'signed-in', paused: false },
              { id: 'acct-b', label: 'b@cairn.test', state: 'signed-in', paused: false },
            ],
          },
        },
      },
    });
    const runner = runnerConfirmingAccountChanges(s, mId);
    disposables.push(runner.release);

    s.db
      .insert(session)
      .values([
        {
          id: 'sess-switch',
          teamId,
          kind: 'worker',
          runtime: 'antigravity',
          machineId: mId,
          projectId: 'p-sw-cp',
          status: 'failed',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'sess-compact',
          teamId,
          kind: 'worker',
          runtime: 'antigravity',
          machineId: mId,
          projectId: 'p-sw-cp',
          status: 'warm_idle',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const store = oarStreamStoreOf(s.ctx);
    store.writeSessionMetadata('sess-switch', {
      prompt: 'Fix issue',
      model: 'gemini-pro-orchestrator-neon',
      accountId: 'acct-a',
      projectId: 'p-sw-cp',
    });
    store.writeSessionMetadata('sess-compact', {
      prompt: 'Long task',
      model: 'gemini-pro-orchestrator-neon',
      accountId: 'acct-b',
      projectId: 'p-sw-cp',
    });
    await store.appendServerOwned({
      sessionId: 'sess-switch',
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now,
          kind: 'error',
          payload: {
            event: 'turn_ended',
            outcome: 'failed',
            failure: 'quota',
            reason: 'Individual quota reached.',
          },
        },
      ],
    });

    const switchRow = s.db.select().from(session).where(eq(session.id, 'sess-switch')).get()!;
    const settled = await settleAutomaticAccountSwitchOnTurnEnd(s.ctx, {
      row: switchRow,
      runEpoch: 1,
      reportedStatus: 'failed',
      store,
      dispatchDeps: oarWorkerDispatchOf(s.ctx),
      quotaDeps: oarControlPlaneDepsOf(s.ctx),
      recordFailure: () => {},
    });
    expect(settled?.kind).toBe('switched');
    const switchRec = store
      .readAll('sess-switch')
      .find(
        (r) =>
          r.kind === 'lifecycle' &&
          (r.payload as { event?: string }).event === ACCOUNT_SWITCH_EVENT,
      );
    expect(switchRec?.payload).toMatchObject({
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      fromLabel: 'a@cairn.test',
      toLabel: 'b@cairn.test',
      machineName: 'Mac',
      limitReason: 'Individual quota reached.',
    });

    const compacted = await applyWorkerShadowHandoff(
      oarHandoffDepsOf({ ...s.ctx, hub: s.ctx.hub, user: s.user }),
      {
        sessionId: 'sess-compact',
        baseRunEpoch: 1,
        brief: 'Summary of compacted turns.',
        trigger: 'context_threshold',
      },
    );
    expect(compacted).toBe(true);
    const compactRec = store
      .readAll('sess-compact')
      .find(
        (r) =>
          r.kind === 'lifecycle' &&
          (r.payload as { event?: string }).event === WORKER_COMPACTION_EVENT,
      );
    expect(compactRec?.payload).toMatchObject({
      event: WORKER_COMPACTION_EVENT,
      trigger: 'context_threshold',
      summary: 'Summary of compacted turns.',
    });
  });
});
