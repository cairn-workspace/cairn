import { type MachineAccountEntry, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  machine as machineTable,
  team as teamTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { selectCoordinatorAccount } from '../src/runtime/coordinator/coordinator-account.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { oarStreamStoreOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { workerAccountOnRunner } from '../src/runtime/oar/worker-dispatch-runner-selection.js';
import {
  bootServer,
  insertMachine,
  machineHeaders,
  machineToken,
  runnerConfirmingAccountChanges,
} from './helpers.js';

const TOKEN = 'owner-token-conversation-account';
const HOUR_MS = 60 * 60 * 1000;
const GEMINI = 'gemini-4-hydrogen';
const SONNET = 'claude-sonnet-5-5';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function used(gemini: number, thirdParty: number): Pick<MachineAccountEntry, 'usage'> {
  const resetsAt = new Date(Date.now() + HOUR_MS).toISOString();
  return {
    usage: {
      updatedAt: Date.now(),
      windows: [
        { name: 'gemini-weekly', id: 'gemini-weekly', usedPercent: gemini, resetsAt },
        { name: '3p-weekly', id: '3p-weekly', usedPercent: thirdParty, resetsAt },
      ],
    },
  };
}

function account(id: string, extra: Partial<MachineAccountEntry> = {}): MachineAccountEntry {
  return { id, label: id, state: 'signed-in', paused: false, hostLogin: true, ...extra };
}

function boot(accounts: MachineAccountEntry[], activeAccountId = 'acct-a') {
  const s = bootServer({ authToken: TOKEN });
  disposables.push(() => s.dispose());
  s.db
    .update(teamTable)
    .set({ automaticAccountSwitching: true })
    .where(eq(teamTable.id, s.team.id))
    .run();
  const machineId = insertMachine(s, {
    name: 'mac-mini',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      accounts: { antigravity: { activeAccountId, accounts } },
    },
  });
  const now = nowMs();
  s.db
    .insert(chief)
    .values({
      id: 'chief-1',
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
  for (const id of ['talk-1', 'talk-2']) {
    s.db
      .insert(chiefThread)
      .values({
        id,
        chiefId: 'chief-1',
        userId: s.user.id,
        teamId: s.team.id,
        projectId: id === 'talk-1' ? null : 'project-1',
        title: id,
        createdAt: now,
        updatedAt: now,
        sessionRuntime: 'antigravity',
        sessionId: `sess-${id}`,
        sessionOpenedAt: now,
      })
      .run();
  }
  const store = oarStreamStoreOf(s.ctx);
  const observers = new Set<(record: never) => void>();
  const runtime = {
    async installation() {
      return { kind: 'available', version: '1.0.0-fake' };
    },
    async session() {
      return {
        id: 'native',
        rawEvents(observer: (record: never) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async prompt() {
          for (const observer of [...observers]) {
            observer({
              kind: 'frame',
              seq: 0,
              receivedAt: Date.now(),
              sessionId: 'native',
              agentPath: [],
              body: {
                type: 'assistant',
                events: [
                  { kind: 'tool_call_started', callId: 'tc-1', tool: 'list_tasks', input: {} },
                  { kind: 'tool_call_ended', callId: 'tc-1', result: { ok: true }, isError: false },
                  { kind: 'text_delta', text: 'done' },
                  { kind: 'turn_ended', outcome: { kind: 'completed' } },
                ],
              },
            } as never);
          }
          return { kind: 'accepted' };
        },
        async dispose() {},
      };
    },
  };
  const supervisor = new OarCoordinatorSupervisor({
    box: s.secretBox,
    db: s.db,
    store,
    streamsDir: `${s.dataDir}/streams`,
    attachmentsDir: s.attachmentsDir,
    machineHub: s.machineHub,
    hub: s.hub,
    user: s.user,
    homeDir: s.dataDir,
    dataDir: s.dataDir,
    registry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: runtime as never } }),
    loadAppendSystemPrompt: () => null,
  });
  disposables.push(() => supervisor.disposeAll());

  const say = async (threadId: string, model: string) => {
    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'hello',
      runtime: 'antigravity',
      provider: 'antigravity',
      model,
    });
    expect(result.status).toBe('completed');
    return store.readSessionMetadata(result.sessionId)?.accountId;
  };
  const setAccounts = (next: MachineAccountEntry[]) => {
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          ...row!.capabilities!,
          accounts: { antigravity: { activeAccountId: activeAccount()!, accounts: next } },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();
  };
  const activeAccount = () =>
    s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get()?.capabilities
      ?.accounts?.antigravity?.activeAccountId;
  const notices = (threadId: string) =>
    s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .map((row) => JSON.stringify(row.content))
      .filter((content) => content.includes('account_switched'));
  return { s, machineId, store, notices, say, setAccounts, activeAccount };
}

