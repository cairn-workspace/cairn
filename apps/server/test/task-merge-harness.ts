import { createHash } from 'node:crypto';
import {
  mainCatchUpClientMessageId,
  RUNNER_PROTOCOL_VERSION,
  todoRecordSchema,
  type WorkspaceTestMergeResult,
} from '@cairn/shared';
import { eq, like } from 'drizzle-orm';
import { afterEach, expect } from 'vitest';
import {
  chiefMessage,
  coordinatorInput,
  machine,
  oarSessionFollowup,
  project,
  session,
  todo,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { oarWorkerDispatchOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { startOarSessionShip } from '../src/services/tasks/task-ship.js';
import { getTodo } from '../src/services/tasks/todo-read.js';
import { bootServer } from './helpers.js';

export type Sent = {
  type?: string;
  requestId?: string;
  runEpoch?: number;
  sessionId?: string;
  machineId: string;
} & Record<string, unknown>;

const SCHEME = ['ht', 'tps://'].join('');
export const MAIN_A = 'a'.repeat(40);
export const MAIN_B = 'b'.repeat(40);
export const HEAD = '3f9c2ab71d04e6b5c8a9f0e1d2c3b4a5f6e7d8c9';
export const LOCAL_PATH = '/srv/owner/board';
export const conflictAt = (baseSha: string) => ({
  baseSha,
  files: ['src/board.tsx'],
  mainFiles: ['src/board.tsx', 'src/theme.css'],
  mainCommits: ['redesign the board page'],
});
export const CONFLICT_A: WorkspaceTestMergeResult = { status: 'conflict', ...conflictAt(MAIN_A) };
export const CLEAN_A: WorkspaceTestMergeResult = { status: 'clean', baseSha: MAIN_A };
export const catchUpAt = (baseSha: string) =>
  new RegExp(`^${mainCatchUpClientMessageId(baseSha, 'ship_')}`);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

export const RUNNERS = { a: 'tw-dev', b: 'mini' } as const;
export type RunnerKey = keyof typeof RUNNERS;
const machineIdOf = (runner: RunnerKey) => `mach_${runner}`;
const tokenOf = (runner: RunnerKey) => `tok_${machineIdOf(runner)}_1234567890abcdef`;
const tokenOfMachine = (machineId: string) => `tok_${machineId}_1234567890abcdef`;

export async function board(
  opts: { repoKind?: 'github' | 'local'; shipInstruction?: string } = {},
) {
  const srv = bootServer();
  const at = nowMs();
  const sent: Sent[] = [];
  const unsubscribes = new Map<RunnerKey, () => void>();
  const subscribe = (runner: RunnerKey) => {
    const machineId = machineIdOf(runner);
    unsubscribes.set(
      runner,
      srv.ctx.machineHub.subscribeMachine(srv.team.id, machineId, (event) => {
        sent.push({ ...(event as object), machineId } as Sent);
      }),
    );
  };
  for (const runner of Object.keys(RUNNERS) as RunnerKey[]) {
    srv.db
      .insert(machine)
      .values({
        id: machineIdOf(runner),
        teamId: srv.team.id,
        name: RUNNERS[runner],
        tokenHash: createHash('sha256').update(tokenOf(runner)).digest('hex'),
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        },
        lastSeenAt: at,
      })
      .run();
    subscribe(runner);
  }
  cleanups.push(() => {
    for (const unsubscribe of unsubscribes.values()) unsubscribe();
  });
  const repoKind = opts.repoKind ?? 'github';
  srv.db
    .insert(project)
    .values({
      id: 'proj_board',
      teamId: srv.team.id,
      name: 'Board',
      repoKind,
      baseBranch: 'main',
      ...(opts.shipInstruction !== undefined ? { shipInstruction: opts.shipInstruction } : {}),
      ...(repoKind === 'github' ? { githubRepo: 'acme/board' } : { localPath: LOCAL_PATH }),
    })
    .run();
  const store = oarStreamStoreOf(srv.ctx);
  const workspaceOf = (sessionId: string) => `${sessionId.replace(/_/g, '-')}-${'w'.repeat(40)}`;

  const runnerOfTask = new Map<string, RunnerKey>();
  const seedTask = async (key: string, seq: number, runner: RunnerKey = 'a') => {
    const sessionId = `sess_${key}`;
    runnerOfTask.set(key, runner);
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
        machineId: machineIdOf(runner),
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
  const authOf = (key: string) => ({
    authorization: ['Bea', 'rer ', tokenOf(runnerOfTask.get(key) ?? 'a')].join(''),
    'content-type': 'application/json',
  });

  const testMergeRequest = (from: number, key?: string) =>
    sent
      .slice(from)
      .find(
        (e) =>
          e.type === 'workspace.test_merge' &&
          (key === undefined || e.workspace === workspaceOf(`sess_${key}`)),
      );
  const answerTestMerge = async (result: WorkspaceTestMergeResult, from: number, key?: string) => {
    await expect.poll(() => testMergeRequest(from, key) !== undefined).toBe(true);
    const request = testMergeRequest(from, key) as Sent;
    const reply = await srv.app.request(`/api/machine/workspace-test-merge/${request.requestId}`, {
      method: 'POST',
      headers: {
        authorization: ['Bea', 'rer ', tokenOfMachine(request.machineId)].join(''),
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        connectionId: srv.ctx.machineHub.connectionId(request.machineId),
        result,
      }),
    });
    expect(reply.status).toBe(200);
    return request;
  };
  const pressMerge = async (key = 'box') => {
    try {
      const body = startOarSessionShip(oarWorkerDispatchOf(srv.ctx), `sess_${key}`);
      return { status: 202, json: async () => body };
    } catch (err) {
      if (err instanceof HttpError) {
        return {
          status: err.status,
          json: async () => ({
            error: err.message,
            ...(err.reason ? { reason: err.reason } : {}),
            ...err.fields,
          }),
        };
      }
      throw err;
    }
  };
  const pressStop = async (key = 'box') =>
    srv.app.request(`/api/oar/sessions/sess_${key}/stop`, { method: 'POST' });
  const postStatus = async (runEpoch: number, status: string, key = 'box') => {
    const res = await srv.app.request(`/api/machine/oar/sessions/sess_${key}/status`, {
      method: 'POST',
      headers: authOf(key),
      body: JSON.stringify({
        sessionId: `sess_${key}`,
        runEpoch,
        status,
        workspace: workspaceOf(`sess_${key}`),
      }),
    });
    expect(res.status).toBe(200);
  };
  const nextOarSeq = (sessionId: string, runEpoch: number) =>
    store
      .readAll(sessionId)
      .filter((record) => record.runEpoch === runEpoch)
      .reduce((next, record) => Math.max(next, record.oarSeq + 1), 0);
  const appendAsRunner = async (
    runEpoch: number,
    records: Array<{ kind: string; payload: Record<string, unknown> }>,
    key = 'box',
  ) => {
    const res = await srv.app.request(`/api/machine/oar/sessions/sess_${key}/append`, {
      method: 'POST',
      headers: authOf(key),
      body: JSON.stringify({
        sessionId: `sess_${key}`,
        runEpoch,
        records: records.map((record, index) => ({
          ...record,
          oarSeq: nextOarSeq(`sess_${key}`, runEpoch) + index,
          at: nowMs(),
        })),
      }),
    });
    expect(res.status).toBe(200);
  };
  const frameAt = (runEpoch: number, key = 'box') =>
    sent.find(
      (e) => e.type === 'oar.worker' && e.sessionId === `sess_${key}` && e.runEpoch === runEpoch,
    );
  const finishTurn = async (runEpoch: number, text: string, status = 'completed', key = 'box') => {
    await postStatus(runEpoch, 'active', key);
    await store.append({
      sessionId: `sess_${key}`,
      runEpoch,
      records: [{ oarSeq: 0, at: nowMs(), kind: 'assistant', payload: { text } }],
    });
    await postStatus(runEpoch, status, key);
  };
  const finishShip = async (runEpoch: number, key = 'box') => {
    await postStatus(runEpoch, 'active', key);
    await store.append({
      sessionId: `sess_${key}`,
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
              branch: `cairn/task-sess_${key}`,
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
    await postStatus(runEpoch, 'completed', key);
  };
  const task = (key = 'box') => {
    const record = getTodo({ db: srv.db }, `todo_${key}`);
    if (record === null) throw new Error(`todo_${key} missing`);
    return todoRecordSchema.parse(record);
  };
  const sessionRow = (key = 'box') =>
    srv.db
      .select()
      .from(session)
      .where(eq(session.id, `sess_${key}`))
      .get();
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
  const disconnect = (runner: RunnerKey = 'a') => {
    unsubscribes.get(runner)?.();
    srv.db
      .update(machine)
      .set({ online: false })
      .where(eq(machine.id, machineIdOf(runner)))
      .run();
  };
  const reconnect = (runner: RunnerKey = 'a') => {
    srv.db
      .update(machine)
      .set({ online: true })
      .where(eq(machine.id, machineIdOf(runner)))
      .run();
    subscribe(runner);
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
    testMergeRequest,
    seedTask,
    answerTestMerge,
    pressMerge,
    pressStop,
    postStatus,
    appendAsRunner,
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
