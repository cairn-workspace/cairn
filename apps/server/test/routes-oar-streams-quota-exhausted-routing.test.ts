import { gitReceiptStreamPayload, type MachineCapabilities } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import type { AppContext } from '../src/context.js';
import {
  machine as machineTable,
  project as projectTable,
  providerCredentialState,
  session as sessionTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  dispatchOarWorker,
  relayOarWorkerInput,
  resumeParkedOarWorkersForMachine,
} from '../src/services/oar/oar-worker-dispatch.js';
import {
  applyOarQuotaWait,
  quotaWaitForSession,
  sweepQuotaWaitSteps,
} from '../src/services/providers/quota-wait.js';
import { dispatchOarWorkerSession } from '../src/services/tasks/queued-send.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const HOUR_MS = 60 * 60 * 1000;
const OWNER_TOKEN = 'owner-token-quota-exhausted-routing';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function runnerCaps(
  vendor: 'antigravity' | 'claude' | 'codebuddy',
  accountId: string,
  state: 'signed-in' | 'limited',
  opts: { limitedUntil?: number; extraAccounts?: MachineCapabilities['accounts'] } = {},
): MachineCapabilities {
  const entry =
    state === 'signed-in'
      ? { id: accountId, label: vendor, state: 'signed-in' as const, paused: false }
      : {
          id: accountId,
          label: vendor,
          state: 'limited' as const,
          paused: false,
          limitedUntil: opts.limitedUntil ?? nowMs() + 5 * HOUR_MS,
        };
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    ...(vendor === 'antigravity' ? { antigravity: { installed: true, authenticated: true } } : {}),
    accounts: {
      ...(opts.extraAccounts ?? {}),
      [vendor]: {
        activeAccountId: accountId,
        accounts: [entry],
      },
    },
  };
}

