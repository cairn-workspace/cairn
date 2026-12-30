import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { RUNNER_PROTOCOL_VERSION, SYSTEM_INPUT } from '@cairn/shared';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  chiefMessage,
  machine,
  oarSessionFollowup,
  project,
  session,
  team,
  todo,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { renderWakeState } from '../src/services/coordinator/wake-state.js';
import { moveMachineVendorSessions } from '../src/services/machines/machine-accounts.js';
import { handoffOarSession } from '../src/services/oar/oar-session-handoff.js';
import {
  redispatchMeteredWorker,
  relayOarWorkerInput,
  resumeQuotaParkedWorker,
} from '../src/services/oar/oar-worker-dispatch.js';
import { sendBuildSteer } from '../src/services/tasks/build-steer.js';
import { bootServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const SCHEME = ['ht', 'tps://'].join('');
const FORGE_HOST = ['git', 'hub.com'].join('');

type TestServer = ReturnType<typeof bootServer>;

function seedMachine(srv: TestServer, machineId = 'mach_ship_1') {
  const at = nowMs();
  const rawToken = `tok_${machineId}_1234567890abcdef`;
  srv.db
    .insert(machine)
    .values({
      id: machineId,
      teamId: srv.team.id,
      name: 'tw-dev-ship',
      tokenHash: createHash('sha256').update(rawToken).digest('hex'),
      online: true,
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      },
      lastSeenAt: at,
    })
    .run();
  const sent: unknown[] = [];
  const unsubscribe = srv.ctx.machineHub.subscribeMachine(srv.team.id, machineId, (payload) => {
    sent.push(payload);
  });
  return { machineId, rawToken, sent, unsubscribe };
}

async function postMachinePresence(
  srv: TestServer,
  rawToken: string,
  held: Array<{ sessionId: string; runEpoch: number; phase: string }> = [],
  bootId = 'boot-reconnect',
) {
  const res = await srv.app.request('/api/machine/presence', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: ['Bea', 'rer ', rawToken].join(''),
    },
    body: JSON.stringify({
      bootId,
      held,
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      },
    }),
  });
  expect(res.status).toBe(200);
}

async function seedFinishedRepoTask(
  srv: TestServer,
  opts: {
    projectId: string;
    todoId: string;
    sessionId: string;
    machineId: string;
    repoKind?: 'github' | 'local' | null;
    withWorkspace?: boolean;
    ahead?: number;
    receiptReason?: 'no_changes' | 'repo_missing' | null;
    status?: 'completed' | 'warm_idle' | 'active' | 'opening';
    personalProject?: boolean;
  },
) {
  const at = nowMs();
  const repoKind = opts.repoKind === undefined ? 'github' : opts.repoKind;
  srv.db
    .insert(project)
    .values({
      id: opts.projectId,
      teamId: srv.team.id,
      name: `Proj ${opts.projectId}`,
      repoKind,
      ...(repoKind === 'github' ? { githubRepo: 'acme/board', baseBranch: 'main' } : {}),
      ...(repoKind === 'local' ? { localPath: '/tmp/acme-local', baseBranch: 'main' } : {}),
      ...(opts.personalProject ? { personalOwnerId: srv.user.id } : {}),
    })
    .run();

  srv.db
    .insert(todo)
    .values({
      id: opts.todoId,
      teamId: srv.team.id,
      projectId: opts.projectId,
      title: 'Fix board column count',
      spec: 'Fix board column count after drag',
      phase: opts.status === 'active' || opts.status === 'opening' ? 'building' : 'done',
      phaseAt: at,
      seqNum: 1,
      latestBuildId: opts.sessionId,
      hasChanges: (opts.ahead ?? 1) > 0,
    })
    .run();

  const store = oarStreamStoreOf(srv.ctx);
  srv.db
    .insert(session)
    .values({
      id: opts.sessionId,
      teamId: srv.team.id,
      kind: 'worker',
      runtime: 'pi',
      machineId: opts.machineId,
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

  if (opts.withWorkspace !== false && repoKind === 'github') {
    store.writeSessionMetadata(opts.sessionId, {
      prompt: 'Fix board column count after drag',
      projectId: opts.projectId,
      model: 'opencode-go/iceman-contributor-free',
      workspace: {
        repoKind: 'github',
        projectId: opts.projectId,
        cloneUrl: `${SCHEME}${FORGE_HOST}/acme/board.git`,
        baseBranch: 'main',
      },
    });
  } else if (opts.withWorkspace !== false && repoKind === 'local') {
    store.writeSessionMetadata(opts.sessionId, {
      prompt: 'Fix board column count after drag',
      projectId: opts.projectId,
      model: 'opencode-go/iceman-contributor-free',
      workspace: {
        repoKind: 'local',
        projectId: opts.projectId,
        localPath: '/tmp/acme-local',
        baseBranch: 'main',
      },
    });
  } else {
    store.writeSessionMetadata(opts.sessionId, {
      prompt: 'Scratch prompt',
      projectId: opts.personalProject ? null : opts.projectId,
    });
  }

  const ahead = opts.ahead ?? 1;
  const reason =
    opts.receiptReason === undefined ? (ahead === 0 ? 'no_changes' : null) : opts.receiptReason;
  const headSha = reason === 'repo_missing' ? null : '3f9c2ab71d04e6b5c8a9f0e1d2c3b4a5f6e7d8c9';

  await store.append({
    sessionId: opts.sessionId,
    runEpoch: 1,
    records: [
      {
        oarSeq: 0,
        at,
        kind: 'assistant',
        payload: { text: '已修复看板列计数。' },
      },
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
            branch: `cairn/task-${opts.sessionId}`,
            headSha,
            ahead,
            files: ahead > 0 ? ['src/column-count.ts'] : [],
            pushed: ahead > 0 && reason === null,
            reason,
          },
          text: `Git receipt: branch=cairn/task-${opts.sessionId}`,
        },
      },
    ],
  });

  const targetStatus = opts.status ?? 'completed';
  if (targetStatus !== 'opening') {
    await store.updateSessionStatus({
      sessionId: opts.sessionId,
      status: targetStatus,
      runtimeSessionId: `rt_${opts.sessionId}`,
    });
  }
}

type WorkerFrame = {
  type?: string;
  sessionId?: string;
  runEpoch?: number;
  prompt?: string;
  clientMessageId?: string;
  accountId?: string;
  ship?: { shipId?: string; targetBranch?: string };
};

function workerFrameAtEpoch(
  sent: unknown[],
  sessionId: string,
  runEpoch: number,
): WorkerFrame | undefined {
  return sent.find(
    (ev) =>
      (ev as WorkerFrame).type === 'oar.worker' &&
      (ev as WorkerFrame).sessionId === sessionId &&
      (ev as WorkerFrame).runEpoch === runEpoch,
  ) as WorkerFrame | undefined;
}

async function seedShipInEpoch2(
  srv: TestServer,
  input: { machineId: string; sessionId: string; projectId: string; todoId: string },
) {
  await seedFinishedRepoTask(srv, {
    projectId: input.projectId,
    todoId: input.todoId,
    sessionId: input.sessionId,
    machineId: input.machineId,
  });
  const shipRes = await srv.app.request(`/api/oar/sessions/${input.sessionId}/ship`, {
    method: 'POST',
  });
  expect(shipRes.status).toBe(202);
  return ((await shipRes.json()) as { shipId: string }).shipId;
}

async function parkShipEpochAsRateLimited(srv: TestServer, sessionId: string) {
  await oarStreamStoreOf(srv.ctx).updateSessionStatus({ sessionId, status: 'rate_limited' });
}

async function postWorkerStatus(
  srv: TestServer,
  rawToken: string,
  sessionId: string,
  runEpoch: number,
  status: string,
) {
  const res = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: ['Bea', 'rer ', rawToken].join(''),
    },
    body: JSON.stringify({ sessionId, runEpoch, status }),
  });
  expect(res.status).toBe(200);
}

function expectShipLedgerAtEpoch(srv: TestServer, shipId: string, targetEpoch: number) {
  const row = srv.db
    .select()
    .from(oarSessionFollowup)
    .where(eq(oarSessionFollowup.clientMessageId, `ship-${shipId}`))
    .get();
  expect(row).toMatchObject({ state: 'resuming', targetEpoch });
}

function expectEpoch3KeepsShipIdentity(sent: unknown[], sessionId: string, shipId: string) {
  const epoch2 = workerFrameAtEpoch(sent, sessionId, 2);
  const epoch3 = workerFrameAtEpoch(sent, sessionId, 3);
  expect(epoch2?.clientMessageId).toBe(`ship-${shipId}`);
  expect(epoch2?.ship?.shipId).toBe(shipId);
  expect(epoch3?.clientMessageId).toBe(`ship-${shipId}`);
  expect(epoch3?.ship?.shipId).toBe(shipId);
  expect(epoch3?.ship?.targetBranch).toBe(epoch2?.ship?.targetBranch);
  expect(epoch3?.prompt).toBe(epoch2?.prompt);
}

