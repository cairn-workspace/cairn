import { machineCapabilitiesSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { writeTopModels } from '../src/accounts/providers/top-models.js';
import { machine as machineTable, project as projectTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  dispatchOarWorker,
  isDeterministicDispatchError,
  recordDeterministicDispatchFailure,
  resumeParkedOarWorkersForMachine,
} from '../src/services/oar/worker-dispatch-core.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

type AccountState = 'signed-in' | 'limited' | 'signed-out';

function setAccounts(
  s: ReturnType<typeof bootServer>,
  machineId: string,
  accounts: { claude: AccountState; codex: AccountState },
) {
  const limitedUntil = Date.now() + 20 * 60_000;
  const vendor = (state: AccountState) => ({
    activeAccountId: 'system',
    accounts: [
      {
        id: 'system',
        label: '系统默认',
        state,
        paused: false,
        ...(state === 'limited' ? { limitedUntil } : {}),
      },
    ],
  });
  const existing = s.db
    .select({ capabilities: machineTable.capabilities })
    .from(machineTable)
    .where(eq(machineTable.id, machineId))
    .get();
  s.db
    .update(machineTable)
    .set({
      claudeCodeReport: { installed: true, hostname: machineId, models: [] },
      capabilities: machineCapabilitiesSchema.parse({
        ...(existing?.capabilities ?? {}),
        accounts: { claude: vendor(accounts.claude), codex: vendor(accounts.codex) },
      }),
    })
    .where(eq(machineTable.id, machineId))
    .run();
}

function createConnectedServer(
  accounts: { claude: AccountState; codex: AccountState } = {
    claude: 'signed-in',
    codex: 'signed-in',
  },
) {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'core-m', kind: 'local' });
  setAccounts(s, machineId, accounts);
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  disposables.push(release);
  return { s, machineId };
}

