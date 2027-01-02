import {
  ACCOUNT_SWITCH_EVENT,
  parseStoredCapabilities,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { settleAutomaticAccountSwitchOnTurnEnd } from '../src/accounts/providers/automatic-account-switch.js';
import { machine, project, session, team } from '../src/db/schema.js';
import { oarControlPlaneDepsOf } from '../src/routes/oar-streams/shared.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../src/runtime/oar/oar-worker-dispatch-context.js';
import {
  bootServer,
  insertMachine,
  runnerConfirmingAccountChanges,
  seedRoute,
  type TestServer,
} from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const MODEL = 'claude-sonnet-5-5';

const usageOf = (reading: { readonly used: number; readonly at: number }) => ({
  updatedAt: reading.at,
  windows: [
    {
      id: '3p-weekly',
      name: '3p-weekly',
      label: 'Weekly',
      usedPercent: reading.used,
      resetsAt: new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString(),
    },
  ],
});

type Readings = Readonly<Record<string, { readonly used: number; readonly at: number }>>;

async function stoppedByQuota(ids: readonly string[], readings: Readings = {}) {
  const s = bootServer();
  const teamId = s.team.id;
  const now = Date.now();
  s.db.update(team).set({ automaticAccountSwitching: true }).where(eq(team.id, teamId)).run();
  s.db
    .insert(project)
    .values({
      id: 'p-handoff',
      teamId,
      name: 'Handoff',
      repoKind: 'github',
      githubRepo: 'cairn-workspace/cairn',
      baseBranch: 'main',
    })
    .run();
  const machineId = insertMachine(s, {
    name: 'Mac',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      accounts: {
        antigravity: {
          activeAccountId: 'acct-a',
          accounts: ['a', 'b', 'c', 'd'].map((name) => ({
            id: `acct-${name}`,
            label: `${name}@cairn.test`,
            state: 'signed-in',
            paused: false,
            usage: usageOf(readings[name] ?? { used: 0, at: now }),
          })),
        },
      },
    },
  });
  disposables.push(runnerConfirmingAccountChanges(s, machineId).release);
  const store = oarStreamStoreOf(s.ctx);
  for (const id of ids) {
    s.db
      .insert(session)
      .values({
        id,
        teamId,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
        projectId: 'p-handoff',
        status: 'failed',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    store.writeSessionMetadata(id, {
      prompt: 'Simplify the settings page',
      model: MODEL,
      accountId: 'acct-a',
      projectId: 'p-handoff',
    });
    await store.appendServerOwned({
      sessionId: id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now,
          kind: 'tool',
          payload: {
            callId: 't1',
            tool: 'run_command',
            input: JSON.stringify({ CommandLine: 'git rm apps/nsh/src/TidyUp.tsx' }),
            result: 'ok',
          },
        },
        {
          oarSeq: 1,
          at: now,
          kind: 'error',
          payload: {
            event: 'turn_ended',
            outcome: 'failed',
            failure: 'quota',
            reason: 'Quota reached.',
          },
        },
      ],
    });
  }
  return { s, store, machineId };
}

function settle(s: TestServer, store: ReturnType<typeof oarStreamStoreOf>, id: string) {
  const row = s.db.select().from(session).where(eq(session.id, id)).get();
  if (row === undefined) throw new Error(`no session ${id}`);
  return settleAutomaticAccountSwitchOnTurnEnd(s.ctx, {
    row,
    runEpoch: 1,
    reportedStatus: 'failed',
    store,
    dispatchDeps: oarWorkerDispatchOf(s.ctx),
    quotaDeps: oarControlPlaneDepsOf(s.ctx),
    recordFailure: () => {},
  });
}

function storedAccounts(s: TestServer, machineId: string) {
  const row = s.db.select().from(machine).where(eq(machine.id, machineId)).get();
  const capabilities = parseStoredCapabilities(row?.capabilities);
  if (!capabilities?.accounts?.antigravity) throw new Error('no accounts stored');
  return { capabilities, pool: capabilities.accounts.antigravity };
}

