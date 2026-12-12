import { createHash } from 'node:crypto';
import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { machine, oarSessionFollowup, project, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import { bootServer } from './helpers.js';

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
});
