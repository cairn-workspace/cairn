import { createHash } from 'node:crypto';
import {
  mainCatchUpClientMessageId,
  RUNNER_PROTOCOL_VERSION,
  todoRecordSchema,
  type WorkspaceTestMergeResult,
} from '@cairn/shared';
import { eq, like } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  coordinatorInput,
  machine,
  oarSessionFollowup,
  project,
  session,
  todo,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/chief-store.js';
import { sweepWaitingTaskTests } from '../src/services/main-catch-up.js';
import { getTodo } from '../src/services/todo-read.js';
import { bootServer } from './helpers.js';

type Sent = { type?: string; requestId?: string; runEpoch?: number } & Record<string, unknown>;

const SCHEME = ['ht', 'tps://'].join('');
const MAIN_A = 'a'.repeat(40);
const MAIN_B = 'b'.repeat(40);
const HEAD = '3f9c2ab71d04e6b5c8a9f0e1d2c3b4a5f6e7d8c9';
const LOCAL_PATH = '/srv/owner/board';
const conflictAt = (baseSha: string) => ({
  baseSha,
  files: ['src/board.tsx'],
  mainFiles: ['src/board.tsx', 'src/theme.css'],
  mainCommits: ['redesign the board page'],
});
const CONFLICT_A: WorkspaceTestMergeResult = { status: 'conflict', ...conflictAt(MAIN_A) };
const CLEAN_A: WorkspaceTestMergeResult = { status: 'clean', baseSha: MAIN_A };
const catchUpAt = (baseSha: string) =>
  new RegExp(`^${mainCatchUpClientMessageId(baseSha, 'ship_')}`);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function board(opts: { repoKind?: 'github' | 'local' } = {}) {
  const srv = bootServer();
  const machineId = 'mach_catch_up';
  const token = `tok_${machineId}_1234567890abcdef`;
  const at = nowMs();
  srv.db
    .insert(machine)
    .values({
      id: machineId,
      teamId: srv.team.id,
      name: 'tw-dev',
      tokenHash: createHash('sha256').update(token).digest('hex'),
      online: true,
      capabilities: { mcpServers: [], skills: [], runnerProtocolVersion: RUNNER_PROTOCOL_VERSION },
      lastSeenAt: at,
    })
    .run();
  const sent: Sent[] = [];
  let unsubscribe = srv.ctx.machineHub.subscribeMachine(srv.team.id, machineId, (event) => {
    sent.push(event as Sent);
  });
  cleanups.push(() => unsubscribe());
  const repoKind = opts.repoKind ?? 'github';
  srv.db
    .insert(project)
    .values({
      id: 'proj_board',
      teamId: srv.team.id,
      name: 'Board',
      repoKind,
      baseBranch: 'main',
      ...(repoKind === 'github' ? { githubRepo: 'acme/board' } : { localPath: LOCAL_PATH }),
    })
    .run();
  const store = oarStreamStoreOf(srv.ctx);
  const workspaceOf = (sessionId: string) => `${sessionId.replace(/_/g, '-')}-${'w'.repeat(40)}`;

  const seedTask = async (key: string, seq: number) => {
    const sessionId = `sess_${key}`;
    srv.db
      .insert(todo)
      .values({
        id: `todo_${key}`,
        teamId: srv.team.id,
        projectId: 'proj_board',
        title: `Board change ${key}`,
        spec: `Board change ${key}`,
        phase: 'waiting_merge',
        phaseAt: at,
        seqNum: seq,
        latestBuildId: sessionId,
        hasChanges: true,
      })
      .run();
    srv.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: srv.team.id,
        projectId: 'proj_board',
        kind: 'worker',
        runtime: 'pi',
        machineId,
        status: 'opening',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        disposeAfterIdleMs: null,
        dispatchLossCount: 0,
        createdAt: at,
        updatedAt: at,
        closedAt: null,
      })
      .run();
    store.writeSessionMetadata(sessionId, {
      prompt: `Board change ${key}`,
      projectId: 'proj_board',
      model: 'opencode-go/iceman-contributor-free',
      workspace:
        repoKind === 'github'
          ? {
              repoKind: 'github',
              projectId: 'proj_board',
              cloneUrl: `${SCHEME}github.com/acme/board.git`,
              baseBranch: 'main',
            }
          : {
              repoKind: 'local',
              projectId: 'proj_board',
              localPath: LOCAL_PATH,
              baseBranch: 'main',
            },
      workspaceFileInstance: workspaceOf(sessionId),
    });
    await store.append({
      sessionId,
      runEpoch: 1,
      records: [
        { oarSeq: 0, at, kind: 'assistant', payload: { text: 'Added the count box.' } },
        {
          oarSeq: 1,
          at: at + 1,
          kind: 'tool',
          payload: {
            type: 'git_receipt',
            name: 'git_receipt',
            title: 'Git receipt',
            stage: 'ended',
            result: 'ok',
            output: {
              branch: `cairn/task-${sessionId}`,
              headSha: HEAD,
              ahead: 1,
              files: ['src/board.tsx'],
              pushed: true,
              reason: null,
            },
            text: 'Git receipt',
          },
        },
      ],
    });
    await store.updateSessionStatus({ sessionId, status: 'completed' });
  };
  await seedTask('box', 1);
  const chiefDeps = { db: srv.db, hub: srv.hub, user: srv.user };
  coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, srv.team.id));
  const auth = {
    authorization: ['Bea', 'rer ', token].join(''),
    'content-type': 'application/json',
  };

  const answerTestMerge = async (result: WorkspaceTestMergeResult, from: number) => {
    await expect
      .poll(() => sent.slice(from).some((e) => e.type === 'workspace.test_merge'))
      .toBe(true);
    const request = sent.slice(from).find((e) => e.type === 'workspace.test_merge') as Sent;
    const reply = await srv.app.request(`/api/machine/workspace-test-merge/${request.requestId}`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ connectionId: srv.ctx.machineHub.connectionId(machineId), result }),
    });
    expect(reply.status).toBe(200);
    return request;
  };
  const pressMerge = async (key = 'box') =>
    srv.app.request(`/api/oar/sessions/sess_${key}/ship`, { method: 'POST' });
  const pressStop = async (key = 'box') =>
    srv.app.request(`/api/oar/sessions/sess_${key}/stop`, { method: 'POST' });
  const postStatus = async (runEpoch: number, status: string, key = 'box') => {
    const res = await srv.app.request(`/api/machine/oar/sessions/sess_${key}/status`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        sessionId: `sess_${key}`,
        runEpoch,
        status,
        workspace: workspaceOf(`sess_${key}`),
      }),
    });
    expect(res.status).toBe(200);
  };
  const frameAt = (runEpoch: number) =>
    sent.find((e) => e.type === 'oar.worker' && e.runEpoch === runEpoch);
  const finishTurn = async (runEpoch: number, text: string, status = 'completed') => {
    await postStatus(runEpoch, 'active');
    await store.append({
      sessionId: 'sess_box',
      runEpoch,
      records: [{ oarSeq: 0, at: nowMs(), kind: 'assistant', payload: { text } }],
    });
    await postStatus(runEpoch, status);
  };
  const finishShip = async (runEpoch: number) => {
    await postStatus(runEpoch, 'active');
    await store.append({
      sessionId: 'sess_box',
      runEpoch,
      records: [
        {
          oarSeq: 0,
          at: nowMs(),
          kind: 'tool',
          payload: {
            type: 'git_receipt',
            name: 'git_receipt',
            title: 'Git receipt',
            stage: 'ended',
            result: 'ok',
            output: {
              branch: 'cairn/task-sess_box',
              headSha: HEAD,
              ahead: 0,
              files: [],
              pushed: true,
              reason: null,
              ship: { state: 'shipped', target: 'main', headSha: HEAD, at: nowMs() },
            },
            text: 'Git receipt',
          },
        },
      ],
    });
    await postStatus(runEpoch, 'completed');
  };
  const task = (key = 'box') => {
    const record = getTodo({ db: srv.db }, `todo_${key}`);
    if (record === null) throw new Error(`todo_${key} missing`);
    return todoRecordSchema.parse(record);
  };
  const sessionRow = () => srv.db.select().from(session).where(eq(session.id, 'sess_box')).get();
  const stuckNotices = () =>
    srv.db
      .select()
      .from(chiefMessage)
      .where(like(chiefMessage.content, '%merge-conflict:todo_box%'))
      .all();
  const coordinatorWakes = () =>
    srv.db
      .select()
      .from(coordinatorInput)
      .where(like(coordinatorInput.content, '%todo_box%'))
      .all();
  const catchUps = () =>
    srv.db
      .select()
      .from(oarSessionFollowup)
      .where(like(oarSessionFollowup.clientMessageId, 'main-catch-up-%'))
      .all();
  const disconnect = () => {
    unsubscribe();
    srv.db.update(machine).set({ online: false }).where(eq(machine.id, machineId)).run();
  };
  const reconnect = () => {
    unsubscribe = srv.ctx.machineHub.subscribeMachine(srv.team.id, machineId, (event) => {
      sent.push(event as Sent);
    });
  };
  const catchUpThenAnswer = async () => {
    const from = sent.length;
    expect((await pressMerge()).status).toBe(202);
    await answerTestMerge(CONFLICT_A, from);
    await expect.poll(() => frameAt(2)?.clientMessageId).toMatch(catchUpAt(MAIN_A));
  };
  return {
    srv,
    sent,
    seedTask,
    answerTestMerge,
    pressMerge,
    pressStop,
    postStatus,
    frameAt,
    finishTurn,
    finishShip,
    task,
    sessionRow,
    stuckNotices,
    coordinatorWakes,
    catchUps,
    disconnect,
    reconnect,
    catchUpThenAnswer,
  };
}