/** Stands in for the computer: it reads the asked account and reports what is really left. */
function answersReadings(
  s: TestServer,
  machineId: string,
  real: Readonly<Record<string, number>>,
  outcome: { readonly failed: boolean } = { failed: false },
) {
  const asked: string[] = [];
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
    if (frame.type !== 'machine.account.ensure_quota_fresh') return;
    for (const id of frame.accountIds ?? []) {
      asked.push(id);
      const { capabilities, pool } = storedAccounts(s, machineId);
      const accounts = pool.accounts.map((entry) =>
        entry.id === id
          ? outcome.failed
            ? {
                ...entry,
                quotaSync: {
                  refreshing: false,
                  lastAttemptAt: Date.now(),
                  lastError: 'failed' as const,
                },
              }
            : { ...entry, usage: usageOf({ used: real[id.slice(-1)] ?? 0, at: Date.now() }) }
          : entry,
      );
      s.db
        .update(machine)
        .set({
          capabilities: {
            ...capabilities,
            accounts: { ...capabilities.accounts, antigravity: { ...pool, accounts } },
          },
        })
        .where(eq(machine.id, machineId))
        .run();
    }
  });
  disposables.push(release);
  return asked;
}

function switchOf(store: ReturnType<typeof oarStreamStoreOf>, id: string) {
  return store
    .readAll(id)
    .map((record) => record.payload as { event?: string; summary?: string; toAccountId?: string })
    .find((payload) => payload.event === ACCOUNT_SWITCH_EVENT);
}

describe('what the next account gets when a task runs out of quota', () => {
  test('the summary model of the running app writes the brief', async () => {
    const { s, store } = await stoppedByQuota(['sess-brief']);
    seedRoute(s, 'coordinator', { provider: 'antigravity', modelId: MODEL });
    const runOneShot = vi.fn(async (_request: { prompt: string }) => ({
      text: 'Removed the tidy-up page. Next: remove its strings and open the pull request.',
    }));
    Object.assign(s.ctx, { oarCoordinatorSupervisor: { runOneShot } });
    expect((await settle(s, store, 'sess-brief'))?.kind).toBe('switched');
    expect(runOneShot).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'oar-handoff' }));
    expect(switchOf(store, 'sess-brief')?.summary).toContain('Next: remove its strings');
    const prompt = runOneShot.mock.calls[0]?.[0].prompt;
    expect(prompt).toContain('use no tools');
    expect(prompt).toContain('The workspace changes are not known here.');
    expect(prompt).toContain('git rm apps/nsh/src/TidyUp.tsx');
  });

  test('without a summary model the brief still names the commands that ran', async () => {
    const { s, store } = await stoppedByQuota(['sess-plain']);
    expect((await settle(s, store, 'sess-plain'))?.kind).toBe('switched');
    expect(switchOf(store, 'sess-plain')?.summary).toContain('git rm apps/nsh/src/TidyUp.tsx');
  });

  test('the chosen account is read again, and one that other tasks used up is passed over', async () => {
    const old = Date.now() - 2 * 60 * 60_000;
    const { s, store, machineId } = await stoppedByQuota(['sess-old'], {
      b: { used: 5, at: old },
      c: { used: 40, at: old },
      d: { used: 90, at: old },
    });
    const asked = answersReadings(s, machineId, { b: 100, c: 45, d: 90 });
    expect((await settle(s, store, 'sess-old'))?.kind).toBe('switched');
    expect(asked).toEqual(['acct-b', 'acct-c', 'acct-d']);
    expect(switchOf(store, 'sess-old')?.toAccountId).toBe('acct-c');
    const kept = storedAccounts(s, machineId).pool.accounts.find((entry) => entry.id === 'acct-b');
    expect(kept?.usage?.windows[0]?.usedPercent).toBe(100);
  });

  test('a read that fails does not hold the task: the stored reading decides', async () => {
    const old = Date.now() - 2 * 60 * 60_000;
    const { s, store, machineId } = await stoppedByQuota(['sess-failed'], {
      b: { used: 5, at: old },
      c: { used: 40, at: old },
      d: { used: 90, at: old },
    });
    answersReadings(s, machineId, {}, { failed: true });
    const began = Date.now();
    expect((await settle(s, store, 'sess-failed'))?.kind).toBe('switched');
    expect(switchOf(store, 'sess-failed')?.toAccountId).toBe('acct-b');
    expect(Date.now() - began).toBeLessThan(4_000);
  });

  test('a reading less than a minute old is taken as it is', async () => {
    const { s, store, machineId } = await stoppedByQuota(['sess-new']);
    const asked = answersReadings(s, machineId, {});
    expect((await settle(s, store, 'sess-new'))?.kind).toBe('switched');
    expect(asked).toEqual([]);
  });

  test('tasks that run out together go to different accounts', async () => {
    const ids = ['sess-1', 'sess-2', 'sess-3'];
    const { s, store } = await stoppedByQuota(ids);
    await Promise.all(ids.map((id) => settle(s, store, id)));
    expect(new Set(ids.map((id) => switchOf(store, id)?.toAccountId)).size).toBe(3);
  });
});
