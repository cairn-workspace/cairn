import { machineCapabilitiesSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { dispatchOarWorker } from '../src/services/oar/oar-worker-dispatch.js';
import { resolveWorkerRouteCandidates } from '../src/services/oar/worker-dispatch-routing.js';
import { writeTopModels } from '../src/services/providers/top-models.js';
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

function seed(accounts: { claude: AccountState; codex: AccountState }) {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'tw-dev' });
  setAccounts(s, machineId, accounts);
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  disposables.push(release);
  writeTopModels(s.db, s.team.id, [
    { provider: 'claude-code', modelId: 'claude-sonnet-4-6', thinkingLevel: null },
    { provider: 'codex', modelId: 'gpt-5.5', thinkingLevel: null },
  ]);
  return { s, machineId };
}

describe('s250 ④ an unnamed-model task walks team_top_models in order', () => {
  test('the candidates are the available top models in list order', () => {
    const { s } = seed({ claude: 'signed-in', codex: 'signed-in' });
    expect(resolveWorkerRouteCandidates(s.db, s.team.id, {})).toEqual([
      {
        runtime: 'claude',
        model: 'claude-sonnet-4-6',
        source: 'top_models',
        rank: 1,
        ref: 'claude-code/claude-sonnet-4-6',
        choice: { provider: 'claude-code', modelId: 'claude-sonnet-4-6', thinkingLevel: null },
      },
      {
        runtime: 'codex',
        model: 'gpt-5.5',
        source: 'top_models',
        rank: 2,
        ref: 'codex/gpt-5.5',
        choice: { provider: 'codex', modelId: 'gpt-5.5', thinkingLevel: null },
      },
    ]);
  });

  test('#1 rate limited on every runner moves the task to #2 and says so', async () => {
    const { s, machineId } = seed({ claude: 'limited', codex: 'signed-in' });
    const res = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'unnamed model task',
      clientMessageId: 's250-auto',
    });
    expect(res.status).toBe('opening');
    expect(res.machineId).toBe(machineId);
    expect(res.session.runtime).toBe('codex');
    expect(res.modelFallback).toEqual({
      from: 'claude-code/claude-sonnet-4-6',
      to: 'codex/gpt-5.5',
      reason: 'rate_limited',
    });
    const meta = oarWorkerDispatchOf(s.ctx).store.readSessionMetadata(res.workerSessionId);
    expect(meta?.model).toBe('gpt-5.5');
  });

  test('#1 with nobody signed in is unavailable and also moves to #2', async () => {
    const { s } = seed({ claude: 'signed-out', codex: 'signed-in' });
    const res = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'unnamed model task 2',
      clientMessageId: 's250-auto-2',
    });
    expect(res.session.runtime).toBe('codex');
    expect(res.modelFallback?.reason).toBe('unavailable');
  });

  test('when every top model is limited the task waits on #1 instead of hopping', async () => {
    const { s } = seed({ claude: 'limited', codex: 'limited' });
    const res = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'all limited',
      clientMessageId: 's250-all-limited',
    });
    expect(res.status).toBe('rate_limited');
    expect(res.session.runtime).toBe('claude');
    expect(res.modelFallback).toBeUndefined();
  });

  test('a named model is kept strictly and parks for the owner to retry or switch', async () => {
    const { s } = seed({ claude: 'limited', codex: 'signed-in' });
    const res = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'named model task',
      clientMessageId: 's250-named',
      routeOverrideModel: { provider: 'claude-code', modelId: 'claude-sonnet-4-6' },
    });
    expect(res.status).toBe('rate_limited');
    expect(res.session.runtime).toBe('claude');
    expect(res.modelFallback).toBeUndefined();
  });

  test('#1 billing exhaustion cools down and fails over unpinned task to #2 while pinned model stays on #1', async () => {
    const { s, machineId } = seed({ claude: 'signed-in', codex: 'signed-in' });
    s.ctx.providerCredentialStateMachine.recordFailure({
      provider: 'claude',
      credentialFingerprint: `${s.team.id}:claude`,
      failure: 'billing',
      status: 400,
      reason: 'Your credit balance is too low to access the Anthropic API.',
    });

    const unpinned = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'unpinned task after billing failure',
      clientMessageId: 'issue-5478-unpinned',
    });
    expect(unpinned.status).toBe('opening');
    expect(unpinned.machineId).toBe(machineId);
    expect(unpinned.session.runtime).toBe('codex');
    expect(unpinned.modelFallback).toEqual({
      from: 'claude-code/claude-sonnet-4-6',
      to: 'codex/gpt-5.5',
      reason: 'rate_limited',
    });

    const pinned = await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
      prompt: 'pinned task after billing failure',
      clientMessageId: 'issue-5478-pinned',
      routeOverrideModel: { provider: 'claude-code', modelId: 'claude-sonnet-4-6' },
    });
    expect(pinned.status).toBe('rate_limited');
    expect(pinned.session.runtime).toBe('claude');
    expect(pinned.modelFallback).toBeUndefined();
  });
});