function addRunner(
  s: TestServer,
  name: string,
  capabilities: MachineCapabilities,
  opts: { acceptsAutoDispatch?: boolean; claudeInstalled?: boolean } = {},
) {
  const id = insertMachine(s, { name, kind: 'remote', capabilities });
  const token = `machine-token-${id}`;
  s.db
    .update(machineTable)
    .set({
      tokenHash: sha256Hex(token),
      acceptsAutoDispatch: opts.acceptsAutoDispatch ?? true,
      ...(opts.claudeInstalled
        ? { claudeCodeReport: { installed: true, hostname: name, models: [] } }
        : {}),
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

function machineHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
}

describe('exhausted-quota runner routing and rate_limited auto-resume', () => {
  test('Scenario A: quota error without resetsAt holds tw-dev and reroutes next dispatch to mac-mini', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDev = addRunner(s, 'tw-dev', runnerCaps('antigravity', 'acct-tw', 'signed-in'));
    const macMini = addRunner(s, 'mac-mini', runnerCaps('antigravity', 'acct-mini', 'signed-in'));
    s.db
      .update(teamTable)
      .set({ defaultMachineId: twDev.id })
      .where(eq(teamTable.id, s.team.id))
      .run();

    const first = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        runtime: 'antigravity',
        prompt: 'task one',
        clientMessageId: 'scen-a-1',
      }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { workerSessionId: string; machineId: string };
    expect(firstBody.machineId).toBe(twDev.id);

    const beforeFail = nowMs();
    const appended = await s.app.request(
      `/api/machine/oar/sessions/${firstBody.workerSessionId}/append`,
      {
        method: 'POST',
        headers: machineHeaders(twDev.token),
        body: JSON.stringify({
          sessionId: firstBody.workerSessionId,
          runEpoch: 1,
          records: [
            {
              oarSeq: 0,
              at: beforeFail,
              kind: 'error',
              payload: {
                event: 'turn_ended',
                outcome: 'failed',
                failure: 'quota',
                status: 429,
                reason: 'usage limit reached',
              },
            },
          ],
        }),
      },
    );
    expect(appended.status).toBe(200);

    await s.app.request(`/api/machine/oar/sessions/${firstBody.workerSessionId}/status`, {
      method: 'POST',
      headers: machineHeaders(twDev.token),
      body: JSON.stringify({
        sessionId: firstBody.workerSessionId,
        runEpoch: 1,
        status: 'failed',
      }),
    });

    const twRow = s.db.select().from(machineTable).where(eq(machineTable.id, twDev.id)).get();
    const twAccount = twRow?.capabilities?.accounts?.antigravity?.accounts[0];
    expect(twAccount?.state).toBe('limited');
    expect(twAccount?.limitedUntil).toBeGreaterThan(beforeFail);

    const second = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        runtime: 'antigravity',
        prompt: 'task two',
        clientMessageId: 'scen-a-2',
      }),
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { status: string; machineId: string | null };
    expect(secondBody.status).toBe('opening');
    expect(secondBody.machineId).toBe(macMini.id);
  });

  test('Scenario B: automaticAccountSwitching with no spare account still holds tw-dev and routes next task to mac-mini', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    s.db
      .update(teamTable)
      .set({ automaticAccountSwitching: true })
      .where(eq(teamTable.id, s.team.id))
      .run();
    const twDev = addRunner(s, 'tw-dev', runnerCaps('claude', 'acct-tw-c', 'signed-in'), {
      claudeInstalled: true,
    });
    const macMini = addRunner(s, 'mac-mini', runnerCaps('claude', 'acct-mini-c', 'signed-in'), {
      claudeInstalled: true,
    });
    s.db
      .update(teamTable)
      .set({ defaultMachineId: twDev.id })
      .where(eq(teamTable.id, s.team.id))
      .run();

    const first = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        runtime: 'claude',
        prompt: 'claude task one',
        clientMessageId: 'scen-b-1',
      }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { workerSessionId: string; machineId: string };
    expect(firstBody.machineId).toBe(twDev.id);

    const resetsAt = nowMs() + 2 * HOUR_MS;
    await s.app.request(`/api/machine/oar/sessions/${firstBody.workerSessionId}/append`, {
      method: 'POST',
      headers: machineHeaders(twDev.token),
      body: JSON.stringify({
        sessionId: firstBody.workerSessionId,
        runEpoch: 1,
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
              reason: 'Claude usage limit reached',
              resetsAt,
            },
          },
        ],
      }),
    });
    const ended = await s.app.request(
      `/api/machine/oar/sessions/${firstBody.workerSessionId}/status`,
      {
        method: 'POST',
        headers: machineHeaders(twDev.token),
        body: JSON.stringify({
          sessionId: firstBody.workerSessionId,
          runEpoch: 1,
          status: 'failed',
        }),
      },
    );
    expect(ended.status).toBe(200);

    const twRow = s.db.select().from(machineTable).where(eq(machineTable.id, twDev.id)).get();
    const twAccount = twRow?.capabilities?.accounts?.claude?.accounts[0];
    expect(twAccount?.state).toBe('limited');
    expect(twAccount?.limitedUntil).toBeGreaterThanOrEqual(resetsAt);

    const second = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        runtime: 'claude',
        prompt: 'claude task two',
        clientMessageId: 'scen-b-2',
      }),
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { status: string; machineId: string | null };
    expect(secondBody.status).toBe('opening');
    expect(secondBody.machineId).toBe(macMini.id);
  });

  test('Scenario C: stale presence heartbeat does not wipe server-recorded quota hold', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const resetAt = nowMs() + 3 * HOUR_MS;
    const twDev = addRunner(
      s,
      'tw-dev',
      runnerCaps('antigravity', 'acct-tw', 'limited', { limitedUntil: resetAt }),
    );
    const macMini = addRunner(s, 'mac-mini', runnerCaps('antigravity', 'acct-mini', 'signed-in'));
    s.db
      .update(teamTable)
      .set({ defaultMachineId: twDev.id })
      .where(eq(teamTable.id, s.team.id))
      .run();

    const presence = await s.app.request('/api/machine/presence', {
      method: 'POST',
      headers: machineHeaders(twDev.token),
      body: JSON.stringify({
        capabilities: runnerCaps('antigravity', 'acct-tw', 'signed-in'),
      }),
    });
    expect(presence.status).toBe(200);

    const twRow = s.db.select().from(machineTable).where(eq(machineTable.id, twDev.id)).get();
    const twAccount = twRow?.capabilities?.accounts?.antigravity?.accounts[0];
    expect(twAccount?.state).toBe('limited');
    expect(twAccount?.limitedUntil).toBe(resetAt);

    const dispatched = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        runtime: 'antigravity',
        prompt: 'skip held tw-dev',
        clientMessageId: 'scen-c-1',
      }),
    });
    expect(dispatched.status).toBe(200);
    expect(((await dispatched.json()) as { machineId: string }).machineId).toBe(macMini.id);
  });

  test('Scenario D: CodeBuddy free-model quota failure does not block paid model dispatch via dispatchOarWorker', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDev = addRunner(s, 'tw-dev', runnerCaps('codebuddy', 'acct-cb', 'signed-in'));

    const created = await s.app.request('/api/machine/oar/sessions', {
      method: 'POST',
      headers: machineHeaders(twDev.token),
      body: JSON.stringify({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codebuddy',
        runtimeSessionId: 'cb-free-1',
      }),
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    s.db
      .update(sessionTable)
      .set({ machineId: twDev.id })
      .where(eq(sessionTable.id, sessionId))
      .run();
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      model: 'codebuddy/hy4flash-free',
    });

    const resetAt = nowMs() + 4 * HOUR_MS;
    const appended = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
      method: 'POST',
      headers: machineHeaders(twDev.token),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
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
              reason: 'free quota exceeded',
              resetsAt: resetAt,
            },
          },
        ],
      }),
    });
    expect(appended.status).toBe(200);

    const paid = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      runtime: 'codebuddy',
      prompt: 'run paid model',
      routeOverrideModel: { provider: 'codebuddy', modelId: 'hy4flash' },
      clientMessageId: 'scen-d-paid',
    });
    expect(paid.status).toBe('opening');
    expect(paid.machineId).toBe(twDev.id);
  });

  test('Scenario E1: quota sweep does not re-dispatch to still-limited tw-dev and advances probeAt', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const resetAt = nowMs() + 5 * HOUR_MS;
    const twDev = addRunner(
      s,
      'tw-dev',
      runnerCaps('antigravity', 'acct-tw', 'limited', { limitedUntil: resetAt }),
    );
    const projectId = insertGithubProject(s);
    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: twDev.id,
    });
    store.writeSessionMetadata(created.id, {
      prompt: 'stuck task',
      projectId,
      model: 'gemini-4-hydrogen',
      accountId: 'acct-tw',
    });
    applyOarQuotaWait(
      { db: s.db, hub: s.hub, user: s.user, store },
      {
        sessionId: created.id,
        teamId: s.team.id,
        block: {
          kind: 'quota',
          providerId: 'antigravity',
          label: 'Antigravity',
          reason: 'usage limit reached',
          retryAfterMs: 60_000,
        },
      },
    );
    s.db
      .insert(todoTable)
      .values({
        id: `todo-${created.id}`,
        teamId: s.team.id,
        projectId,
        title: 'stuck task',
        phase: 'building',
        phaseAt: nowMs(),
        seqNum: 1,
        latestBuildId: created.id,
      })
      .run();

    const released = await sweepQuotaWaitSteps(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) },
      nowMs() + 90_000,
    );
    expect(released).toBe(0);
    expect(twDev.workerEvents()).toHaveLength(0);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, created.id)).get()?.status,
    ).toBe('rate_limited');
    expect(quotaWaitForSession({ db: s.db }, created.id)?.probeAt).toBeGreaterThanOrEqual(resetAt);
  });

  test('Scenario E2: parked unpinned task moves to mac-mini even before tw-dev reset time', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const resetAt = nowMs() + 5 * HOUR_MS;
    const twDev = addRunner(
      s,
      'tw-dev',
      runnerCaps('antigravity', 'acct-tw', 'limited', { limitedUntil: resetAt }),
    );
    const macMini = addRunner(s, 'mac-mini', runnerCaps('antigravity', 'acct-mini', 'signed-in'));
    const projectId = insertGithubProject(s);
    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: twDev.id,
    });
    store.writeSessionMetadata(created.id, {
      prompt: 'move to mac-mini',
      projectId,
      model: 'gemini-4-hydrogen',
      accountId: 'acct-tw',
      workspace: {
        repoKind: 'github',
        projectId,
        cloneUrl: 'https://github.com/acme/cairn.git',
        baseBranch: null,
      },
    });
    await store.append({
      sessionId: created.id,
      runEpoch: 1,
      records: [
        { oarSeq: 0, at: nowMs(), kind: 'assistant', payload: { text: 'working' } },
        {
          oarSeq: 1,
          at: nowMs(),
          kind: 'tool',
          payload: gitReceiptStreamPayload({
            branch: `cairn/task-${created.id}`,
            headSha: 'c7e451ca06c2d84b7fc05201734544bbadbd4b27',
            ahead: 1,
            files: ['src/index.ts'],
            pushed: true,
            reason: null,
          }),
        },
      ],
    });
    applyOarQuotaWait(
      { db: s.db, hub: s.hub, user: s.user, store },
      {
        sessionId: created.id,
        teamId: s.team.id,
        resetsAt: resetAt,
        block: {
          kind: 'quota',
          providerId: 'antigravity',
          label: 'Antigravity',
          reason: 'usage limit reached',
          retryAfterMs: 5 * HOUR_MS,
        },
      },
    );
    s.db
      .insert(todoTable)
      .values({
        id: `todo-${created.id}`,
        teamId: s.team.id,
        projectId,
        title: 'move to mac-mini',
        phase: 'building',
        phaseAt: nowMs(),
        seqNum: 2,
        latestBuildId: created.id,
      })
      .run();

    const released = await sweepQuotaWaitSteps(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) },
      nowMs() + 60_000,
    );
    expect(released).toBe(1);
    expect(twDev.workerEvents()).toHaveLength(0);
    expect(macMini.workerEvents()).toHaveLength(1);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, created.id)).get()?.machineId,
    ).toBe(macMini.id);
  });

  test('Scenario E3: session parked with machineId null resumes on mac-mini instead of flipping to parked_offline', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const resetAt = nowMs() + 5 * HOUR_MS;
    const twDev = addRunner(
      s,
      'tw-dev',
      runnerCaps('antigravity', 'acct-tw', 'limited', { limitedUntil: resetAt }),
    );
    const macMini = addRunner(
      s,
      'mac-mini',
      runnerCaps('antigravity', 'acct-mini', 'limited', { limitedUntil: nowMs() + 1_000 }),
    );
    const projectId = insertGithubProject(s);

    const dispatched = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      runtime: 'antigravity',
      projectId,
      prompt: 'wait until any runner has quota',
      clientMessageId: 'scen-e3',
    });
    expect(dispatched.status).toBe('rate_limited');
    expect(dispatched.machineId).toBeNull();

    s.db
      .update(machineTable)
      .set({ capabilities: runnerCaps('antigravity', 'acct-mini', 'signed-in') })
      .where(eq(machineTable.id, macMini.id))
      .run();

    const released = await sweepQuotaWaitSteps(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) },
      nowMs() + 2_000,
    );
    expect(released).toBe(1);
    expect(twDev.workerEvents()).toHaveLength(0);
    expect(macMini.workerEvents()).toHaveLength(1);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, dispatched.workerSessionId)).get(),
    ).toMatchObject({ machineId: macMini.id, status: 'opening' });
  });

  test('Scenario E4: auto-resume on runner with spare account switches off exhausted acct-1', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    s.db
      .update(teamTable)
      .set({ automaticAccountSwitching: true })
      .where(eq(teamTable.id, s.team.id))
      .run();
    const caps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      antigravity: { installed: true, authenticated: true },
      accounts: {
        antigravity: {
          activeAccountId: 'acct-1',
          accounts: [
            {
              id: 'acct-1',
              label: 'A1',
              state: 'limited',
              paused: false,
              limitedUntil: nowMs() + 5 * HOUR_MS,
            },
            { id: 'acct-2', label: 'A2', state: 'signed-in', paused: false },
          ],
        },
      },
    };
    const twDev = addRunner(s, 'tw-dev', caps);
    const projectId = insertGithubProject(s);
    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: twDev.id,
    });
    s.db
      .update(sessionTable)
      .set({ runtimeSessionId: 'rt-e4' })
      .where(eq(sessionTable.id, created.id))
      .run();
    store.writeSessionMetadata(created.id, {
      prompt: 'resume on spare account',
      projectId,
      model: 'gemini-4-hydrogen',
      accountId: 'acct-1',
    });
    applyOarQuotaWait(
      { db: s.db, hub: s.hub, user: s.user, store },
      {
        sessionId: created.id,
        teamId: s.team.id,
        block: {
          kind: 'quota',
          providerId: 'antigravity',
          label: 'Antigravity',
          reason: 'usage limit reached',
          retryAfterMs: 1_000,
        },
      },
    );
    s.db
      .insert(todoTable)
      .values({
        id: `todo-${created.id}`,
        teamId: s.team.id,
        projectId,
        title: 'resume on spare account',
        phase: 'building',
        phaseAt: nowMs(),
        seqNum: 4,
        latestBuildId: created.id,
      })
      .run();

    const released = await sweepQuotaWaitSteps(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx as AppContext) },
      nowMs() + 2_000,
    );
    expect(released).toBe(1);
    const dispatched = twDev.workerEvents()[0] as { accountId?: string } | undefined;
    expect(dispatched?.accountId).toBe('acct-2');
  });

  test('Scenario F: resumeParkedOarWorkersForMachine and dispatchOarWorkerSession skip limited and auto-dispatch-disabled runners', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDevLimited = addRunner(
      s,
      'tw-dev',
      runnerCaps('antigravity', 'acct-tw', 'limited', { limitedUntil: nowMs() + 5 * HOUR_MS }),
    );
    const optOutRunner = addRunner(
      s,
      'opt-out',
      runnerCaps('antigravity', 'acct-opt', 'signed-in'),
      { acceptsAutoDispatch: false },
    );
    const macMini = addRunner(s, 'mac-mini', runnerCaps('antigravity', 'acct-mini', 'signed-in'));
    const projectId = insertGithubProject(s);
    const store = oarStreamStoreOf(s.ctx);
    const parked = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
    });
    s.db
      .update(sessionTable)
      .set({ status: 'parked_offline', machineId: null })
      .where(eq(sessionTable.id, parked.id))
      .run();
    store.writeSessionMetadata(parked.id, {
      prompt: 'parked task',
      projectId,
      model: 'gemini-4-hydrogen',
    });

    const dispatchDeps = oarWorkerDispatchOf(s.ctx);
    expect(resumeParkedOarWorkersForMachine(dispatchDeps, twDevLimited.id)).toBe(0);
    expect(resumeParkedOarWorkersForMachine(dispatchDeps, optOutRunner.id)).toBe(0);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, parked.id)).get()?.status,
    ).toBe('parked_offline');

    expect(resumeParkedOarWorkersForMachine(dispatchDeps, macMini.id)).toBe(1);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, parked.id)).get(),
    ).toMatchObject({ machineId: macMini.id, status: 'opening' });

    const restartResult = dispatchOarWorkerSession(
      { db: s.db, machineHub: s.machineHub, oarWorkers: () => dispatchDeps },
      {
        sessionId: 'sess-queued-send-f',
        teamId: s.team.id,
        projectId,
        prompt: 'restart task',
      },
    );
    expect(restartResult.machineId).toBe(macMini.id);
  });

  test('Scenario G: follow-up on rate_limited session moves off exhausted tw-dev onto mac-mini', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDev = addRunner(
      s,
      'tw-dev',
      runnerCaps('antigravity', 'acct-tw', 'limited', { limitedUntil: nowMs() + 5 * HOUR_MS }),
    );
    const macMini = addRunner(s, 'mac-mini', runnerCaps('antigravity', 'acct-mini', 'signed-in'));
    const projectId = insertGithubProject(s);
    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: twDev.id,
    });
    s.db
      .update(sessionTable)
      .set({ status: 'rate_limited', runtimeSessionId: 'rt-g' })
      .where(eq(sessionTable.id, created.id))
      .run();
    store.writeSessionMetadata(created.id, {
      prompt: 'initial work',
      projectId,
      model: 'gemini-4-hydrogen',
      accountId: 'acct-tw',
      workspace: {
        repoKind: 'github',
        projectId,
        cloneUrl: 'https://github.com/acme/cairn.git',
        baseBranch: null,
      },
    });
    await store.append({
      sessionId: created.id,
      runEpoch: 1,
      records: [
        { oarSeq: 0, at: nowMs(), kind: 'assistant', payload: { text: 'done part 1' } },
        {
          oarSeq: 1,
          at: nowMs(),
          kind: 'tool',
          payload: gitReceiptStreamPayload({
            branch: `cairn/task-${created.id}`,
            headSha: 'c7e451ca06c2d84b7fc05201734544bbadbd4b27',
            ahead: 1,
            files: ['src/index.ts'],
            pushed: true,
            reason: null,
          }),
        },
      ],
    });

    await relayOarWorkerInput(
      oarWorkerDispatchOf(s.ctx),
      created.id,
      { text: 'please continue', clientMessageId: 'scen-g-followup' },
      { origin: 'user' },
    );

    expect(twDev.workerEvents()).toHaveLength(0);
    expect(macMini.workerEvents()).toHaveLength(1);
    const sent = macMini.workerEvents()[0] as { accountId?: string };
    expect(sent.accountId).toBe('acct-mini');
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, created.id)).get(),
    ).toMatchObject({ machineId: macMini.id, runtimeSessionId: null });
  });

  test('Scenario H: status rate_limited holds account from index-0 error and records per-machine retryAfterMs state', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const twDev = addRunner(s, 'tw-dev', runnerCaps('antigravity', 'acct-tw', 'signed-in'));
    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: twDev.id,
    });
    store.writeSessionMetadata(created.id, {
      model: 'claude-sonnet-5-5',
      accountId: 'acct-tw',
    });

    const retryAfterMs = 2 * HOUR_MS;
    const before = nowMs();
    await store.append({
      sessionId: created.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: before,
          kind: 'error',
          payload: {
            event: 'turn_ended',
            outcome: 'failed',
            failure: 'quota',
            status: 429,
            reason: 'retry later',
            retryAfterMs,
          },
        },
        {
          oarSeq: 1,
          at: before + 10,
          kind: 'assistant',
          payload: { text: 'trailing note' },
        },
      ],
    });

    const statusRes = await s.app.request(`/api/machine/oar/sessions/${created.id}/status`, {
      method: 'POST',
      headers: machineHeaders(twDev.token),
      body: JSON.stringify({
        sessionId: created.id,
        runEpoch: 1,
        status: 'rate_limited',
      }),
    });
    expect(statusRes.status).toBe(200);

    const perMachine = s.db
      .select()
      .from(providerCredentialState)
      .where(
        and(
          eq(providerCredentialState.provider, 'antigravity'),
          eq(providerCredentialState.credentialFingerprint, `${s.team.id}:antigravity:${twDev.id}`),
        ),
      )
      .get();
    expect(perMachine?.state).toBe('usage_limit');
    expect(perMachine?.resetAt ?? 0).toBeGreaterThanOrEqual(before + retryAfterMs);
    expect(perMachine?.detail).toMatchObject({
      machineId: twDev.id,
      accountId: 'acct-tw',
      quotaGroup: '3p',
    });

    const twRow = s.db.select().from(machineTable).where(eq(machineTable.id, twDev.id)).get();
    const hold = twRow?.capabilities?.accounts?.antigravity?.accounts[0]?.groupHolds?.['3p'];
    expect(hold?.limitedUntil ?? 0).toBeGreaterThanOrEqual(before + retryAfterMs);
  });
});
