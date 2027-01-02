import {
  CHIEF_TURN_ERROR_KIND,
  type MachineAccountEntry,
  type MachineStreamEvent,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, onTestFinished, test } from 'vitest';
import { applyOarQuotaWait, sweepQuotaWaitSteps } from '../src/accounts/providers/quota-wait.js';
import { chiefMessage, chiefThread, coordinatorInput, machine, session } from '../src/db/schema.js';
import { renewAccountReadings } from '../src/machines/machine-account-quota-ensure-fresh.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { sweepCoordinatorQuotaRetries } from '../src/runtime/coordinator/coordinator-quota-resume.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { oarStreamStoreOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { bootServer, insertMachine, seedRoute } from './helpers.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const MODEL = 'claude-sonnet-5-5';

const account = (
  id: string,
  used: number,
  readAt: number,
  extra: Partial<MachineAccountEntry> = {},
): MachineAccountEntry => ({
  id,
  label: `${id}@cairn.test`,
  state: 'signed-in',
  paused: false,
  usage: {
    updatedAt: readAt,
    windows: [
      {
        id: '3p-weekly',
        name: '3p-weekly',
        usedPercent: used,
        durationMs: 7 * DAY,
        resetsAt: new Date(used >= 100 ? readAt + DAY : readAt + 7 * DAY).toISOString(),
      },
    ],
  },
  ...extra,
});

function world(accounts: readonly MachineAccountEntry[]) {
  const s = bootServer({ authToken: null });
  onTestFinished(() => s.dispose());
  const store = (list: readonly MachineAccountEntry[]) => ({
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    antigravity: { installed: true, authenticated: true },
    accounts: { antigravity: { activeAccountId: list[0]?.id ?? '', accounts: [...list] } },
  });
  const machineId = insertMachine(s, { name: 'Mac', kind: 'local', capabilities: store(accounts) });
  const asked: string[][] = [];
  const dispatched: string[] = [];
  const release = s.machineHub.subscribeMachine(
    s.team.id,
    machineId,
    (event: MachineStreamEvent) => {
      if (event.type === 'machine.account.ensure_quota_fresh')
        asked.push([...(event.accountIds ?? [])]);
      if (event.type === 'oar.worker') dispatched.push(event.sessionId);
    },
  );
  onTestFinished(release);
  const read = (list: readonly MachineAccountEntry[]) =>
    s.db
      .update(machine)
      .set({ capabilities: store(list) })
      .where(eq(machine.id, machineId))
      .run();
  return { s, machineId, asked, dispatched, read };
}

type World = ReturnType<typeof world>;

function waitingTask(
  { s, machineId }: World,
  now: number,
  runtime: 'antigravity' | 'codex' = 'antigravity',
) {
  const id = 'sess-waits';
  s.db
    .insert(session)
    .values({
      id,
      teamId: s.team.id,
      kind: 'worker',
      runtime,
      machineId,
      status: 'active',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  oarStreamStoreOf(s.ctx).writeSessionMetadata(id, {
    prompt: 'Simplify the settings page',
    model: MODEL,
    accountId: 'a',
  });
  const deps = { ...s.svc, machineHub: s.machineHub, oarWorkers: () => oarWorkerDispatchOf(s.ctx) };
  applyOarQuotaWait(deps, {
    sessionId: id,
    teamId: s.team.id,
    block: {
      providerId: runtime,
      kind: 'quota',
      label: 'Antigravity',
      reason: 'Resets in 25h0m47s.',
    },
    resetsAt: now + DAY,
  });
  return { id, sweep: (at: number) => sweepQuotaWaitSteps(deps, at) };
}

test('a waiting task goes on when quota comes back before the announced time', async () => {
  const now = Date.now();
  const w = world([account('a', 100, now - 11 * MIN)]);
  const task = waitingTask(w, now);

  await task.sweep(now);
  expect(w.asked).toEqual([['a']]);
  expect(w.dispatched).toEqual([]);

  w.read([account('a', 0, now + 15_000)]);
  await task.sweep(now + 20_000);
  expect(w.dispatched).toEqual([task.id]);

  await task.sweep(now + 20 * MIN);
  expect(w.asked).toHaveLength(1);
});

test('one account is read a minute, the one read longest ago first, each every ten minutes', async () => {
  const now = Date.now();
  const w = world([
    account('recent', 100, now - 10 * MIN + 1),
    account('old', 100, now - 20 * MIN),
    account('older', 100, now - 30 * MIN),
    account('tried', 100, now - 40 * MIN, {
      quotaSync: { refreshing: false, lastAttemptAt: now - 5 * MIN },
    }),
    account('out', 100, now - 50 * MIN, { state: 'signed-out' }),
  ]);
  const task = waitingTask(w, now);

  await task.sweep(now);
  await task.sweep(now + MIN - 1);
  expect(w.asked).toEqual([['older']]);

  w.read([
    account('recent', 100, now - 10 * MIN + 1),
    account('old', 100, now - 20 * MIN),
    account('older', 100, now),
  ]);
  await task.sweep(now + MIN);
  expect(w.asked).toEqual([['older'], ['old']]);
});

test('work of a runner that reads its quota by itself asks for nothing', async () => {
  const now = Date.now();
  const w = world([account('a', 100, now - 30 * MIN)]);
  await waitingTask(w, now, 'codex').sweep(now);
  expect(w.asked).toEqual([]);
});

function waitingChat({ s }: World, failedAt: number, now: number) {
  seedRoute(s, 'coordinator', { provider: 'antigravity', modelId: MODEL });
  const threadId = 'chat-waits';
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: ensureChief(s.svc, s.team.id).id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'waits',
      createdAt: failedAt - MIN,
      updatedAt: failedAt - MIN,
      sessionId: 'chat-session',
      sessionOpenedAt: failedAt - MIN,
      activeRun: null,
    })
    .run();
  s.db
    .insert(chiefMessage)
    .values([
      { id: 'asked', threadId, role: 'user', content: 'go on', createdAt: failedAt - 2 },
      {
        id: 'chief-err-step-1',
        threadId,
        role: 'system',
        content: JSON.stringify({
          kind: CHIEF_TURN_ERROR_KIND,
          message: `Third-party quota reached. Resets at ${new Date(now + DAY).toISOString()}`,
          failureCode: 'quota',
          provider: 'antigravity',
          model: MODEL,
        }),
        createdAt: failedAt,
      },
    ])
    .run();
  s.db
    .insert(coordinatorInput)
    .values({
      id: 'input-1',
      threadId,
      stepId: 'step-1',
      kind: 'initial',
      content: 'go on',
      ownerMessageIds: ['asked'],
      state: 'consumed',
      entryId: 'entry-1',
      createdAt: failedAt - 1,
    })
    .run();
  const deps = { ...s.svc, machineHub: s.machineHub };
  return {
    sweep: (at: number) => sweepCoordinatorQuotaRetries(deps, at),
    rerun: () =>
      s.db
        .select()
        .from(coordinatorInput)
        .all()
        .filter((row) => row.state === 'pending').length,
  };
}

test('a waiting chat asks for a new reading, and goes on when it shows quota', () => {
  const now = Date.now();
  const w = world([account('a', 100, now - 30 * MIN)]);
  const chat = waitingChat(w, now - 5 * MIN, now);

  chat.sweep(now);
  expect(w.asked).toEqual([['a']]);
  expect(chat.rerun()).toBe(0);

  w.read([account('a', 0, now + 15_000)]);
  chat.sweep(now + 20_000);
  expect(chat.rerun()).toBe(1);
});

test('a reading from before the failure does not restart a chat', () => {
  const now = Date.now();
  const w = world([account('a', 0, now - 30 * MIN)]);
  const chat = waitingChat(w, now - 5 * MIN, now);
  chat.sweep(now);
  expect(chat.rerun()).toBe(0);
  expect(w.asked).toEqual([['a']]);
});

test('a read for one account waits only as long as its runner works on it', async () => {
  const now = Date.now();
  const w = world([account('a', 100, now - 2 * MIN), account('b', 100, now - 30_000)]);
  const wait = renewAccountReadings(w.s.ctx, {
    teamId: w.s.team.id,
    machineId: w.machineId,
    vendor: 'antigravity',
    accountIds: ['a', 'b'],
  });
  expect(w.asked).toEqual([['a']]);
  await wait('b');

  const reading = { refreshing: true, lastAttemptAt: now + 1 };
  w.read([account('a', 100, now - 2 * MIN, { quotaSync: reading }), account('b', 100, now)]);
  let done = false;
  const waited = wait('a').then(() => {
    done = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(done).toBe(false);
  w.read([
    account('a', 100, now - 2 * MIN, { quotaSync: { ...reading, refreshing: false } }),
    account('b', 100, now),
  ]);
  await waited;
});

test('only Antigravity accounts are read on request', () => {
  const now = Date.now();
  const w = world([account('a', 100, now - 2 * MIN)]);
  renewAccountReadings(w.s.ctx, {
    teamId: w.s.team.id,
    machineId: w.machineId,
    vendor: 'codex',
    accountIds: ['a'],
  });
  expect(w.asked).toEqual([]);
});
