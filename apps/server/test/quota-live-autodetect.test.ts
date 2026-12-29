import { gitReceiptStreamPayload, type MachineCapabilities } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  project as projectTable,
  providerCredentialState,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { dispatchOarWorker } from '../src/services/oar/oar-worker-dispatch.js';
import {
  applyOarQuotaWait,
  quotaWaitForSession,
  sweepQuotaWaitSteps,
} from '../src/services/providers/quota-wait.js';
import { advanceMergeQueues, startOarSessionShip } from '../src/services/tasks/task-ship.js';
import { bootServer, insertMachine, machineHeaders, type TestServer } from './helpers.js';

const HOUR_MS = 60 * 60 * 1000;
const OWNER_TOKEN = 'owner-token-quota-live-autodetect';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function antigravityCaps(
  accountId: string,
  state: 'signed-in' | 'limited',
  opts: { limitedUntil?: number } = {},
): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    antigravity: { installed: true, authenticated: true },
    accounts: {
      antigravity: {
        activeAccountId: accountId,
        accounts: [
          state === 'signed-in'
            ? { id: accountId, label: 'Antigravity', state: 'signed-in', paused: false }
            : {
                id: accountId,
                label: 'Antigravity',
                state: 'limited',
                paused: false,
                limitedUntil: opts.limitedUntil ?? nowMs() + 66 * HOUR_MS,
              },
        ],
      },
    },
  };
}

function addRunner(
  s: TestServer,
  name: string,
  capabilities: MachineCapabilities,
  opts: { online?: boolean } = {},
) {
  const id = insertMachine(s, { name, kind: 'remote', capabilities });
  const token = `machine-token-${id}`;
  s.db
    .update(machineTable)
    .set({
      tokenHash: sha256Hex(token),
      acceptsAutoDispatch: true,
      online: opts.online ?? true,
    })
    .where(eq(machineTable.id, id))
    .run();
  const events: Array<Record<string, unknown>> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, id, (event) => {
      events.push(event as Record<string, unknown>);
    }),
  );
  return {
    id,
    token,
    events,
    workerEvents: () => events.filter((event) => event.type === 'oar.worker'),
  };
}

function insertGithubProject(s: TestServer, name = 'cairn'): string {
  const id = `proj-${Math.random().toString(36).slice(2, 10)}`;
  s.db
    .insert(projectTable)
    .values({
      id,
      name,
      teamId: s.team.id,
      repoKind: 'github',
      githubRepo: 'acme/cairn',
    })
    .run();
  return id;
}

function insertLocalProject(s: TestServer, name = 'cairn-local'): string {
  const id = `proj-${Math.random().toString(36).slice(2, 10)}`;
  s.db
    .insert(projectTable)
    .values({
      id,
      name,
      teamId: s.team.id,
      repoKind: 'local',
      localPath: '/tmp/cairn-local-queue-test',
    })
    .run();
  return id;
}