describe('worker-dispatch-core (#6116)', () => {
  test('isDeterministicDispatchError rejects blank strings and matches deterministic patterns', () => {
    expect(isDeterministicDispatchError('')).toBe(false);
    expect(isDeterministicDispatchError('   \n\t  ')).toBe(false);
    expect(isDeterministicDispatchError('temporary network hiccup')).toBe(false);
    expect(isDeterministicDispatchError('Invalid params: bad model')).toBe(true);
    expect(isDeterministicDispatchError('unsupported model foo')).toBe(true);
  });

  test('coalesces duplicate clientMessageId and creates distinct sessions when omitted', async () => {
    const { s, machineId } = createConnectedServer();
    const deps = oarWorkerDispatchOf(s.ctx);

    const first = await dispatchOarWorker(deps, {
      machineId,
      prompt: 'Check status',
      cwd: '/tmp/project',
      clientMessageId: 'dedup-msg-1',
    });
    const second = await dispatchOarWorker(deps, {
      machineId,
      prompt: 'Check status',
      cwd: '/tmp/project',
      clientMessageId: 'dedup-msg-1',
    });
    expect(second.session.id).toBe(first.session.id);

    const third = await dispatchOarWorker(deps, {
      machineId,
      prompt: 'Check status again',
      cwd: '/tmp/project',
    });
    expect(third.session.id).not.toBe(first.session.id);
  });

  test('enforces project existence and maxConcurrent limit', async () => {
    const { s, machineId } = createConnectedServer();
    const deps = oarWorkerDispatchOf(s.ctx);

    await expect(
      dispatchOarWorker(deps, {
        machineId,
        projectId: 'proj_missing_id',
        prompt: 'Should fail 404',
        cwd: '/tmp/project',
      }),
    ).rejects.toMatchObject({ status: 404 });
    s.db
      .insert(projectTable)
      .values({
        id: 'proj_max_1',
        teamId: s.team.id,
        name: 'Limited Project',
        repoKind: 'local',
        localPath: '/tmp/project',
        baseBranch: 'main',
        maxConcurrent: 1,
      })
      .run();

    const first = await dispatchOarWorker(deps, {
      machineId,
      projectId: 'proj_max_1',
      prompt: 'First concurrent worker',
      cwd: '/tmp/project',
      clientMessageId: 'conc-1',
    });
    expect(first.session.projectId).toBe('proj_max_1');

    await expect(
      dispatchOarWorker(deps, {
        machineId,
        projectId: 'proj_max_1',
        prompt: 'Second concurrent worker',
        cwd: '/tmp/project',
        clientMessageId: 'conc-2',
      }),
    ).rejects.toMatchObject({ status: 409, reason: 'project_max_concurrent' });
  });

  test('rejects explicit accountId on runtime without vendor account pinning', async () => {
    const { s, machineId } = createConnectedServer();
    const deps = oarWorkerDispatchOf(s.ctx);

    await expect(
      dispatchOarWorker(deps, {
        machineId,
        runtime: 'pi',
        accountId: 'acc_pinned_1',
        prompt: 'Pinning check',
        cwd: '/tmp/project',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  test('recordDeterministicDispatchFailure blocks identical retry via circuit breaker', async () => {
    const { s, machineId } = createConnectedServer();
    const deps = oarWorkerDispatchOf(s.ctx);

    recordDeterministicDispatchFailure({
      db: s.db,
      teamId: s.team.id,
      sessionId: 'sess_prev_fail',
      parentChiefThreadId: null,
      projectId: null,
      runtime: 'codex',
      model: undefined,
      prompt: 'Run broken config',
      error: 'invalid params: unknown model',
    });

    await expect(
      dispatchOarWorker(deps, {
        machineId,
        runtime: 'codex',
        prompt: 'Run broken config',
        cwd: '/tmp/project',
        clientMessageId: 'breaker-retry-1',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  test('walks top_models fallback on rate limit and unavailable first runtime', async () => {
    const { s, machineId } = createConnectedServer({ claude: 'limited', codex: 'signed-in' });
    writeTopModels(s.db, s.team.id, [
      { provider: 'claude-code', modelId: 'claude-sonnet-4-6', thinkingLevel: null },
      { provider: 'codex', modelId: 'gpt-5.5', thinkingLevel: null },
    ]);
    const res = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'Rate limited fallback test',
      clientMessageId: 'core-rl-1',
    });
    expect(res.machineId).toBe(machineId);
    expect(res.session.runtime).toBe('codex');
    expect(res.modelFallback).toEqual({
      from: 'claude-code/claude-sonnet-4-6',
      to: 'codex/gpt-5.5',
      reason: 'rate_limited',
    });

    const { s: s2 } = createConnectedServer({ claude: 'signed-out', codex: 'signed-in' });
    writeTopModels(s2.db, s2.team.id, [
      { provider: 'claude-code', modelId: 'claude-sonnet-4-6', thinkingLevel: null },
      { provider: 'codex', modelId: 'gpt-5.5', thinkingLevel: null },
    ]);
    const res2 = await dispatchOarWorker(oarWorkerDispatchOf(s2.ctx), {
      prompt: 'Unavailable fallback test',
      clientMessageId: 'core-unavail-1',
    });
    expect(res2.session.runtime).toBe('codex');
    expect(res2.modelFallback).toEqual({
      from: 'claude-code/claude-sonnet-4-6',
      to: 'codex/gpt-5.5',
      reason: 'unavailable',
    });

    const { s: s3 } = createConnectedServer({ claude: 'signed-out', codex: 'signed-out' });
    writeTopModels(s3.db, s3.team.id, [
      { provider: 'claude-code', modelId: 'claude-sonnet-4-6', thinkingLevel: null },
      { provider: 'codex', modelId: 'gpt-5.5', thinkingLevel: null },
    ]);
    await expect(
      dispatchOarWorker(oarWorkerDispatchOf(s3.ctx), {
        prompt: 'All unavailable test',
        clientMessageId: 'core-all-unavail-1',
      }),
    ).rejects.toMatchObject({ reason: 'no-signed-in-runner' });
  });

  test('forwards serviceTier on dispatch and parked-worker resume, and omits when unset', async () => {
    const { s, machineId } = createConnectedServer({ claude: 'signed-in', codex: 'signed-in' });
    const sent: Array<Record<string, unknown>> = [];
    const releaseCapture = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
      sent.push({ ...ev });
    });
    disposables.push(releaseCapture);
    const deps = oarWorkerDispatchOf(s.ctx);

    const fastRes = await dispatchOarWorker(deps, {
      machineId,
      runtime: 'codex',
      prompt: 'Run fast codex job',
      cwd: '/tmp/project',
      serviceTier: 'fast',
      clientMessageId: 'fast-dispatch-1',
    });
    expect(fastRes.session.serviceTier).toBe('fast');
    expect(fastRes.session.fastMode).toBe(true);
    expect(fastRes.session.account).toMatchObject({ vendor: 'codex', accountId: 'system' });
    expect(sent.find((e) => e.sessionId === fastRes.session.id)?.serviceTier).toBe('fast');

    const defaultRes = await dispatchOarWorker(deps, {
      machineId,
      runtime: 'codex',
      prompt: 'Run standard codex job',
      cwd: '/tmp/project',
      clientMessageId: 'std-dispatch-1',
    });
    expect(defaultRes.session.serviceTier).toBeUndefined();
    expect(defaultRes.session.fastMode).toBeUndefined();
    expect(sent.find((e) => e.sessionId === defaultRes.session.id)?.serviceTier).toBeUndefined();

    const parked = await deps.store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
    });
    await deps.store.updateSessionStatus({ sessionId: parked.id, status: 'parked_offline' });
    deps.store.writeSessionMetadata(parked.id, {
      prompt: 'Resume fast parked job',
      serviceTier: 'fast',
      fastMode: true,
    });
    s.db
      .update(machineTable)
      .set({ online: true, acceptsAutoDispatch: true })
      .where(eq(machineTable.id, machineId))
      .run();
    const resumed = resumeParkedOarWorkersForMachine(deps, machineId);
    expect(resumed).toBe(1);
    expect(sent.find((e) => e.sessionId === parked.id)?.serviceTier).toBe('fast');
  });

  test('a worker that waited for an offline computer keeps the choice to run without helpers', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'core-m', kind: 'local' });
    setAccounts(s, machineId, { claude: 'signed-in', codex: 'signed-in' });
    const setOnline = (online: boolean) =>
      s.db
        .update(machineTable)
        .set({ online, acceptsAutoDispatch: true })
        .where(eq(machineTable.id, machineId))
        .run();
    const deps = oarWorkerDispatchOf(s.ctx);
    setOnline(false);
    const waiting = await dispatchOarWorker(deps, { prompt: 'Work alone', helperPolicy: 'none' });
    expect(waiting.status).toBe('parked_offline');

    const sent: Array<{ sessionId?: string; helperPolicy?: string; appendSystemPrompt?: string }> =
      [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
        sent.push(event as (typeof sent)[number]);
      }),
    );
    setOnline(true);
    if (sent.every((event) => event.sessionId !== waiting.session.id))
      expect(resumeParkedOarWorkersForMachine(deps, machineId)).toBe(1);
    const event = sent.find((entry) => entry.sessionId === waiting.session.id);
    expect(event?.helperPolicy).toBe('none');
    expect(event?.appendSystemPrompt).toContain('Helpers are disabled for this task');
  });

  test('active 2-minute dedup respects distinct titles and reports deduplicated flag', async () => {
    const { s, machineId } = createConnectedServer();
    const deps = oarWorkerDispatchOf(s.ctx);
    const threadId = 'chief-active-dedup-core';

    const first = await dispatchOarWorker(deps, {
      machineId,
      parentChiefThreadId: threadId,
      prompt: 'Owner asks to fix two separate problems',
      title: 'Fix login 500',
      cwd: '/tmp/project',
    });
    expect(first.deduplicated).toBe(false);

    const second = await dispatchOarWorker(deps, {
      machineId,
      parentChiefThreadId: threadId,
      prompt: 'Owner asks to fix two separate problems',
      title: 'Add refund idempotency key',
      cwd: '/tmp/project',
    });
    expect(second.workerSessionId).not.toBe(first.workerSessionId);
    expect(second.deduplicated).toBe(false);

    const duplicate = await dispatchOarWorker(deps, {
      machineId,
      parentChiefThreadId: threadId,
      prompt: 'Owner asks to fix two separate problems',
      title: '  Fix   login 500  ',
      cwd: '/tmp/project',
    });
    expect(duplicate.workerSessionId).toBe(first.workerSessionId);
    expect(duplicate.deduplicated).toBe(true);

    const replay = await dispatchOarWorker(deps, {
      machineId,
      prompt: 'Replayed message',
      cwd: '/tmp/project',
      clientMessageId: 'dedup-replay-flag-1',
    });
    const replayAgain = await dispatchOarWorker(deps, {
      machineId,
      prompt: 'Replayed message',
      cwd: '/tmp/project',
      clientMessageId: 'dedup-replay-flag-1',
    });
    expect(replay.deduplicated).toBe(false);
    expect(replayAgain.deduplicated).toBe(true);
  });
});
