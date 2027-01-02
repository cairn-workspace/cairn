import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  RawEvent,
  Runtime,
  SessionOptions,
} from '@cairn/oar-runtime';
import type { MachineAccountEntry, MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { retireRunnerAccountOnQuota } from '../src/accounts/providers/account-switch-effects.js';
import {
  chief,
  chiefThread,
  machine as machineTable,
  team as teamTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { selectCoordinatorAccount } from '../src/runtime/coordinator/coordinator-account.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

const HOUR_MS = 60 * 60 * 1000;

function account(id: string, extra: Partial<MachineAccountEntry> = {}): MachineAccountEntry {
  return { id, label: `Gemini ${id}`, state: 'signed-in', paused: false, ...extra };
}

function seedLocalMachine(
  s: TestServer,
  accounts: MachineAccountEntry[],
  activeAccountId: string,
): string {
  insertMachine(s, { name: 'tw-dev-bare', kind: 'local' });
  const machineId = insertMachine(s, {
    name: 'tw-dev',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      antigravity: { installed: true, authenticated: true },
      accounts: { antigravity: { activeAccountId, accounts } },
    },
  });
  for (const entry of accounts) {
    mkdirSync(join(s.dataDir, 'accounts', 'antigravity', entry.id, '.gemini'), {
      recursive: true,
    });
  }
  return machineId;
}

type PromptScript = (input: string, emit: (event: RawEvent) => void) => 'ok' | 'quota';

function fakeAntigravity(script: PromptScript) {
  const opened: SessionOptions[] = [];
  const prompts: string[] = [];
  const runtime = {
    async installation() {
      return { kind: 'available', version: '1.0.0-fake' } as never;
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      opened.push(options);
      const observers = new Set<(record: RawEvent) => void>();
      let seq = 0;
      const emit = (record: RawEvent) => {
        for (const observer of observers) observer(record);
      };
      const frame = (events: unknown[]) =>
        emit({
          kind: 'frame',
          seq: seq++,
          receivedAt: Date.now(),
          sessionId: `native-${opened.length}`,
          agentPath: [],
          body: { type: 'assistant', events },
        } as never);
      return {
        id: `native-${opened.length}`,
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async prompt(input: string): Promise<ControlOutcome> {
          prompts.push(input);
          if (script(input, emit) === 'quota') {
            frame([
              {
                kind: 'turn_ended',
                outcome: {
                  kind: 'failed',
                  failure: 'quota',
                  status: 429,
                  reason: 'You have exhausted your capacity on this model.',
                },
              },
            ]);
          } else {
            frame([
              {
                kind: 'tool_call_started',
                callId: `tc-${prompts.length}`,
                tool: 'list_tasks',
                input: {},
              },
              {
                kind: 'tool_call_ended',
                callId: `tc-${prompts.length}`,
                result: { ok: true },
                isError: false,
              },
              { kind: 'text_delta', text: 'done' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          }
          return { kind: 'accepted' } as never;
        },
        async deliver() {
          return { landed: 'steered' };
        },
        async dispose() {},
      };
    },
  } as never;
  return { runtime, opened, prompts };
}

function seedChiefThread(s: TestServer): string {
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
  s.db
    .insert(chiefThread)
    .values({
      id: 'chief-thread-1',
      chiefId: 'chief-1',
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'antigravity',
      sessionId: 'sess-chief-thread-1',
      sessionOpenedAt: now,
    })
    .run();
  return 'chief-thread-1';
}

function boot(autoSwitch: boolean) {
  const s = bootServer({ authToken: 'owner-token-coordinator-account' });
  disposables.push(() => s.dispose());
  s.db
    .update(teamTable)
    .set({ automaticAccountSwitching: autoSwitch })
    .where(eq(teamTable.id, s.team.id))
    .run();
  seedRoute(s, 'coordinator', { provider: 'antigravity', modelId: 'gemini-4-hydrogen' });
  return s;
}

function supervisorFor(s: TestServer, runtime: Runtime) {
  const streamsDir = join(s.dataDir, 'streams');
  const store = new OarStreamStore({ db: s.db, streamsDir });
  const supervisor = new OarCoordinatorSupervisor({
    box: s.secretBox,
    db: s.db,
    store,
    streamsDir,
    attachmentsDir: s.attachmentsDir,
    machineHub: s.machineHub,
    hub: s.hub,
    user: s.user,
    homeDir: s.dataDir,
    dataDir: s.dataDir,
    registry: createCoordinatorRuntimeRegistry({ overrides: { antigravity: runtime } }),
    loadAppendSystemPrompt: () => null,
  });
  disposables.push(() => supervisor.disposeAll());
  return { supervisor, store };
}

function turn(s: TestServer, threadId: string) {
  return {
    teamId: s.team.id,
    threadId,
    kind: 'user' as const,
    prompt: 'status?',
    runtime: 'antigravity' as const,
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
  };
}

describe('Coordinator runs on a Cairn-managed account', () => {
  test('it takes the first usable managed account, not the host login or a paused one', async () => {
    const s = boot(true);
    const machineId = seedLocalMachine(
      s,
      [
        account('acct-a', { state: 'limited', limitedUntil: Date.now() + HOUR_MS }),
        account('acct-p', { paused: true }),
        account('acct-b'),
      ],
      'acct-a',
    );
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
    const fake = fakeAntigravity(() => 'ok');
    const { supervisor, store } = supervisorFor(s, fake.runtime);
    const threadId = seedChiefThread(s);

    const result = await supervisor.runTurn(turn(s, threadId));

    expect(result.status).toBe('completed');
    expect(store.readSessionMetadata(result.sessionId)?.accountId).toBe('acct-b');
    expect(fake.opened[0]?.env?.GEMINI_HOME).toBe(
      join(s.dataDir, 'accounts', 'antigravity', 'acct-b', '.gemini'),
    );
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    expect(row?.capabilities?.accounts?.antigravity?.activeAccountId).toBe('acct-a');
  });

  test('a quota-exhausted error switches to the next account and the same turn finishes there', async () => {
    const s = boot(true);
    const machineId = seedLocalMachine(s, [account('acct-a'), account('acct-b')], 'acct-a');
    const frames: MachineStreamEvent[] = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
        frames.push(frame);
      }),
    );
    let calls = 0;
    const fake = fakeAntigravity(() => (++calls === 1 ? 'quota' : 'ok'));
    const { supervisor, store } = supervisorFor(s, fake.runtime);
    const threadId = seedChiefThread(s);

    const result = await supervisor.runTurn(turn(s, threadId));

    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('done');
    expect(fake.prompts).toHaveLength(2);
    expect(fake.opened.map((o) => o.env?.GEMINI_HOME)).toEqual([
      join(s.dataDir, 'accounts', 'antigravity', 'acct-a', '.gemini'),
      join(s.dataDir, 'accounts', 'antigravity', 'acct-b', '.gemini'),
    ]);
    expect(store.readSessionMetadata(result.sessionId)?.accountId).toBe('acct-b');
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: 'machine.account.patch',
        vendor: 'antigravity',
        accountId: 'acct-a',
      }),
    );
    expect(frames.map((frame) => frame.type)).toContain('machine.account.set_active');
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    expect(row?.capabilities?.accounts?.antigravity?.activeAccountId).toBe('acct-b');
  });

  test('with every account exhausted the owner sees a named quota state with the reset time and no turn is sent', async () => {
    const s = boot(true);
    const soon = Date.now() + 2 * HOUR_MS;
    const later = Date.now() + 5 * HOUR_MS;
    seedLocalMachine(
      s,
      [
        account('acct-a', { state: 'limited', limitedUntil: later }),
        account('acct-b', { state: 'limited', limitedUntil: soon }),
      ],
      'acct-a',
    );
    const fake = fakeAntigravity(() => 'ok');
    const { supervisor } = supervisorFor(s, fake.runtime);
    const threadId = seedChiefThread(s);

    const result = await supervisor.runTurn(turn(s, threadId));

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/quota exhausted on every account/);
    expect(fake.prompts).toHaveLength(0);
    const response = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`, {
      headers: { authorization: 'Bearer owner-token-coordinator-account' },
    });
    const body = (await response.json()) as {
      chief: { outage?: { reason: string; retryAt: number | null } | null };
    };
    expect(body.chief.outage).toMatchObject({ reason: 'quota', retryAt: soon });
  });

  test('a quota error on the last usable account parks the turn with the named state instead of looping', async () => {
    const s = boot(true);
    seedLocalMachine(s, [account('acct-a')], 'acct-a');
    const fake = fakeAntigravity(() => 'quota');
    const { supervisor } = supervisorFor(s, fake.runtime);
    const threadId = seedChiefThread(s);

    const result = await supervisor.runTurn(turn(s, threadId));

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/quota exhausted on every account/);
    expect(fake.prompts).toHaveLength(1);
    const response = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`, {
      headers: { authorization: 'Bearer owner-token-coordinator-account' },
    });
    const body = (await response.json()) as { chief: { outage?: { reason: string } | null } };
    expect(body.chief.outage).toMatchObject({ reason: 'quota' });
  });

  const prodShapedAccount = (now: number): MachineAccountEntry => ({
    id: 'acct_645c7cfe660a',
    label: 'Antigravity',
    identity: 'owner@example.com',
    state: 'signed-in',
    plan: 'Google AI Ultra',
    paused: true,
    usage: {
      updatedAt: now,
      windows: [
        {
          name: 'gemini-weekly',
          id: 'gemini-weekly',
          durationMs: 604_800_000,
          scope: { kind: 'models', name: 'Gemini Models' },
          usedPercent: 37.8,
          resetsAt: new Date(now + 4 * 24 * HOUR_MS).toISOString(),
        },
        {
          name: 'gemini-5h',
          id: 'gemini-5h',
          durationMs: 18_000_000,
          scope: { kind: 'models', name: 'Gemini Models' },
          usedPercent: 2.6,
          resetsAt: new Date(now + HOUR_MS).toISOString(),
        },
        {
          name: '3p-weekly',
          id: '3p-weekly',
          durationMs: 604_800_000,
          scope: { kind: 'models', name: 'Claude and GPT models' },
          usedPercent: 100,
          resetsAt: new Date(now + 4 * 24 * HOUR_MS).toISOString(),
        },
        {
          name: '3p-5h',
          id: '3p-5h',
          durationMs: 18_000_000,
          scope: { kind: 'models', name: 'Claude and GPT models' },
          usedPercent: 0,
        },
      ],
    },
  });

  test('the sole paused account with only the third-party window used up runs a Gemini Coordinator', async () => {
    const s = boot(true);
    seedLocalMachine(s, [prodShapedAccount(Date.now())], 'acct_645c7cfe660a');
    const fake = fakeAntigravity(() => 'ok');
    const { supervisor } = supervisorFor(s, fake.runtime);
    const threadId = seedChiefThread(s);

    const result = await supervisor.runTurn(turn(s, threadId));

    expect(result.status).toBe('completed');
    expect(fake.prompts).toHaveLength(1);
    const response = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`, {
      headers: { authorization: 'Bearer owner-token-coordinator-account' },
    });
    const body = (await response.json()) as { chief: { outage?: unknown } };
    expect(body.chief.outage ?? null).toBeNull();
  });

  test('the same account is exhausted for a third-party model', () => {
    const s = boot(true);
    const now = Date.now();
    seedLocalMachine(s, [prodShapedAccount(now)], 'acct_645c7cfe660a');
    const deps = { db: s.db, homeDir: undefined };
    const team = { teamId: s.team.id, runtime: 'antigravity' as const, now };

    expect(selectCoordinatorAccount(deps, { ...team, model: 'gemini-4-hydrogen' }).kind).toBe(
      'selected',
    );
    expect(selectCoordinatorAccount(deps, { ...team, model: 'claude-sonnet-5-5' })).toMatchObject({
      kind: 'exhausted',
      pausedAlternatives: false,
      retryAt: Date.parse(prodShapedAccount(now).usage?.windows[2]?.resetsAt ?? ''),
    });
  });

  test('a used-up active account beside a paused spare shows the paused state, not a quota state', async () => {
    const s = boot(true);
    seedLocalMachine(
      s,
      [
        account('acct-a', { state: 'limited', limitedUntil: Date.now() + 2 * HOUR_MS }),
        account('acct-b', { paused: true }),
      ],
      'acct-a',
    );
    const fake = fakeAntigravity(() => 'ok');
    const { supervisor } = supervisorFor(s, fake.runtime);
    const threadId = seedChiefThread(s);

    const result = await supervisor.runTurn(turn(s, threadId));

    expect(result.status).toBe('failed');
    expect(fake.prompts).toHaveLength(0);
    const response = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`, {
      headers: { authorization: 'Bearer owner-token-coordinator-account' },
    });
    const body = (await response.json()) as { chief: { outage?: { reason: string } | null } };
    expect(body.chief.outage).toMatchObject({ reason: 'paused' });
  });

  test('a third-party quota failure on the account leaves the Gemini Coordinator on it', () => {
    const s = boot(true);
    const now = Date.now();
    const machineId = seedLocalMachine(s, [account('acct-a')], 'acct-a');
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    if (row === undefined) throw new Error('machine row missing');
    const frames: MachineStreamEvent[] = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
        frames.push(frame);
      }),
    );

    retireRunnerAccountOnQuota(
      { db: s.db, hub: s.hub, machineHub: s.machineHub },
      {
        machineRow: row,
        caps: row.capabilities,
        vendor: 'antigravity',
        fromAccountId: 'acct-a',
        nextAccount: null,
        model: 'claude-sonnet-5-5',
        resetsAt: now + 2 * HOUR_MS,
        now,
      },
    );

    const deps = { db: s.db, homeDir: undefined };
    const team = { teamId: s.team.id, runtime: 'antigravity' as const, now };
    expect(selectCoordinatorAccount(deps, { ...team, model: 'gemini-4-hydrogen' }).kind).toBe(
      'selected',
    );
    expect(selectCoordinatorAccount(deps, { ...team, model: 'claude-sonnet-5-5' }).kind).toBe(
      'exhausted',
    );
    expect(selectCoordinatorAccount(deps, { ...team, model: undefined }).kind).toBe('exhausted');
    expect(frames).toContainEqual(
      expect.objectContaining({ type: 'machine.account.patch', quotaGroup: '3p' }),
    );
  });

  test('a quota failure with no known model holds the whole account', () => {
    const s = boot(true);
    const now = Date.now();
    const machineId = seedLocalMachine(s, [account('acct-a')], 'acct-a');
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    if (row === undefined) throw new Error('machine row missing');

    retireRunnerAccountOnQuota(
      { db: s.db, hub: s.hub, machineHub: s.machineHub },
      {
        machineRow: row,
        caps: row.capabilities,
        vendor: 'antigravity',
        fromAccountId: 'acct-a',
        nextAccount: null,
        model: undefined,
        resetsAt: now + 2 * HOUR_MS,
        now,
      },
    );

    const deps = { db: s.db, homeDir: undefined };
    expect(
      selectCoordinatorAccount(deps, {
        teamId: s.team.id,
        runtime: 'antigravity',
        model: 'gemini-4-hydrogen',
        now,
      }).kind,
    ).toBe('exhausted');
  });

  test('retireRunnerAccountOnQuota without spare account matches cooldown to explicit reset and skips patch when account id is empty', () => {
    const s = boot(true);
    const now = Date.now();
    const machineId = seedLocalMachine(s, [account('acct-a')], 'acct-a');
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    if (row === undefined) throw new Error('machine row missing');
    const frames: MachineStreamEvent[] = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
        frames.push(frame);
      }),
    );
    const resetsAt = now + 2 * HOUR_MS;

    retireRunnerAccountOnQuota(
      { db: s.db, hub: s.hub, machineHub: s.machineHub },
      {
        machineRow: row,
        caps: row.capabilities,
        vendor: 'antigravity',
        fromAccountId: 'acct-a',
        nextAccount: null,
        model: undefined,
        resetsAt,
        now,
      },
    );
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: 'machine.account.patch',
        accountId: 'acct-a',
        limitedUntil: resetsAt,
        cooldownUntil: resetsAt,
      }),
    );

    frames.length = 0;
    retireRunnerAccountOnQuota(
      { db: s.db, hub: s.hub, machineHub: s.machineHub },
      {
        machineRow: row,
        caps: row.capabilities,
        vendor: 'antigravity',
        fromAccountId: '',
        nextAccount: null,
        model: undefined,
        resetsAt: null,
        now,
      },
    );
    expect(frames).toHaveLength(0);
  });
});