describe('live runner quota auto-detection and merge-queue needs_input sync', () => {
  test('unattributed team-wide antigravity usage_limit row never blocks eligible runner or Coordinator dispatch_task', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const projectId = insertGithubProject(s);
    const now = nowMs();

    addRunner(
      s,
      'tw-dev',
      antigravityCaps('acct-tw', 'limited', { limitedUntil: now + 66 * HOUR_MS }),
    );
    const macMini = addRunner(s, 'mac-mini', antigravityCaps('acct-mac', 'signed-in'));

    s.ctx.providerCredentialStateMachine.recordFailure({
      provider: 'antigravity',
      credentialFingerprint: `${s.team.id}:antigravity`,
      failure: 'quota',
      reason: 'usage limit reached',
      resetsAt: now + 66 * HOUR_MS,
    });

    const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'Fix coordinator check',
      projectId,
      routeOverrideModel: {
        provider: 'antigravity',
        modelId: 'gemini-helium',
        thinkingLevel: null,
      },
    });
    expect(dispatched.status).toBe('opening');
    expect(dispatched.machineId).toBe(macMini.id);

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.ctx.secretBox,
      hub: s.ctx.hub,
      convHub: s.ctx.convHub,
      user: s.user,
      teamId: s.team.id,
      sessionId: 'coord-session-1',
      threadId: 'chief-thread-1',
      attachmentsDir: s.ctx.attachmentsDir,
    });
    const dispatchTool = tools.find((tool) => tool.name === 'dispatch_task');
    expect(dispatchTool).toBeDefined();

    s.db
      .update(machineTable)
      .set({
        capabilities: antigravityCaps('acct-mac', 'limited', { limitedUntil: now + 5 * HOUR_MS }),
      })
      .where(eq(machineTable.id, macMini.id))
      .run();

    const parkedRes = (await dispatchTool?.invoke({
      title: 'Parked on initial dispatch',
      prompt: 'Wait for quota',
      projectId,
    })) as { ok?: boolean; workerSessionId?: string; status?: string };
    expect(parkedRes.workerSessionId).toBeDefined();
    expect(parkedRes.status).toBe('rate_limited');
    const wait = quotaWaitForSession({ db: s.db }, parkedRes.workerSessionId ?? '');
    expect(wait?.providerId).toBe('antigravity');
  });

  test('presence report and quota sweep heal poisoned team usage_limit row and unpark orphan rate_limited session', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const projectId = insertGithubProject(s);
    const now = nowMs();

    addRunner(
      s,
      'tw-dev',
      antigravityCaps('acct-tw', 'limited', { limitedUntil: now + 66 * HOUR_MS }),
    );
    const macMini = addRunner(s, 'mac-mini', antigravityCaps('acct-mac', 'signed-in'), {
      online: false,
    });

    const created = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
    });
    await oarStreamStoreOf(s.ctx).updateSessionStatus({
      sessionId: created.id,
      status: 'rate_limited',
    });
    oarStreamStoreOf(s.ctx).writeSessionMetadata(created.id, {
      prompt: 'Trigger Coordinator self-check on receipt',
      projectId,
      model: 'gemini-helium',
    });

    const orphanTodoId = 'todo-orphan-202';
    s.db
      .insert(todoTable)
      .values({
        id: orphanTodoId,
        teamId: s.team.id,
        projectId,
        seqNum: 202,
        title: 'Orphan rate-limited task',
        spec: 'Orphan task spec',
        phase: 'queued',
        phaseAt: now,
        latestBuildId: created.id,
        createdBy: s.user.id,
        v: 1,
      })
      .run();

    s.ctx.providerCredentialStateMachine.recordFailure({
      provider: 'antigravity',
      credentialFingerprint: `${s.team.id}:antigravity`,
      failure: 'quota',
      reason: 'usage limit reached',
      resetsAt: now + 66 * HOUR_MS,
    });

    const presenceRes = await s.app.request('/api/machine/presence', {
      method: 'POST',
      headers: machineHeaders(macMini.token),
      body: JSON.stringify({
        ...(s.machineHub.connectionId(macMini.id) !== undefined
          ? { connectionId: s.machineHub.connectionId(macMini.id) }
          : {}),
        capabilities: antigravityCaps('acct-mac', 'signed-in'),
      }),
    });
    expect(presenceRes.status).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 50));

    const credRow = s.db
      .select()
      .from(providerCredentialState)
      .where(
        and(
          eq(providerCredentialState.provider, 'antigravity'),
          eq(providerCredentialState.credentialFingerprint, `${s.team.id}:antigravity`),
        ),
      )
      .get();
    expect(credRow?.state).toBe('healthy');

    const updatedSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, created.id))
      .get();
    expect(updatedSession?.status).toBe('opening');
    expect(updatedSession?.machineId).toBe(macMini.id);
    expect(macMini.workerEvents().length).toBeGreaterThanOrEqual(1);

    const updatedTodo = s.db.select().from(todoTable).where(eq(todoTable.id, orphanTodoId)).get();
    expect(updatedTodo?.phase).toBe('building');
  });

  test('same-runner live quota recovery unparks waiting session before 66h dueAt without manual handoff', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const projectId = insertGithubProject(s);
    const now = nowMs();

    const macMini = addRunner(
      s,
      'mac-mini',
      antigravityCaps('acct-mac', 'limited', { limitedUntil: now + 66 * HOUR_MS }),
    );
    const sess = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: macMini.id,
    });
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sess.id, {
      prompt: 'Finish implementation cleanly',
      projectId,
      model: 'gemini-helium',
      accountId: 'acct-mac',
    });
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-same-runner-recover',
        teamId: s.team.id,
        projectId,
        seqNum: 203,
        title: 'Same runner quota recovery',
        spec: 'Wait on macMini',
        phase: 'queued',
        phaseAt: now,
        latestBuildId: sess.id,
        createdBy: s.user.id,
        v: 1,
      })
      .run();

    applyOarQuotaWait(
      { db: s.db, hub: s.ctx.hub, user: s.user, store: oarStreamStoreOf(s.ctx) },
      {
        sessionId: sess.id,
        teamId: s.team.id,
        resetsAt: now + 66 * HOUR_MS,
        block: {
          kind: 'quota',
          providerId: 'antigravity',
          label: 'Antigravity',
          reason: 'usage limit reached',
          retryAfterMs: 66 * HOUR_MS,
        },
      },
    );

    s.db
      .update(machineTable)
      .set({ capabilities: antigravityCaps('acct-mac-fresh', 'signed-in') })
      .where(eq(machineTable.id, macMini.id))
      .run();

    const released = await sweepQuotaWaitSteps(
      {
        db: s.db,
        hub: s.ctx.hub,
        user: s.user,
        machineHub: s.machineHub,
        store: oarStreamStoreOf(s.ctx),
        oarWorkers: () => oarWorkerDispatchOf(s.ctx),
      },
      now + 1000,
    );
    expect(released).toBe(1);

    const updatedSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, sess.id))
      .get();
    expect(updatedSession?.status).toBe('opening');
    expect(updatedSession?.runEpoch).toBe(2);
    expect(
      s.db.select().from(todoTable).where(eq(todoTable.id, 'todo-same-runner-recover')).get()
        ?.phase,
    ).toBe('building');
  });

  test('startOarSessionShip and advanceMergeQueues move needs_input queued tasks to waiting_merge', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const projectId = insertLocalProject(s);
    const now = nowMs();
    const runner = addRunner(s, 'mac-mini', antigravityCaps('acct-mac', 'signed-in'));

    const headSession = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: runner.id,
    });
    s.db
      .update(sessionTable)
      .set({
        status: 'active',
        ship: { state: 'shipping', target: 'main', at: now },
      })
      .where(eq(sessionTable.id, headSession.id))
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-head-ship',
        teamId: s.team.id,
        projectId,
        seqNum: 204,
        title: 'Shipping ahead task',
        spec: 'Ahead',
        phase: 'building',
        phaseAt: now,
        latestBuildId: headSession.id,
        createdBy: s.user.id,
        v: 1,
      })
      .run();

    const queuedSession = await oarStreamStoreOf(s.ctx).createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: runner.id,
    });
    await oarStreamStoreOf(s.ctx).append({
      sessionId: queuedSession.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now,
          kind: 'tool',
          payload: gitReceiptStreamPayload({
            branch: `cairn/task-${queuedSession.id}`,
            headSha: 'a'.repeat(40),
            ahead: 1,
            files: ['apps/web/e2e/file-close-restores.spec.ts'],
            pushed: true,
            reason: null,
          }),
        },
      ],
    });
    await oarStreamStoreOf(s.ctx).updateSessionStatus({
      sessionId: queuedSession.id,
      status: 'disposed',
    });
    oarStreamStoreOf(s.ctx).writeSessionMetadata(queuedSession.id, {
      prompt: 'Fix report zoom',
      projectId,
      workspace: {
        repoKind: 'local',
        projectId,
        localPath: '/tmp/cairn-local-queue-test',
        baseBranch: 'main',
      },
    });

    const queuedTodoId = 'todo-queued-needs-input';
    s.db
      .insert(todoTable)
      .values({
        id: queuedTodoId,
        teamId: s.team.id,
        projectId,
        seqNum: 205,
        title: 'Queued while phase needs_input',
        spec: 'Behind head',
        phase: 'needs_input',
        phaseAt: now,
        latestBuildId: queuedSession.id,
        createdBy: s.user.id,
        v: 1,
      })
      .run();

    const shipRes = await startOarSessionShip(oarWorkerDispatchOf(s.ctx), queuedSession.id);
    expect(shipRes.queued).toBe(true);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, queuedTodoId)).get()?.phase).toBe(
      'waiting_merge',
    );

    s.db
      .update(todoTable)
      .set({ phase: 'needs_input' })
      .where(eq(todoTable.id, queuedTodoId))
      .run();
    advanceMergeQueues(oarWorkerDispatchOf(s.ctx));
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, queuedTodoId)).get()?.phase).toBe(
      'waiting_merge',
    );
  });
});