describe('each conversation keeps its own account', () => {
  test('two conversations run on two accounts and the owner-picked account is untouched', async () => {
    const { s, machineId, say, activeAccount } = boot([
      account('acct-a', used(10, 100)),
      account('acct-b', used(10, 10)),
    ]);
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
    expect(await say('talk-1', SONNET)).toBe('acct-b');
    expect(await say('talk-2', GEMINI)).toBe('acct-a');
    expect(await say('talk-1', SONNET)).toBe('acct-b');
    expect(activeAccount()).toBe('acct-a');
  });

  test('a conversation does not move back when the first account recovers', async () => {
    const { say, setAccounts } = boot([
      account('acct-a', used(10, 100)),
      account('acct-b', used(10, 10)),
    ]);
    expect(await say('talk-1', SONNET)).toBe('acct-b');
    setAccounts([account('acct-a', used(0, 0)), account('acct-b', used(10, 95))]);
    expect(await say('talk-1', SONNET)).toBe('acct-b');
    expect(await say('talk-2', SONNET)).toBe('acct-a');
  });

  test('it moves at the next turn once its account cannot run the model', async () => {
    const { say, setAccounts } = boot([
      account('acct-a', used(10, 10)),
      account('acct-b', used(10, 10)),
    ]);
    expect(await say('talk-1', SONNET)).toBe('acct-a');
    setAccounts([account('acct-a', used(10, 100)), account('acct-b', used(10, 10))]);
    expect(await say('talk-1', SONNET)).toBe('acct-b');
  });

  test('picking an account in settings moves the conversations at their next turn', async () => {
    const { s, machineId, say, activeAccount, notices } = boot([
      account('acct-a'),
      account('acct-b'),
    ]);
    expect(await say('talk-1', GEMINI)).toBe('acct-a');
    const runner = runnerConfirmingAccountChanges(s, machineId);
    disposables.push(runner.release);
    const response = await s.app.request(
      `/api/teams/${s.team.id}/machines/${machineId}/accounts/antigravity/active`,
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: 'acct-b' }),
      },
    );
    expect(response.status).toBe(200);
    expect(activeAccount()).toBe('acct-b');
    expect(await say('talk-1', GEMINI)).toBe('acct-b');
    expect(notices('talk-1')).toHaveLength(0);
  });
});

describe('an account change is noted in the conversation it happened in', () => {
  const roomy = [account('acct-a', used(10, 10)), account('acct-b', used(10, 10))];

  test('a project conversation that has to move says so there, once, and the main one stays quiet', async () => {
    const { say, setAccounts, notices } = boot(roomy);
    await say('talk-1', GEMINI);
    await say('talk-2', SONNET);
    setAccounts([account('acct-a', used(10, 100)), account('acct-b', used(10, 10))]);
    await say('talk-2', SONNET);
    await say('talk-2', SONNET);
    await say('talk-1', GEMINI);
    expect(notices('talk-2')).toHaveLength(0);
    expect(notices('talk-1')).toHaveLength(0);
  });

  test('nothing is said when the user changed the model and the new one runs on another account', async () => {
    const { say, notices } = boot([
      account('acct-a', used(10, 100)),
      account('acct-b', used(20, 10)),
    ]);
    expect(await say('talk-1', GEMINI)).toBe('acct-a');
    expect(await say('talk-1', SONNET)).toBe('acct-b');
    expect(notices('talk-1')).toHaveLength(0);
  });
});