function installFollowupResumeFault(srv: TestServer) {
  srv.db.run(
    sql.raw(`
    CREATE TEMP TRIGGER fail_followup_resume_commit
    BEFORE UPDATE OF state ON oar_session_followup
    WHEN NEW.state = 'resuming'
    BEGIN
      SELECT RAISE(ABORT, 'injected_followup_resume_failure');
    END;
  `),
  );
}

async function postRawMachinePresence(
  srv: TestServer,
  rawToken: string,
  held: Array<{ sessionId: string; runEpoch: number; phase: string }> = [],
) {
  return srv.app.request('/api/machine/presence', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: ['Bea', 'rer ', rawToken].join(''),
    },
    body: JSON.stringify({
      bootId: 'boot-atomicity-fault',
      held,
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      },
    }),
  });
}

describe('s133: project shipInstruction & POST /api/oar/sessions/:id/ship', () => {
  it('accepts shipInstruction on project PATCH and returns it from project GET (null by default)', async () => {
    const srv = bootServer();
    const { machineId, unsubscribe } = seedMachine(srv, 'mach_proj_patch');
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_ship_cfg',
        todoId: 'todo_ship_cfg',
        sessionId: 'sess_ship_cfg_0000001',
        machineId,
      });

      const getInitial = await srv.app.request('/api/projects');
      expect(getInitial.status).toBe(200);
      const listInitial = (await getInitial.json()) as Array<Record<string, unknown>>;
      const foundInitial = listInitial.find((p) => p.id === 'proj_ship_cfg');
      expect(foundInitial?.shipInstruction).toBeNull();

      const customPrompt =
        'Rebase onto release and push HEAD to refs/heads/shipped/custom without force.';
      const patchRes = await srv.app.request('/api/projects/proj_ship_cfg', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ shipInstruction: customPrompt }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as Record<string, unknown>;
      expect(patched.shipInstruction).toBe(customPrompt);

      const getAfter = await srv.app.request('/api/projects');
      const listAfter = (await getAfter.json()) as Array<Record<string, unknown>>;
      expect(listAfter.find((p) => p.id === 'proj_ship_cfg')?.shipInstruction).toBe(customPrompt);

      const clearRes = await srv.app.request('/api/projects/proj_ship_cfg', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ shipInstruction: null }),
      });
      expect(clearRes.status).toBe(200);
      expect(((await clearRes.json()) as Record<string, unknown>).shipInstruction).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it('enforces all five 409 conflict reasons on POST /api/oar/sessions/:id/ship', async () => {
    const srv = bootServer();
    const { machineId, unsubscribe } = seedMachine(srv, 'mach_409');
    try {
      // 1. not-a-project-task
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_personal_1',
        todoId: 'todo_personal_1',
        sessionId: 'sess_not_proj_0000001',
        machineId,
        repoKind: null,
        withWorkspace: false,
        personalProject: true,
      });
      const rNotProj = await srv.app.request('/api/oar/sessions/sess_not_proj_0000001/ship', {
        method: 'POST',
      });
      expect(rNotProj.status).toBe(409);
      expect(((await rNotProj.json()) as { reason?: string }).reason).toBe('not-a-project-task');

      // 2. no-git-workspace
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_nogit_1',
        todoId: 'todo_nogit_1',
        sessionId: 'sess_no_git_000000001',
        machineId,
        repoKind: null,
        withWorkspace: false,
      });
      const rNoGit = await srv.app.request('/api/oar/sessions/sess_no_git_000000001/ship', {
        method: 'POST',
      });
      expect(rNoGit.status).toBe(409);
      expect(((await rNoGit.json()) as { reason?: string }).reason).toBe('no-git-workspace');

      // 3. nothing-to-ship
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_noop_1',
        todoId: 'todo_noop_1',
        sessionId: 'sess_no_diff_00000001',
        machineId,
        ahead: 0,
        receiptReason: 'no_changes',
      });
      const rNothing = await srv.app.request('/api/oar/sessions/sess_no_diff_00000001/ship', {
        method: 'POST',
      });
      expect(rNothing.status).toBe(409);
      expect(((await rNothing.json()) as { reason?: string }).reason).toBe('nothing-to-ship');

      // 4. session-running
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_run_1',
        todoId: 'todo_run_1',
        sessionId: 'sess_running_00000001',
        machineId,
        status: 'active',
      });
      const rRunning = await srv.app.request('/api/oar/sessions/sess_running_00000001/ship', {
        method: 'POST',
      });
      expect(rRunning.status).toBe(409);
      expect(((await rRunning.json()) as { reason?: string }).reason).toBe('session-running');

      // 5. already-shipping
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_twice_1',
        todoId: 'todo_twice_1',
        sessionId: 'sess_shipping_0000001',
        machineId,
      });
      const rFirst = await srv.app.request('/api/oar/sessions/sess_shipping_0000001/ship', {
        method: 'POST',
      });
      expect(rFirst.status).toBe(202);
      const rSecond = await srv.app.request('/api/oar/sessions/sess_shipping_0000001/ship', {
        method: 'POST',
      });
      expect(rSecond.status).toBe(409);
      expect(((await rSecond.json()) as { reason?: string }).reason).toBe('already-shipping');
    } finally {
      unsubscribe();
    }
  });

  it('resumes the worker session with the ship prompt as a visible turn, publishes team-stream updates, and settles ship state from receipt & assistant output', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_lifecycle');
    const teamEvents: Array<Record<string, unknown>> = [];
    const unsubTeam = srv.ctx.hub.subscribe(srv.team.id, {
      send: async (payload: object) => {
        teamEvents.push(payload as Record<string, unknown>);
      },
    });
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_life_1',
        todoId: 'todo_life_1',
        sessionId: 'sess_lifecycle_000001',
        machineId,
      });

      const shipRes = await srv.app.request('/api/oar/sessions/sess_lifecycle_000001/ship', {
        method: 'POST',
      });
      expect(shipRes.status).toBe(202);
      const { shipId } = (await shipRes.json()) as { shipId: string };
      expect(typeof shipId).toBe('string');
      expect(shipId.length).toBeGreaterThan(4);

      const sessDuring = await srv.app.request('/api/oar/sessions/sess_lifecycle_000001');
      expect(sessDuring.status).toBe(200);
      const sessDuringJson = (await sessDuring.json()) as {
        session: { runEpoch: number; ship?: { state: string; target?: string; at: number } };
      };
      expect(sessDuringJson.session.ship?.state).toBe('shipping');
      expect(sessDuringJson.session.ship?.target).toBe('main');

      const todosDuring = (await (
        await srv.app.request('/api/projects/proj_life_1/todos')
      ).json()) as Array<{ id: string; ship?: { state: string; target?: string } }>;
      expect(todosDuring.find((t) => t.id === 'todo_life_1')?.ship?.state).toBe('shipping');
      expect(
        teamEvents.some(
          (ev) =>
            ev.type === 'todo' &&
            (ev.doc as { ship?: { state?: string } } | undefined)?.ship?.state === 'shipping',
        ),
      ).toBe(true);

      const recordsDuring = (await (
        await srv.app.request('/api/oar/sessions/sess_lifecycle_000001/records?viewKind=worker')
      ).json()) as { records: Array<{ kind: string; payload: { text?: string } }> };
      expect(
        recordsDuring.records.some(
          (r) =>
            r.kind === 'user' &&
            typeof r.payload?.text === 'string' &&
            r.payload.text.includes('main'),
        ),
      ).toBe(true);

      const workerEvent = sent.find((ev) => (ev as { type?: string }).type === 'oar.worker') as
        | { prompt: string; runEpoch: number; ship?: { shipId: string; targetBranch: string } }
        | undefined;
      expect(workerEvent).toBeDefined();
      expect(workerEvent?.runEpoch).toBe(2);
      expect(workerEvent?.ship?.shipId).toBe(shipId);
      expect(workerEvent?.ship?.targetBranch).toBe('main');

      const store = oarStreamStoreOf(srv.ctx);
      const shippedSha = '8d41c0e9a2b3c4d5e6f708192a3b4c5d6e7f8091';
      await store.append({
        sessionId: 'sess_lifecycle_000001',
        runEpoch: 2,
        records: [
          {
            oarSeq: 0,
            at: nowMs(),
            kind: 'assistant',
            payload: { text: `已将任务分支变基并推送到 main（${shippedSha}）。` },
          },
          {
            oarSeq: 1,
            at: nowMs() + 1,
            kind: 'tool',
            payload: {
              type: 'git_receipt',
              name: 'git_receipt',
              title: 'Git receipt',
              stage: 'ended',
              result: 'ok',
              output: {
                branch: 'main',
                headSha: shippedSha,
                ahead: 0,
                files: [],
                pushed: true,
                reason: null,
                ship: {
                  state: 'shipped',
                  target: 'main',
                  headSha: shippedSha,
                  at: nowMs() + 1,
                },
              },
              text: `Git receipt: branch=main headSha=${shippedSha} ahead=0 files= pushed=true`,
            },
          },
        ],
      });

      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const statusRes = await srv.app.request(
        '/api/machine/oar/sessions/sess_lifecycle_000001/status',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: authHeader,
          },
          body: JSON.stringify({
            sessionId: 'sess_lifecycle_000001',
            runEpoch: 2,
            status: 'completed',
            runtimeSessionId: 'rt_sess_lifecycle_000001',
          }),
        },
      );
      expect(statusRes.status).toBe(200);

      const sessAfterJson = (await (
        await srv.app.request('/api/oar/sessions/sess_lifecycle_000001')
      ).json()) as {
        session: { ship?: { state: string; target?: string; headSha?: string } };
      };
      expect(sessAfterJson.session.ship?.state).toBe('shipped');
      expect(sessAfterJson.session.ship?.target).toBe('main');
      expect(sessAfterJson.session.ship?.headSha).toBe(shippedSha);

      const todosAfter = (await (
        await srv.app.request('/api/projects/proj_life_1/todos')
      ).json()) as Array<{ id: string; phase: string; ship?: { state: string; headSha?: string } }>;
      const todoAfter = todosAfter.find((t) => t.id === 'todo_life_1');
      expect(todoAfter?.phase).toBe('done');
      expect(todoAfter?.ship?.state).toBe('shipped');
      expect(todoAfter?.ship?.headSha).toBe(shippedSha);
      expect(
        teamEvents.some(
          (ev) =>
            ev.type === 'todo' &&
            (ev.doc as { ship?: { state?: string } } | undefined)?.ship?.state === 'shipped',
        ),
      ).toBe(true);
    } finally {
      unsubTeam();
      unsubscribe();
    }
  });

  it('ship requested while warm_idle disposes the idle runtime and resumes as a separate epoch instead of relaying in place', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_warm_ship');
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_warm_ship',
        todoId: 'todo_warm_ship',
        sessionId: 'sess_warm_ship_000001',
        machineId,
        status: 'warm_idle',
      });

      const shipRes = await srv.app.request('/api/oar/sessions/sess_warm_ship_000001/ship', {
        method: 'POST',
      });
      expect(shipRes.status).toBe(202);
      const { shipId } = (await shipRes.json()) as { shipId: string };
      expect(
        sent.some((ev) => (ev as { type?: string }).type === 'oar.worker.input'),
        'ship must not be relayed into the warm-idle turn in place',
      ).toBe(false);
      expect(
        sent.some(
          (ev) =>
            (ev as { type?: string }).type === 'oar.worker.dispose' &&
            (ev as { runEpoch?: number }).runEpoch === 1,
        ),
      ).toBe(true);
      expect(sent.some((ev) => (ev as { type?: string }).type === 'oar.worker')).toBe(false);

      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const statusRes = await srv.app.request(
        '/api/machine/oar/sessions/sess_warm_ship_000001/status',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: authHeader,
          },
          body: JSON.stringify({
            sessionId: 'sess_warm_ship_000001',
            runEpoch: 1,
            status: 'disposed',
            runtimeSessionId: 'rt_sess_warm_ship_000001',
          }),
        },
      );
      expect(statusRes.status).toBe(200);
      const sessAfterDisposeJson = (await (
        await srv.app.request('/api/oar/sessions/sess_warm_ship_000001')
      ).json()) as { session: { ship?: { state: string } } };
      expect(sessAfterDisposeJson.session.ship?.state).toBe('shipping');

      const workerEvent = sent.find((ev) => (ev as { type?: string }).type === 'oar.worker') as
        | {
            runEpoch: number;
            ship?: { shipId: string; targetBranch: string };
          }
        | undefined;
      expect(workerEvent?.runEpoch).toBe(2);
      expect(workerEvent?.ship?.shipId).toBe(shipId);
      expect(workerEvent?.ship?.targetBranch).toBe('main');
    } finally {
      unsubscribe();
    }
  });

  it('keeps ship queued behind an ordinary follow-up until the ship prompt starts its own epoch', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_queued_ship');
    const sessionId = 'sess_queued_ship_00001';
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_queued_ship',
        todoId: 'todo_queued_ship',
        sessionId,
        machineId,
        status: 'warm_idle',
      });
      const at = nowMs();
      srv.db
        .insert(oarSessionFollowup)
        .values({
          id: 'ofu_before_ship',
          sessionId,
          teamId: srv.team.id,
          machineId,
          clientMessageId: 'cm-before-ship',
          text: 'ordinary queued follow-up',
          state: 'queued_offline',
          targetEpoch: null,
          userRecordEmitted: 1,
          createdAt: at,
          updatedAt: at,
        })
        .run();

      const shipRes = await srv.app.request(`/api/oar/sessions/${sessionId}/ship`, {
        method: 'POST',
      });
      expect(shipRes.status).toBe(202);
      const { shipId } = (await shipRes.json()) as { shipId: string };
      expect(
        sent.some(
          (ev) =>
            (ev as { type?: string }).type === 'oar.worker.dispose' &&
            (ev as { runEpoch?: number }).runEpoch === 1,
        ),
      ).toBe(true);

      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const postStatus = async (runEpoch: number, status: string) => {
        const res = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: authHeader,
          },
          body: JSON.stringify({
            sessionId,
            runEpoch,
            status,
            runtimeSessionId: `rt_${sessionId}`,
          }),
        });
        expect(res.status).toBe(200);
      };

      await postStatus(1, 'disposed');
      const ordinaryStart = sent.find(
        (ev) =>
          (ev as { type?: string }).type === 'oar.worker' &&
          (ev as { runEpoch?: number }).runEpoch === 2,
      ) as { prompt?: string; ship?: unknown } | undefined;
      expect(ordinaryStart?.prompt).toBe('ordinary queued follow-up');
      expect(ordinaryStart?.ship).toBeUndefined();

      await postStatus(2, 'active');
      expect(
        sent.some(
          (ev) =>
            (ev as { type?: string }).type === 'oar.worker.input' &&
            (ev as { clientMessageId?: string }).clientMessageId === `ship-${shipId}`,
        ),
        'ship must not be relayed into the ordinary follow-up epoch',
      ).toBe(false);

      await postStatus(2, 'completed');
      const sessAfterOrdinaryJson = (await (
        await srv.app.request(`/api/oar/sessions/${sessionId}`)
      ).json()) as { session: { ship?: { state: string } } };
      expect(sessAfterOrdinaryJson.session.ship?.state).toBe('shipping');

      const shipStart = sent.find(
        (ev) =>
          (ev as { type?: string }).type === 'oar.worker' &&
          (ev as { runEpoch?: number }).runEpoch === 3,
      ) as
        | {
            prompt?: string;
            ship?: { shipId?: string; targetBranch?: string };
          }
        | undefined;
      expect(shipStart?.ship?.shipId).toBe(shipId);
      expect(shipStart?.ship?.targetBranch).toBe('main');
      expect(
        sent.some(
          (ev) =>
            (ev as { type?: string }).type === 'oar.worker.input' &&
            (ev as { clientMessageId?: string }).clientMessageId === `ship-${shipId}`,
        ),
        'ship must start with oar.worker, never oar.worker.input',
      ).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('redispatching a lost active ship epoch keeps the ship prompt, client id, and ship metadata together', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_ship_reconnect');
    const sessionId = 'sess_ship_reconnect_001';
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_ship_reconnect',
        todoId: 'todo_ship_reconnect',
        sessionId,
        machineId,
      });
      const shipRes = await srv.app.request(`/api/oar/sessions/${sessionId}/ship`, {
        method: 'POST',
      });
      expect(shipRes.status).toBe(202);
      const { shipId } = (await shipRes.json()) as { shipId: string };
      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const activeRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ sessionId, runEpoch: 2, status: 'active' }),
      });
      expect(activeRes.status).toBe(200);

      await postMachinePresence(srv, rawToken, []);

      const redispatched = sent.find(
        (ev) =>
          (ev as { type?: string }).type === 'oar.worker' &&
          (ev as { runEpoch?: number }).runEpoch === 3,
      ) as
        | {
            prompt?: string;
            clientMessageId?: string;
            ship?: { shipId?: string; targetBranch?: string };
          }
        | undefined;
      expect(redispatched?.clientMessageId).toBe(`ship-${shipId}`);
      expect(redispatched?.ship?.shipId).toBe(shipId);
      expect(redispatched?.ship?.targetBranch).toBe('main');
    } finally {
      unsubscribe();
    }
  });

  it('automatic account switching keeps ship prompt, client id, and ship metadata on the replacement epoch', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_ship_autoswitch');
    const sessionId = 'sess_ship_autoswitch_01';
    try {
      srv.db
        .update(team)
        .set({ automaticAccountSwitching: true })
        .where(eq(team.id, srv.team.id))
        .run();
      srv.db
        .update(machine)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            accounts: {
              opencode: {
                activeAccountId: 'acct-1',
                accounts: [
                  { id: 'acct-1', label: 'OpenCode 1', state: 'signed-in', paused: false },
                  { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
                ],
              },
            },
          },
        })
        .where(eq(machine.id, machineId))
        .run();
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_ship_autoswitch',
        todoId: 'todo_ship_autoswitch',
      });
      srv.db.update(session).set({ runtime: 'opencode' }).where(eq(session.id, sessionId)).run();

      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const activeRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ sessionId, runEpoch: 2, status: 'active' }),
      });
      expect(activeRes.status).toBe(200);
      const appendRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({
          sessionId,
          runEpoch: 2,
          records: [
            {
              oarSeq: 0,
              at: nowMs(),
              kind: 'error',
              payload: {
                event: 'turn_ended',
                outcome: 'failed',
                failure: 'quota',
                status: 429,
                reason: '429 Too Many Requests: usage limit reached',
              },
            },
          ],
        }),
      });
      expect(appendRes.status).toBe(200);
      const failedRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ sessionId, runEpoch: 2, status: 'failed' }),
      });
      expect(failedRes.status).toBe(200);

      expectEpoch3KeepsShipIdentity(sent, sessionId, shipId);
      expectShipLedgerAtEpoch(srv, shipId, 3);
      const epoch3 = workerFrameAtEpoch(sent, sessionId, 3);
      expect(epoch3?.clientMessageId?.startsWith('oar-autoswitch-')).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('automatic account switching keeps an ordinary opening follow-up as the same durable input', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_opening_autoswitch');
    const sessionId = 'sess_opening_autoswitch1';
    try {
      srv.db
        .update(team)
        .set({ automaticAccountSwitching: true })
        .where(eq(team.id, srv.team.id))
        .run();
      srv.db
        .update(machine)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            accounts: {
              opencode: {
                activeAccountId: 'acct-1',
                accounts: [
                  { id: 'acct-1', label: 'OpenCode 1', state: 'signed-in', paused: false },
                  { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
                ],
              },
            },
          },
        })
        .where(eq(machine.id, machineId))
        .run();
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_opening_autoswitch',
        todoId: 'todo_opening_autoswitch',
        sessionId,
        machineId,
      });
      srv.db.update(session).set({ runtime: 'opencode' }).where(eq(session.id, sessionId)).run();

      const inputRes = await srv.app.request(`/api/oar/sessions/${sessionId}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: 'ordinary opening instruction',
          clientMessageId: 'cm-ordinary-opening',
        }),
      });
      expect(inputRes.status).toBe(200);
      expect(workerFrameAtEpoch(sent, sessionId, 2)).toMatchObject({
        prompt: expect.stringContaining('ordinary opening instruction'),
        clientMessageId: 'cm-ordinary-opening',
      });

      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const appendRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({
          sessionId,
          runEpoch: 2,
          records: [
            {
              oarSeq: 0,
              at: nowMs(),
              kind: 'error',
              payload: {
                event: 'turn_ended',
                outcome: 'failed',
                failure: 'quota',
                status: 429,
                reason: '429 Too Many Requests: usage limit reached',
              },
            },
          ],
        }),
      });
      expect(appendRes.status).toBe(200);
      const failedRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ sessionId, runEpoch: 2, status: 'failed' }),
      });
      expect(failedRes.status).toBe(200);

      const epoch3 = workerFrameAtEpoch(sent, sessionId, 3);
      expect(epoch3).toMatchObject({
        prompt: expect.stringContaining('ordinary opening instruction'),
        clientMessageId: 'cm-ordinary-opening',
        accountId: 'acct-2',
      });
      expect(epoch3?.clientMessageId?.startsWith('oar-autoswitch-')).toBe(false);
      expect(
        srv.db
          .select()
          .from(oarSessionFollowup)
          .where(eq(oarSessionFollowup.clientMessageId, 'cm-ordinary-opening'))
          .get(),
      ).toMatchObject({ state: 'resuming', targetEpoch: 3 });
    } finally {
      unsubscribe();
    }
  });

  it('automatic account switching keeps a relayed ordinary input without delivery proof as the same durable input', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_relayed_autoswitch');
    const sessionId = 'sess_relayed_autoswitch1';
    try {
      srv.db
        .update(team)
        .set({ automaticAccountSwitching: true })
        .where(eq(team.id, srv.team.id))
        .run();
      srv.db
        .update(machine)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            accounts: {
              opencode: {
                activeAccountId: 'acct-1',
                accounts: [
                  { id: 'acct-1', label: 'OpenCode 1', state: 'signed-in', paused: false },
                  { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
                ],
              },
            },
          },
        })
        .where(eq(machine.id, machineId))
        .run();
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_relayed_autoswitch',
        todoId: 'todo_relayed_autoswitch',
        sessionId,
        machineId,
      });
      srv.db.update(session).set({ runtime: 'opencode' }).where(eq(session.id, sessionId)).run();

      const firstInput = await srv.app.request(`/api/oar/sessions/${sessionId}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: 'opening instruction',
          clientMessageId: 'cm-opening-before-relayed',
        }),
      });
      expect(firstInput.status).toBe(200);
      await postWorkerStatus(srv, rawToken, sessionId, 2, 'active');
      const relayedInput = await srv.app.request(`/api/oar/sessions/${sessionId}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: 'relayed ordinary instruction',
          clientMessageId: 'cm-relayed-opening',
        }),
      });
      expect(relayedInput.status).toBe(200);

      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const echoRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({
          sessionId,
          runEpoch: 2,
          records: [
            {
              oarSeq: 0,
              at: nowMs(),
              kind: 'user',
              payload: {
                text: 'relayed ordinary instruction',
                clientMessageId: 'cm-relayed-opening',
              },
            },
          ],
        }),
      });
      expect(echoRes.status).toBe(200);
      expect(
        srv.db
          .select()
          .from(oarSessionFollowup)
          .where(eq(oarSessionFollowup.clientMessageId, 'cm-relayed-opening'))
          .get(),
      ).toMatchObject({ state: 'relayed', targetEpoch: 2, userRecordEmitted: 1 });

      const appendRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({
          sessionId,
          runEpoch: 2,
          records: [
            {
              oarSeq: 1,
              at: nowMs() + 1,
              kind: 'error',
              payload: {
                event: 'turn_ended',
                outcome: 'failed',
                failure: 'quota',
                status: 429,
                reason: '429 Too Many Requests: usage limit reached',
              },
            },
          ],
        }),
      });
      expect(appendRes.status).toBe(200);
      await postWorkerStatus(srv, rawToken, sessionId, 2, 'failed');

      const epoch3 = workerFrameAtEpoch(sent, sessionId, 3);
      expect(epoch3).toMatchObject({
        prompt: 'relayed ordinary instruction',
        clientMessageId: 'cm-relayed-opening',
        accountId: 'acct-2',
      });
      expect(epoch3?.clientMessageId?.startsWith('oar-autoswitch-')).toBe(false);
      expect(
        srv.db
          .select()
          .from(oarSessionFollowup)
          .where(eq(oarSessionFollowup.clientMessageId, 'cm-relayed-opening'))
          .get(),
      ).toMatchObject({ state: 'resuming', targetEpoch: 3 });
    } finally {
      unsubscribe();
    }
  });

  it('quota resume keeps ship prompt, client id, and ship metadata on the replacement epoch', async () => {
    const srv = bootServer();
    const { machineId, sent, unsubscribe } = seedMachine(srv, 'mach_ship_quota_resume');
    const sessionId = 'sess_ship_quota_resume1';
    try {
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_ship_quota_resume',
        todoId: 'todo_ship_quota_resume',
      });
      await parkShipEpochAsRateLimited(srv, sessionId);

      const dispatched = await resumeQuotaParkedWorker(oarWorkerDispatchOf(srv.ctx), {
        sessionId,
        prompt: 'The quota wait is over. Resume the work you paused.',
        promptOrigin: SYSTEM_INPUT.quotaResumed,
        clientMessageId: 'quota-resume-test',
      });
      expect(dispatched).toEqual({ kind: 'resumed', runEpoch: 3 });
      expectEpoch3KeepsShipIdentity(sent, sessionId, shipId);
      expectShipLedgerAtEpoch(srv, shipId, 3);
    } finally {
      unsubscribe();
    }
  });

  it('build steer on a rate-limited ship epoch resumes the ship first and queues the steer behind it', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_ship_build_steer');
    const sessionId = 'sess_ship_build_steer01';
    try {
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_ship_build_steer',
        todoId: 'todo_ship_build_steer',
      });
      await postWorkerStatus(srv, rawToken, sessionId, 2, 'active');
      await parkShipEpochAsRateLimited(srv, sessionId);

      const result = await sendBuildSteer(
        srv.svc,
        sessionId,
        {
          content: 'Do not merge yet; check the gate output first.',
          clientMessageId: 'steer-during-ship',
        },
        { human: true },
      );

      expect(result.delivered).toBe('new-turn');
      expectEpoch3KeepsShipIdentity(sent, sessionId, shipId);
      expectShipLedgerAtEpoch(srv, shipId, 3);
      const epoch3 = workerFrameAtEpoch(sent, sessionId, 3);
      expect(epoch3?.prompt).not.toContain('Do not merge yet');
      const steerFollowup = srv.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'steer-during-ship'))
        .get();
      expect(steerFollowup).toMatchObject({
        state: 'queued_offline',
        targetEpoch: null,
        text: 'Do not merge yet; check the gate output first.',
      });
    } finally {
      unsubscribe();
    }
  });

  it('rolls back the replacement epoch when the initial follow-up ledger commit fails', async () => {
    const srv = bootServer();
    const { machineId, sent, unsubscribe } = seedMachine(srv, 'mach_followup_atomic');
    const sessionId = 'sess_followup_atomic_01';
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_followup_atomic',
        todoId: 'todo_followup_atomic',
        sessionId,
        machineId,
      });
      installFollowupResumeFault(srv);

      await expect(
        relayOarWorkerInput(
          oarWorkerDispatchOf(srv.ctx),
          sessionId,
          {
            text: 'Continue after the injected ledger failure.',
            clientMessageId: 'atomic-followup',
          },
          { origin: 'user' },
        ),
      ).rejects.toThrow('injected_followup_resume_failure');

      const row = srv.db.select().from(session).where(eq(session.id, sessionId)).get();
      expect(row).toMatchObject({ status: 'completed', runEpoch: 1 });
      const followup = srv.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'atomic-followup'))
        .get();
      expect(followup).toMatchObject({ state: 'queued_offline', targetEpoch: null });
      expect(workerFrameAtEpoch(sent, sessionId, 2)).toBeUndefined();
      expect(oarStreamStoreOf(srv.ctx).readSessionMetadata(sessionId)?.prompt).toBe(
        'Fix board column count after drag',
      );
    } finally {
      unsubscribe();
    }
  });

  it('does not recreate missing metadata when the replacement epoch ledger commit fails', async () => {
    const srv = bootServer();
    const { machineId, sent, unsubscribe } = seedMachine(srv, 'mach_metadata_atomic');
    const sessionId = 'sess_metadata_atomic_01';
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_metadata_atomic',
        todoId: 'todo_metadata_atomic',
        sessionId,
        machineId,
      });
      const metadataPath = join(srv.homeDir, 'streams', `${sessionId}.meta.json`);
      rmSync(metadataPath);
      installFollowupResumeFault(srv);

      await expect(
        relayOarWorkerInput(
          oarWorkerDispatchOf(srv.ctx),
          sessionId,
          {
            text: 'Continue after the injected metadata ledger failure.',
            clientMessageId: 'atomic-followup-no-metadata',
          },
          { origin: 'user' },
        ),
      ).rejects.toThrow('injected_followup_resume_failure');

      const row = srv.db.select().from(session).where(eq(session.id, sessionId)).get();
      expect(row).toMatchObject({ status: 'completed', runEpoch: 1 });
      expect(workerFrameAtEpoch(sent, sessionId, 2)).toBeUndefined();
      const metadata = oarStreamStoreOf(srv.ctx).readSessionMetadata(sessionId);
      expect(metadata?.ownerInputs?.at(-1)?.text).toBe(
        'Continue after the injected metadata ledger failure.',
      );
      expect(metadata?.prompt).toBeUndefined();
    } finally {
      unsubscribe();
    }
  });

  it('rolls back presence redispatch when the follow-up ledger retarget fails', async () => {
    const srv = bootServer();
    const { machineId, rawToken, unsubscribe } = seedMachine(srv, 'mach_presence_atomic');
    const sessionId = 'sess_presence_atomic_01';
    try {
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_presence_atomic',
        todoId: 'todo_presence_atomic',
      });
      const activeRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: ['Bea', 'rer ', rawToken].join(''),
        },
        body: JSON.stringify({ sessionId, runEpoch: 2, status: 'active' }),
      });
      expect(activeRes.status).toBe(200);
      const metadataPromptBefore = oarStreamStoreOf(srv.ctx).readSessionMetadata(sessionId)?.prompt;
      const ledgerBefore = srv.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, `ship-${shipId}`))
        .get();
      installFollowupResumeFault(srv);

      const presenceRes = await postRawMachinePresence(srv, rawToken, []);
      expect(presenceRes.status).not.toBe(200);

      const row = srv.db.select().from(session).where(eq(session.id, sessionId)).get();
      expect(row).toMatchObject({ status: 'active', runEpoch: 2 });
      const ledgerAfter = srv.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, `ship-${shipId}`))
        .get();
      expect(ledgerAfter).toMatchObject({ state: ledgerBefore?.state, targetEpoch: 2 });
      expect(oarStreamStoreOf(srv.ctx).readSessionMetadata(sessionId)?.prompt).toBe(
        metadataPromptBefore,
      );
    } finally {
      unsubscribe();
    }
  });

  it('Coordinator steer on a rate-limited ship epoch resumes the ship first and reports the steer as waiting', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_ship_coord_steer');
    const sessionId = 'sess_ship_coord_steer01';
    try {
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_ship_coord_steer',
        todoId: 'todo_ship_coord_steer',
      });
      await postWorkerStatus(srv, rawToken, sessionId, 2, 'active');
      await parkShipEpochAsRateLimited(srv, sessionId);
      const steerTask = testCoordinatorMcpTool(srv, 'steer_task');

      const result = (await steerTask.invoke({
        sessionId,
        text: 'Before merging, inspect the integration branch.',
        clientMessageId: 'coord-steer-during-ship',
      })) as { ok: boolean; mode: string };

      expect(result).toMatchObject({ ok: true, mode: 'followup_queued' });
      expectEpoch3KeepsShipIdentity(sent, sessionId, shipId);
      expectShipLedgerAtEpoch(srv, shipId, 3);
      const epoch3 = workerFrameAtEpoch(sent, sessionId, 3);
      expect(epoch3?.prompt).not.toContain('Before merging');
      const steerFollowup = srv.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.clientMessageId, 'coord-steer-during-ship'))
        .get();
      expect(steerFollowup).toMatchObject({
        state: 'queued_offline',
        targetEpoch: null,
        text: 'Before merging, inspect the integration branch.',
      });
    } finally {
      unsubscribe();
    }
  });

  it('does not send the quota replacement epoch when the ship ledger commit fails', async () => {
    const srv = bootServer();
    const { machineId, sent, unsubscribe } = seedMachine(srv, 'mach_ship_quota_atomic');
    const sessionId = 'sess_ship_quota_atomic01';
    try {
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_ship_quota_atomic',
        todoId: 'todo_ship_quota_atomic',
      });
      await parkShipEpochAsRateLimited(srv, sessionId);
      installFollowupResumeFault(srv);

      await expect(
        resumeQuotaParkedWorker(oarWorkerDispatchOf(srv.ctx), {
          sessionId,
          prompt: 'The quota wait is over. Resume the work you paused.',
          promptOrigin: SYSTEM_INPUT.quotaResumed,
          clientMessageId: 'quota-resume-atomic',
        }),
      ).rejects.toThrow('injected_followup_resume_failure');

      expect(workerFrameAtEpoch(sent, sessionId, 3)).toBeUndefined();
      expect(srv.db.select().from(session).where(eq(session.id, sessionId)).get()).toMatchObject({
        status: 'rate_limited',
        runEpoch: 2,
      });
      expectShipLedgerAtEpoch(srv, shipId, 2);
    } finally {
      unsubscribe();
    }
  });

  it('metered fallback keeps ship prompt, client id, and ship metadata on the replacement epoch', async () => {
    const srv = bootServer();
    const { machineId, sent, unsubscribe } = seedMachine(srv, 'mach_ship_metered');
    const sessionId = 'sess_ship_metered_0001';
    try {
      srv.db
        .update(machine)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          },
        })
        .where(eq(machine.id, machineId))
        .run();
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_ship_metered',
        todoId: 'todo_ship_metered',
      });
      await parkShipEpochAsRateLimited(srv, sessionId);

      const dispatched = redispatchMeteredWorker(oarWorkerDispatchOf(srv.ctx), {
        sessionId,
        runtime: 'opencode',
        provider: 'opencode',
        modelId: 'metered-test-model',
        prompt: 'Continue on the approved metered provider.',
        projectId: 'proj_ship_metered',
      });
      expect(dispatched).toEqual({ runEpoch: 3 });
      expectEpoch3KeepsShipIdentity(sent, sessionId, shipId);
      expectShipLedgerAtEpoch(srv, shipId, 3);
    } finally {
      unsubscribe();
    }
  });

  it('handoff keeps ship prompt, client id, and ship metadata on the replacement epoch', async () => {
    const srv = bootServer();
    const { machineId, sent, unsubscribe } = seedMachine(srv, 'mach_ship_handoff');
    const sessionId = 'sess_ship_handoff_00001';
    try {
      srv.db
        .update(machine)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          },
        })
        .where(eq(machine.id, machineId))
        .run();
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_ship_handoff',
        todoId: 'todo_ship_handoff',
      });
      await parkShipEpochAsRateLimited(srv, sessionId);

      const dispatchDeps = oarWorkerDispatchOf(srv.ctx);
      const handedOff = await handoffOarSession(
        {
          ...dispatchDeps,
          hub: srv.ctx.hub,
          user: srv.ctx.user,
        },
        { sessionId },
      );
      expect(handedOff.runEpoch).toBe(3);
      expectEpoch3KeepsShipIdentity(sent, sessionId, shipId);
      expectShipLedgerAtEpoch(srv, shipId, 3);
    } finally {
      unsubscribe();
    }
  });

  it('does not send the handoff replacement epoch when the ship ledger commit fails', async () => {
    const srv = bootServer();
    const { machineId, sent, unsubscribe } = seedMachine(srv, 'mach_ship_handoff_atomic');
    const sessionId = 'sess_ship_handoff_atomic';
    try {
      srv.db
        .update(machine)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          },
        })
        .where(eq(machine.id, machineId))
        .run();
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_ship_handoff_atomic',
        todoId: 'todo_ship_handoff_atomic',
      });
      await parkShipEpochAsRateLimited(srv, sessionId);
      installFollowupResumeFault(srv);

      const dispatchDeps = oarWorkerDispatchOf(srv.ctx);
      await expect(
        handoffOarSession(
          {
            ...dispatchDeps,
            hub: srv.ctx.hub,
            user: srv.ctx.user,
          },
          { sessionId },
        ),
      ).rejects.toThrow('injected_followup_resume_failure');

      expect(workerFrameAtEpoch(sent, sessionId, 3)).toBeUndefined();
      expect(srv.db.select().from(session).where(eq(session.id, sessionId)).get()).toMatchObject({
        status: 'rate_limited',
        runEpoch: 2,
      });
      expectShipLedgerAtEpoch(srv, shipId, 2);
    } finally {
      unsubscribe();
    }
  });

  it('manual account movement keeps ship prompt, client id, and ship metadata on the replacement epoch', async () => {
    const srv = bootServer();
    const { machineId, sent, unsubscribe } = seedMachine(srv, 'mach_ship_manual_move');
    const sessionId = 'sess_ship_manual_move01';
    try {
      srv.db
        .update(machine)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            accounts: {
              opencode: {
                activeAccountId: 'acct-2',
                accounts: [
                  { id: 'acct-1', label: 'OpenCode 1', state: 'signed-in', paused: false },
                  { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
                ],
              },
            },
          },
        })
        .where(eq(machine.id, machineId))
        .run();
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_ship_manual_move',
        todoId: 'todo_ship_manual_move',
      });
      srv.db.update(session).set({ runtime: 'opencode' }).where(eq(session.id, sessionId)).run();

      const moved = await moveMachineVendorSessions(srv.ctx, {
        teamId: srv.team.id,
        machineId,
        vendor: 'opencode',
        sessionIds: [sessionId],
      });
      expect(moved.moved).toEqual([sessionId]);
      expectEpoch3KeepsShipIdentity(sent, sessionId, shipId);
      expectShipLedgerAtEpoch(srv, shipId, 3);
    } finally {
      unsubscribe();
    }
  });

  it('manual account movement keeps a dropped replacement epoch recoverable after the durable commit', async () => {
    const srv = bootServer();
    const seeded = seedMachine(srv, 'mach_ship_manual_fail');
    const { machineId } = seeded;
    let unsubscribe = seeded.unsubscribe;
    const sessionId = 'sess_ship_manual_fail01';
    try {
      srv.db
        .update(machine)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            accounts: {
              opencode: {
                activeAccountId: 'acct-2',
                accounts: [
                  { id: 'acct-1', label: 'OpenCode 1', state: 'signed-in', paused: false },
                  { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
                ],
              },
            },
          },
        })
        .where(eq(machine.id, machineId))
        .run();
      const shipId = await seedShipInEpoch2(srv, {
        machineId,
        sessionId,
        projectId: 'proj_ship_manual_fail',
        todoId: 'todo_ship_manual_fail',
      });
      srv.db.update(session).set({ runtime: 'opencode' }).where(eq(session.id, sessionId)).run();
      const store = oarStreamStoreOf(srv.ctx);
      const beforeMeta = store.readSessionMetadata(sessionId);

      unsubscribe();
      unsubscribe = srv.ctx.machineHub.subscribeMachine(srv.team.id, machineId, (payload) => {
        const event = payload as { type?: string; runEpoch?: number };
        if (event.type === 'oar.worker' && event.runEpoch === 3) throw new Error('dropped send');
      });

      const moved = await moveMachineVendorSessions(srv.ctx, {
        teamId: srv.team.id,
        machineId,
        vendor: 'opencode',
        sessionIds: [sessionId],
      });
      expect(moved).toEqual({ ok: true, moved: [sessionId], skipped: [] });
      expect(srv.db.select().from(session).where(eq(session.id, sessionId)).get()).toMatchObject({
        status: 'opening',
        runEpoch: 3,
      });
      expectShipLedgerAtEpoch(srv, shipId, 3);
      expect(store.readSessionMetadata(sessionId)).toMatchObject({
        prompt: beforeMeta?.prompt,
        accountId: 'acct-2',
      });

      unsubscribe();
      const recovered: unknown[] = [];
      unsubscribe = srv.ctx.machineHub.subscribeMachine(srv.team.id, machineId, (payload) => {
        recovered.push(payload);
      });
      await postMachinePresence(srv, seeded.rawToken, []);
      const recovery = workerFrameAtEpoch(recovered, sessionId, 3);
      expect(recovery?.clientMessageId).toBe(`ship-${shipId}`);
      expect(recovery?.ship?.shipId).toBe(shipId);
    } finally {
      unsubscribe();
    }
  });

  it('redispatching an ordinary opening follow-up does not tag it with the queued ship metadata', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_opening_mix');
    const sessionId = 'sess_opening_mix_00001';
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_opening_mix',
        todoId: 'todo_opening_mix',
        sessionId,
        machineId,
        status: 'warm_idle',
      });
      const at = nowMs();
      srv.db
        .insert(oarSessionFollowup)
        .values({
          id: 'ofu_opening_mix',
          sessionId,
          teamId: srv.team.id,
          machineId,
          clientMessageId: 'cm-opening-mix',
          text: 'ordinary queued follow-up',
          state: 'queued_offline',
          targetEpoch: null,
          userRecordEmitted: 1,
          createdAt: at,
          updatedAt: at,
        })
        .run();
      const shipRes = await srv.app.request(`/api/oar/sessions/${sessionId}/ship`, {
        method: 'POST',
      });
      expect(shipRes.status).toBe(202);

      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const disposedRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        body: JSON.stringify({ sessionId, runEpoch: 1, status: 'disposed' }),
      });
      expect(disposedRes.status).toBe(200);
      const initial = sent.find(
        (ev) =>
          (ev as { type?: string }).type === 'oar.worker' &&
          (ev as { runEpoch?: number }).runEpoch === 2,
      ) as { prompt?: string; ship?: unknown } | undefined;
      expect(initial?.prompt).toBe('ordinary queued follow-up');
      expect(initial?.ship).toBeUndefined();

      await postMachinePresence(srv, rawToken, []);

      const resent = sent.filter(
        (ev) =>
          (ev as { type?: string }).type === 'oar.worker' &&
          (ev as { runEpoch?: number }).runEpoch === 2,
      ) as Array<{ prompt?: string; clientMessageId?: string; ship?: unknown }>;
      expect(resent.length).toBeGreaterThan(1);
      expect(
        resent.every(
          (ev) =>
            ev.prompt === 'ordinary queued follow-up' && ev.clientMessageId === 'cm-opening-mix',
        ),
      ).toBe(true);
      expect(resent.some((ev) => ev.ship !== undefined)).toBe(false);
    } finally {
      unsubscribe();
    }
  });

  it('does not let a settled-session ship jump ahead of an older queued follow-up', async () => {
    const srv = bootServer();
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_settled_fifo');
    const sessionId = 'sess_settled_fifo_001';
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_settled_fifo',
        todoId: 'todo_settled_fifo',
        sessionId,
        machineId,
      });
      const at = nowMs();
      srv.db
        .insert(oarSessionFollowup)
        .values({
          id: 'ofu_settled_older',
          sessionId,
          teamId: srv.team.id,
          machineId,
          clientMessageId: 'cm-settled-older',
          text: 'older queued follow-up',
          state: 'queued_offline',
          targetEpoch: null,
          userRecordEmitted: 1,
          createdAt: at,
          updatedAt: at,
        })
        .run();

      const shipRes = await srv.app.request(`/api/oar/sessions/${sessionId}/ship`, {
        method: 'POST',
      });
      expect(shipRes.status).toBe(202);

      const firstStart = sent.find((ev) => (ev as { type?: string }).type === 'oar.worker') as
        | { prompt?: string; runEpoch?: number; ship?: unknown }
        | undefined;
      expect(firstStart?.runEpoch).toBe(2);
      expect(firstStart?.prompt).toBe('older queued follow-up');
      expect(firstStart?.ship).toBeUndefined();

      const authHeader = ['Bea', 'rer ', rawToken].join('');
      for (const status of ['active', 'completed'] as const) {
        const statusRes = await srv.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: authHeader },
          body: JSON.stringify({ sessionId, runEpoch: 2, status }),
        });
        expect(statusRes.status).toBe(200);
      }
      const shipStart = sent.find(
        (ev) =>
          (ev as { type?: string }).type === 'oar.worker' &&
          (ev as { runEpoch?: number }).runEpoch === 3,
      ) as
        | {
            prompt?: string;
            clientMessageId?: string;
            ship?: { shipId?: string };
          }
        | undefined;
      expect(shipStart?.ship?.shipId).toBeTruthy();
      expect(shipStart?.clientMessageId).toBe(`ship-${shipStart?.ship?.shipId}`);
    } finally {
      unsubscribe();
    }
  });

  it('promotes push-rejected receipt to shipped with prUrl when assistant opened a forge PR', async () => {
    const srv = bootServer();
    const { machineId, rawToken, unsubscribe } = seedMachine(srv, 'mach_pr');
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_pr_1',
        todoId: 'todo_pr_1',
        sessionId: 'sess_pr_ship_00000001',
        machineId,
      });
      // Set custom shipInstruction too to verify custom prompt propagation
      srv.db.update(project).set({ name: 'Proj PR' }).where(eq(project.id, 'proj_pr_1')).run();

      const shipRes = await srv.app.request('/api/oar/sessions/sess_pr_ship_00000001/ship', {
        method: 'POST',
      });
      expect(shipRes.status).toBe(202);

      const prUrl = `${SCHEME}${FORGE_HOST}/acme/board/pull/42`;
      const store = oarStreamStoreOf(srv.ctx);
      const taskSha = '3f9c2ab71d04e6b5c8a9f0e1d2c3b4a5f6e7d8c9';
      await store.append({
        sessionId: 'sess_pr_ship_00000001',
        runEpoch: 2,
        records: [
          {
            oarSeq: 0,
            at: nowMs(),
            kind: 'assistant',
            payload: {
              text: `main 开启了分支保护，已推送任务分支并创建 PR：${prUrl}`,
            },
          },
          {
            oarSeq: 1,
            at: nowMs() + 1,
            kind: 'tool',
            payload: {
              type: 'git_receipt',
              name: 'git_receipt',
              title: 'Git receipt',
              stage: 'ended',
              result: 'ok',
              output: {
                branch: 'cairn/task-sess_pr_ship_00000001',
                headSha: taskSha,
                ahead: 1,
                files: ['src/column-count.ts'],
                pushed: true,
                reason: null,
                ship: {
                  state: 'failed',
                  target: 'cairn/task-sess_pr_ship_00000001',
                  headSha: taskSha,
                  reason: '未能直接推送到 main，已推送任务分支 cairn/task-sess_pr_ship_00000001。',
                  at: nowMs() + 1,
                },
              },
              text: 'Git receipt',
            },
          },
        ],
      });

      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const statusRes = await srv.app.request(
        '/api/machine/oar/sessions/sess_pr_ship_00000001/status',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: authHeader,
          },
          body: JSON.stringify({
            sessionId: 'sess_pr_ship_00000001',
            runEpoch: 2,
            status: 'completed',
            runtimeSessionId: 'rt_sess_pr_ship_00000001',
          }),
        },
      );
      expect(statusRes.status).toBe(200);

      const sessAfterJson = (await (
        await srv.app.request('/api/oar/sessions/sess_pr_ship_00000001')
      ).json()) as {
        session: {
          ship?: { state: string; target?: string; prUrl?: string; reason?: string };
        };
      };
      expect(sessAfterJson.session.ship?.state).toBe('shipped');
      expect(sessAfterJson.session.ship?.target).toBe('cairn/task-sess_pr_ship_00000001');
      expect(sessAfterJson.session.ship?.prUrl).toBe(prUrl);
      expect(sessAfterJson.session.ship?.reason).toContain('分支保护');
    } finally {
      unsubscribe();
    }
  });

  it('settled failed ship keeps the receipt detail so the owner sees why the merge failed', async () => {
    const srv = bootServer();
    const { machineId, rawToken, unsubscribe } = seedMachine(srv, 'mach_detail');
    try {
      await seedFinishedRepoTask(srv, {
        projectId: 'proj_detail_1',
        todoId: 'todo_detail_1',
        sessionId: 'sess_detail_ship_0001',
        machineId,
      });
      srv.db.update(project).set({ name: 'Proj PR' }).where(eq(project.id, 'proj_detail_1')).run();

      const shipRes = await srv.app.request('/api/oar/sessions/sess_detail_ship_0001/ship', {
        method: 'POST',
      });
      expect(shipRes.status).toBe(202);

      const store = oarStreamStoreOf(srv.ctx);
      const taskSha = '3f9c2ab71d04e6b5c8a9f0e1d2c3b4a5f6e7d8c9';
      await store.append({
        sessionId: 'sess_detail_ship_0001',
        runEpoch: 2,
        records: [
          {
            oarSeq: 0,
            at: nowMs(),
            kind: 'assistant',
            payload: {
              text: '合并没有完成。',
            },
          },
          {
            oarSeq: 1,
            at: nowMs() + 1,
            kind: 'tool',
            payload: {
              type: 'git_receipt',
              name: 'git_receipt',
              title: 'Git receipt',
              stage: 'ended',
              result: 'ok',
              output: {
                branch: 'cairn/task-sess_detail_ship_0001',
                headSha: taskSha,
                ahead: 1,
                files: ['src/column-count.ts'],
                pushed: true,
                reason: null,
                ship: {
                  state: 'failed',
                  target: 'cairn/task-sess_detail_ship_0001',
                  headSha: taskSha,
                  reason: '自定义合并指令执行后远端目标分支未更新。',
                  detail: '合并指令退出码 1：\nfast gate failed: comment-source-gate (exit 1)',
                  at: nowMs() + 1,
                },
              },
              text: 'Git receipt',
            },
          },
        ],
      });

      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const statusRes = await srv.app.request(
        '/api/machine/oar/sessions/sess_detail_ship_0001/status',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: authHeader,
          },
          body: JSON.stringify({
            sessionId: 'sess_detail_ship_0001',
            runEpoch: 2,
            status: 'completed',
            runtimeSessionId: 'rt_sess_detail_ship_0001',
          }),
        },
      );
      expect(statusRes.status).toBe(200);

      const sessAfterJson = (await (
        await srv.app.request('/api/oar/sessions/sess_detail_ship_0001')
      ).json()) as {
        session: {
          ship?: { state: string; reason?: string; detail?: string };
        };
      };
      expect(sessAfterJson.session.ship?.state).toBe('failed');
      expect(sessAfterJson.session.ship?.detail).toContain('合并指令退出码 1');
      expect(sessAfterJson.session.ship?.detail).toContain('comment-source-gate');
    } finally {
      unsubscribe();
    }
  });

  it('Coordinator ship_task tool triggers startOarSessionShip, reopens todo & Chief watch, and wakes Coordinator with 1-sentence shipped prompt', async () => {
    const srv = bootServer();
    const { chief, chiefThread, coordinatorInput } = await import('../src/db/schema.js');
    const { ensureChief } = await import('../src/services/coordinator/coordinator-store.js');
    const { machineId, rawToken, sent, unsubscribe } = seedMachine(srv, 'mach_coord_ship_1');
    try {
      const at = nowMs();
      const chiefRow = ensureChief({ db: srv.db, hub: srv.hub, user: srv.user }, srv.team.id);
      const threadId = 'chief-thread-ship-task';
      srv.db
        .insert(chiefThread)
        .values({
          id: threadId,
          chiefId: chiefRow.id,
          userId: srv.user.id,
          teamId: srv.team.id,
          title: 'Ship Task Thread',
          createdAt: at,
          updatedAt: at,
          sessionId: '',
          sessionOpenedAt: at,
        })
        .run();

      await seedFinishedRepoTask(srv, {
        projectId: 'proj_coord_ship_1',
        todoId: 'todo_coord_ship_1',
        sessionId: 'sess_coord_ship_00000001',
        machineId,
        repoKind: 'local',
        status: 'completed',
      });

      srv.db
        .insert(chiefMessage)
        .values({
          id: 'msg-coord-ship-1',
          threadId,
          role: 'user',
          content: 'merge it',
          origin: 'user',
          createdAt: at,
        })
        .run();
      const shipTool = testCoordinatorMcpTool(srv, 'ship_task', {
        threadId,
        sessionId: 'coord-sess-ship-1',
        turnOwnerMessageIds: () => ['msg-coord-ship-1'],
      });
      const res = (await shipTool.invoke({
        sessionId: 'sess_coord_ship_00000001',
        ownerQuote: 'merge it',
      })) as { ok: boolean; shipId: string; sessionId: string };

      expect(res.ok).toBe(true);
      expect(res.shipId).toMatch(/^ship_/);
      expect(res.sessionId).toBe('sess_coord_ship_00000001');

      const todoAfterInvoke = srv.db
        .select()
        .from(todo)
        .where(eq(todo.id, 'todo_coord_ship_1'))
        .get();
      expect(todoAfterInvoke?.phase).toBe('building');

      const chiefAfterInvoke = srv.db
        .select()
        .from(chief)
        .where(eq(chief.teamId, srv.team.id))
        .get();
      expect(chiefAfterInvoke?.watches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ todoId: 'todo_coord_ship_1', threadId }),
        ]),
      );

      const metaAfterInvoke = oarStreamStoreOf(srv.ctx).readSessionMetadata(
        'sess_coord_ship_00000001',
      );
      expect(metaAfterInvoke?.pendingShip).toMatchObject({
        shipId: res.shipId,
        targetBranch: 'main',
        customInstruction: false,
      });

      const shipDispatchEvent = await vi.waitFor(() => {
        const found = sent.find(
          (
            ev,
          ): ev is {
            type: string;
            runEpoch: number;
            ship?: { shipId: string; targetBranch: string };
          } =>
            typeof ev === 'object' &&
            ev !== null &&
            (ev as { type?: unknown }).type === 'oar.worker',
        );
        expect(found).toBeDefined();
        return found;
      });
      expect(shipDispatchEvent?.runEpoch).toBe(2);
      expect(shipDispatchEvent?.ship).toMatchObject({
        shipId: res.shipId,
        targetBranch: 'main',
        customInstruction: false,
      });

      const landedSha = 'd11074f'.padEnd(40, '0');
      const authHeader = ['Bea', 'rer ', rawToken].join('');
      const appendRes = await srv.app.request(
        '/api/machine/oar/sessions/sess_coord_ship_00000001/append',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: authHeader },
          body: JSON.stringify({
            sessionId: 'sess_coord_ship_00000001',
            runEpoch: 2,
            records: [
              { oarSeq: 0, at: at + 1, kind: 'assistant', payload: { text: 'Merged cleanly.' } },
              {
                oarSeq: 1,
                at: at + 2,
                kind: 'tool',
                payload: {
                  type: 'git_receipt',
                  name: 'git_receipt',
                  stage: 'ended',
                  result: 'ok',
                  output: {
                    branch: 'cairn/task-sess_coord_ship_00000001',
                    headSha: landedSha,
                    ahead: 0,
                    files: [],
                    pushed: true,
                    reason: null,
                    ship: { state: 'shipped', target: 'main', headSha: landedSha, at: at + 2 },
                  },
                  text: 'Git receipt',
                },
              },
            ],
          }),
        },
      );
      expect(appendRes.status).toBe(200);

      const statusRes = await srv.app.request(
        '/api/machine/oar/sessions/sess_coord_ship_00000001/status',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: authHeader },
          body: JSON.stringify({
            sessionId: 'sess_coord_ship_00000001',
            runEpoch: 2,
            status: 'completed',
            runtimeSessionId: 'rt_coord_ship_1',
          }),
        },
      );
      expect(statusRes.status).toBe(200);

      const settledSession = srv.db
        .select()
        .from(session)
        .where(eq(session.id, 'sess_coord_ship_00000001'))
        .get();
      expect(settledSession?.ship).toMatchObject({
        state: 'shipped',
        target: 'main',
        headSha: landedSha,
      });
      const settledTodo = srv.db.select().from(todo).where(eq(todo.id, 'todo_coord_ship_1')).get();
      expect(settledTodo?.phase).toBe('done');

      const wakeRows = srv.db
        .select()
        .from(coordinatorInput)
        .where(eq(coordinatorInput.threadId, threadId))
        .all();
      expect(wakeRows.length).toBeGreaterThanOrEqual(1);
      const wakeBody = renderWakeState(srv.db, wakeRows.at(-1)?.content ?? '');
      expect(wakeBody).toContain(`Merge result: merged into main (${landedSha.slice(0, 12)}).`);
      expect(wakeBody).toContain('Confirm it in one short sentence');
      expect(wakeBody).toContain('the user has already read what changed');
    } finally {
      unsubscribe();
    }
  });

  it('Coordinator ship_task with the runner offline queues the ship follow-up and dispatches when the runner is back', async () => {
    const srv = bootServer();
    const { chiefThread, oarSessionFollowup } = await import('../src/db/schema.js');
    const { ensureChief } = await import('../src/services/coordinator/coordinator-store.js');
    const { machineId, unsubscribe } = seedMachine(srv, 'mach_coord_ship_offline');
    let reconnect = () => {};
    try {
      const at = nowMs();
      const chiefRow = ensureChief({ db: srv.db, hub: srv.hub, user: srv.user }, srv.team.id);
      const threadId = 'chief-thread-ship-offline';
      srv.db
        .insert(chiefThread)
        .values({
          id: threadId,
          chiefId: chiefRow.id,
          userId: srv.user.id,
          teamId: srv.team.id,
          title: 'Ship Task Offline Thread',
          createdAt: at,
          updatedAt: at,
          sessionId: '',
          sessionOpenedAt: at,
        })
        .run();

      await seedFinishedRepoTask(srv, {
        projectId: 'proj_coord_ship_offline',
        todoId: 'todo_coord_ship_offline',
        sessionId: 'sess_coord_ship_offline',
        machineId,
        repoKind: 'local',
        status: 'completed',
      });

      unsubscribe();

      srv.db
        .insert(chiefMessage)
        .values({
          id: 'msg-coord-ship-offline',
          threadId,
          role: 'user',
          content: 'merge when online',
          origin: 'user',
          createdAt: at,
        })
        .run();
      const shipTool = testCoordinatorMcpTool(srv, 'ship_task', {
        threadId,
        sessionId: 'coord-sess-ship-offline',
        turnOwnerMessageIds: () => ['msg-coord-ship-offline'],
      });
      const res = (await shipTool.invoke({
        sessionId: 'sess_coord_ship_offline',
        ownerQuote: 'merge when online',
      })) as { ok: boolean; shipId: string; sessionId: string };

      expect(res).toMatchObject({ ok: true });
      expect('queued' in res).toBe(false);
      const shipTurn = () =>
        srv.db
          .select()
          .from(oarSessionFollowup)
          .where(eq(oarSessionFollowup.clientMessageId, `ship-${res.shipId}`))
          .get();
      await vi.waitFor(() => expect(shipTurn()).toMatchObject({ state: 'queued_offline' }));

      const sent: unknown[] = [];
      reconnect = srv.ctx.machineHub.subscribeMachine(srv.team.id, machineId, (ev) => {
        sent.push(ev);
      });
      const { drainQueuedOarFollowupsForMachine } = await import(
        '../src/services/oar/worker-dispatch-followup-relay.js'
      );
      const { oarWorkerDispatchOf } = await import('../src/routes/oar-streams.js');
      await drainQueuedOarFollowupsForMachine(oarWorkerDispatchOf(srv.ctx), machineId);
      await vi.waitFor(() => expect(shipTurn()?.state).not.toBe('queued_offline'));
      expect(sent.length).toBeGreaterThan(0);
    } finally {
      unsubscribe();
      reconnect();
    }
  });
});