describe('when main moves, a waiting task is only test-merged and marked', () => {
  test('a conflicting task gets a quiet mark and nothing is handed back; a clean test clears it', async () => {
    const t = await board();
    let from = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    const request = await t.answerTestMerge(CONFLICT_A, from);
    expect(request).toMatchObject({ baseBranch: 'main', source: { kind: 'origin' } });
    await expect
      .poll(() => t.task().mergeConflict)
      .toEqual({ state: 'conflict', files: ['src/board.tsx'] });
    expect(t.task().phase).toBe('waiting_merge');
    expect(t.catchUps()).toHaveLength(0);

    from = t.sent.length;
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    expect(t.sent.slice(from).some((e) => e.type === 'workspace.test_merge')).toBe(false);
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs() + 6 * 60_000);
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.task().mergeConflict).toBeUndefined();
  });

  test('an archived task or one whose runner is offline is not tested', async () => {
    const t = await board();
    t.srv.db.update(todo).set({ archivedAt: nowMs() }).where(eq(todo.id, 'todo_box')).run();
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs());
    t.srv.db.update(todo).set({ archivedAt: null }).where(eq(todo.id, 'todo_box')).run();
    t.disconnect();
    sweepWaitingTaskTests(oarWorkerDispatchOf(t.srv.ctx), nowMs() + 6 * 60_000);
    expect(t.sent.some((e) => e.type === 'workspace.test_merge')).toBe(false);
  });
});