describe('a new conversation or task avoids an account that is nearly used up', () => {
  const pick = (accounts: MachineAccountEntry[], model: string) => {
    const { s, machineId } = boot(accounts);
    const runner = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get()!;
    const talk = selectCoordinatorAccount(
      { db: s.db, homeDir: undefined },
      { teamId: s.team.id, runtime: 'antigravity', model },
    );
    const task = workerAccountOnRunner(
      { db: s.db, teamId: s.team.id },
      runner as never,
      'antigravity',
      model,
    );
    return [talk.kind === 'selected' ? talk.account.id : talk.kind, task];
  };

  test('from 90 percent on, another account is used first', () => {
    const pool = [account('acct-a', used(10, 92)), account('acct-b', used(10, 10))];
    expect(pick(pool, SONNET)).toEqual(['acct-b', 'acct-b']);
    expect(pick(pool, GEMINI)).toEqual(['acct-a', 'acct-a']);
  });

  test('when every account is nearly used up, the picked one still runs', () => {
    const pool = [account('acct-a', used(10, 92)), account('acct-b', used(10, 95))];
    expect(pick(pool, SONNET)).toEqual(['acct-a', 'acct-a']);
  });

  test('a signed-out picked account is skipped', () => {
    const pool = [account('acct-a', { state: 'signed-out' }), account('acct-b')];
    expect(pick(pool, GEMINI)).toEqual(['acct-b', 'acct-b']);
  });
});

test('running out of Sonnet moves the Sonnet task and leaves an idle Gemini task where it is', async () => {
  const { s, machineId, store, activeAccount } = boot([account('acct-a'), account('acct-b')]);
  const frames: Array<Parameters<Parameters<typeof s.machineHub.subscribeMachine>[2]>[0]> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
      frames.push(frame);
    }),
  );
  const token = machineToken(s, machineId);
  const report = (sessionId: string, path: string, body: Record<string, unknown>) =>
    s.app.request(`/api/machine/oar/sessions/${sessionId}/${path}`, {
      method: 'POST',
      headers: machineHeaders(token),
      body: JSON.stringify({ sessionId, runEpoch: 1, ...body }),
    });
  const start = async (name: string, model: string) => {
    const response = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        machineId,
        runtime: 'antigravity',
        prompt: `Task ${name}`,
        clientMessageId: name,
      }),
    });
    expect(response.status).toBe(200);
    const { workerSessionId } = (await response.json()) as { workerSessionId: string };
    store.writeSessionMetadata(workerSessionId, {
      ...store.readSessionMetadata(workerSessionId),
      model,
    });
    await report(workerSessionId, 'status', { status: 'active', runtimeSessionId: `rt-${name}` });
    return workerSessionId;
  };
  const gemini = await start('gemini-task', GEMINI);
  await report(gemini, 'status', { status: 'warm_idle', runtimeSessionId: 'rt-gemini-task' });
  const sonnet = await start('sonnet-task', SONNET);
  await report(sonnet, 'append', {
    records: [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'error',
        payload: { failure: 'quota', status: 429, reason: '429 usage limit reached' },
      },
    ],
  });
  await report(sonnet, 'status', { status: 'failed', runtimeSessionId: 'rt-sonnet-task' });

  expect(store.readSessionMetadata(sonnet)?.accountId).toBe('acct-b');
  expect(store.readSessionMetadata(gemini)?.accountId).toBe('acct-a');
  expect(frames.filter((f) => f.type === 'oar.worker' && f.sessionId === gemini)).toHaveLength(1);
  expect(activeAccount()).toBe('acct-b');
});