describe('pressing 合并 tests against main at that moment', () => {
  test('a clean branch goes straight to the merge turn', async () => {
    const t = await board();
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.frameAt(2)?.clientMessageId).toMatch(/^ship-/);
    expect(t.catchUps()).toHaveLength(0);
  });

  test('a conflict catches up first, then merges, and a landing tests the other waiting tasks', async () => {
    const t = await board();
    await t.seedTask('other', 2);
    await t.catchUpThenAnswer();
    expect(t.catchUps()[0]?.text).toContain('git fetch origin main');
    expect(t.catchUps()[0]?.text).toContain('redesign the board page');
    expect(t.task()).toMatchObject({ phase: 'building', mergeConflict: { state: 'handing_back' } });
    expect((await t.pressMerge()).status).toBe(409);

    const wakesBefore = t.coordinatorWakes().length;
    const from = t.sent.length;
    await t.finishTurn(2, 'Merged main and rebuilt the count box on the new board.');
    expect(t.task().phase).toBe('waiting_merge');
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.frameAt(3)?.clientMessageId).toMatch(/^ship-/);
    expect(t.task().mergeConflict).toBeUndefined();
    expect(t.coordinatorWakes()).toHaveLength(wakesBefore);

    const landed = t.sent.length;
    await t.finishShip(3);
    expect(t.sessionRow()?.ship).toMatchObject({ state: 'shipped', target: 'main' });
    const request = await t.answerTestMerge(CONFLICT_A, landed);
    expect(request.workspace).toContain('sess-other');
    await expect.poll(() => t.task('other').mergeConflict?.state).toBe('conflict');
  });

  test('an agent that needs the owner leaves the task stuck with one notice and ends the merge', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.finishTurn(2, 'NEEDS_OWNER: main removed the board header the box sits in');
    expect(t.task()).toMatchObject({
      phase: 'waiting_merge',
      mergeConflict: {
        state: 'stuck',
        files: ['src/board.tsx'],
        reason: 'main removed the board header the box sits in',
      },
    });
    expect(t.sessionRow()?.ship).toBeNull();
    expect(t.stuckNotices()).toHaveLength(1);
    expect(t.frameAt(3)).toBeUndefined();

    const reply = await t.srv.app.request('/api/oar/sessions/sess_box/input', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Put the box in the new sidebar instead.',
        clientMessageId: 'cm-owner',
      }),
    });
    expect(reply.status).toBe(200);
    expect(t.task().mergeConflict).toBeUndefined();
  });

  test('a catch-up that still conflicts with the same main is stuck, naming the files', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    const from = t.sent.length;
    await t.finishTurn(2, 'Done.');
    await t.answerTestMerge(CONFLICT_A, from);
    await expect.poll(() => t.task().mergeConflict?.state).toBe('stuck');
    expect(t.task().mergeConflict).toMatchObject({ reason: 'src/board.tsx' });
    expect(t.stuckNotices()).toHaveLength(1);
    expect(t.sessionRow()?.ship).toBeNull();
  });

  test('main moving again during the catch-up catches up once more against the newer main', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    const from = t.sent.length;
    await t.finishTurn(2, 'Merged main.');
    await t.answerTestMerge({ status: 'conflict', ...conflictAt(MAIN_B) }, from);
    await expect.poll(() => t.frameAt(3)?.clientMessageId).toMatch(catchUpAt(MAIN_B));
    expect(t.catchUps()).toHaveLength(2);
    expect(t.stuckNotices()).toHaveLength(0);
    expect(t.task().mergeConflict).toEqual({ state: 'handing_back' });
  });

  test('a runner that goes offline during the catch-up leaves the task waiting on that machine', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    t.disconnect();
    expect(t.task()).toMatchObject({
      phase: 'building',
      mergeConflict: { state: 'handing_back' },
      waitingOn: { on: 'machine', waitingFor: { name: 'tw-dev' } },
    });
  });

  test('a catch-up that runs out of quota keeps catching up', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.finishTurn(2, '', 'rate_limited');
    expect(t.task()).toMatchObject({ phase: 'building', mergeConflict: { state: 'handing_back' } });
    expect(t.stuckNotices()).toHaveLength(0);
    expect(t.catchUps()).toHaveLength(1);
  });

  test('the owner stopping the catch-up clears the mark and ends the merge', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.postStatus(2, 'active');
    expect((await t.pressStop()).status).toBe(200);
    expect(t.task()).toMatchObject({ phase: 'waiting_merge' });
    expect(t.task().mergeConflict).toBeUndefined();
    expect(t.sessionRow()?.ship).toBeNull();
    expect(t.stuckNotices()).toHaveLength(0);
    expect((await t.pressMerge()).status).toBe(202);
  });

  test('pressing 合并 again after stopping a catch-up catches up again against the same main', async () => {
    const t = await board();
    await t.catchUpThenAnswer();
    await t.postStatus(2, 'active');
    expect((await t.pressStop()).status).toBe(200);
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    await t.answerTestMerge(CONFLICT_A, from);
    await expect.poll(() => t.frameAt(3)?.clientMessageId).toMatch(catchUpAt(MAIN_A));
    expect(t.catchUps()).toHaveLength(2);
  });

  test('the owner stopping the merge turn ends the merge so it can be pressed again', async () => {
    const t = await board();
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from);
    await expect.poll(() => t.frameAt(2)?.clientMessageId).toMatch(/^ship-/);
    await t.postStatus(2, 'active');
    expect((await t.pressStop()).status).toBe(200);
    expect(t.sessionRow()?.ship?.state).toBe('failed');
    expect(t.task().phase).toBe('waiting_merge');
    expect((await t.pressMerge()).status).toBe(202);
  });

  test('a local project is tested against and caught up from the owner’s checkout', async () => {
    const t = await board({ repoKind: 'local' });
    const from = t.sent.length;
    expect((await t.pressMerge()).status).toBe(202);
    const request = await t.answerTestMerge(CONFLICT_A, from);
    expect(request.source).toEqual({ kind: 'local', path: LOCAL_PATH });
    await expect.poll(() => t.catchUps()[0]?.text).toContain(`git fetch "${LOCAL_PATH}" main`);
  });
});
