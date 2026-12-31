import { ACCOUNT_SWITCH_EVENT, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settleAutomaticAccountSwitchOnTurnEnd } from '../src/accounts/providers/automatic-account-switch.js';
import {
  publishTeamAccountSwitchEvent,
  quotaHoldResetAt,
  resolveSessionFromAccountId,
} from '../src/accounts/providers/automatic-account-switch-records.js';
import { project, session, team } from '../src/db/schema.js';
import { oarControlPlaneDepsOf } from '../src/routes/oar-streams/shared.js';
import { appendAccountSwitchStreamRecord } from '../src/runtime/oar/oar-lifecycle-records.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { bootServer, insertMachine, runnerConfirmingAccountChanges } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('automatic-account-switch-records', () => {
  it('computes quota hold reset timestamps from resetsAt or retryAfterMs', () => {
    const now = 1_700_000_000_000;
    expect(quotaHoldResetAt({ retryAfterMs: 30_000 }, now)).toBe(now + 30_000);
    expect(quotaHoldResetAt({ retryAfterMs: 0 }, now)).toBeNull();
    expect(quotaHoldResetAt({ retryAfterMs: -500 }, now)).toBeNull();
    expect(quotaHoldResetAt({}, now)).toBeNull();
  });

  it('resolves session accountId from metadata, then activeAccountId, then first account', () => {
    const caps = {
      accounts: {
        claude: {
          activeAccountId: 'active-acct',
          accounts: [{ id: 'first-acct' }],
        },
      },
    } as never;
    const storeWithMeta = { readSessionMetadata: () => ({ accountId: 'meta-acct' }) } as never;
    const storeNoMeta = { readSessionMetadata: () => null } as never;

    expect(resolveSessionFromAccountId(storeWithMeta, 's1', caps, 'claude')).toBe('meta-acct');
    expect(resolveSessionFromAccountId(storeNoMeta, 's1', caps, 'claude')).toBe('active-acct');
    expect(
      resolveSessionFromAccountId(
        storeNoMeta,
        's1',
        {
          accounts: { claude: { activeAccountId: ' ', accounts: [{ id: 'first-acct' }] } },
        } as never,
        'claude',
      ),
    ).toBe('first-acct');
    expect(resolveSessionFromAccountId(storeNoMeta, 's1', null, 'claude')).toBe('');
  });

  it('appends a validated lifecycle account-switch record after the latest epoch sequence', async () => {
    const appendServerOwned = vi.fn(async (_arg: { records: Array<{ oarSeq: number }> }) => {});
    const store = {
      readAll: () => [
        { runEpoch: 1, oarSeq: 0 },
        { runEpoch: 2, oarSeq: 4 },
        { runEpoch: 2, oarSeq: 2 },
      ],
      appendServerOwned,
    } as never;

    await appendAccountSwitchStreamRecord(store, 'sess-1', 2, {
      event: 'account_switch',
      state: 'switched',
      vendor: 'claude',
      fromAccountId: 'a1',
      toAccountId: 'a2',
      automatic: true,
    });
    expect(appendServerOwned).toHaveBeenCalledTimes(1);
    const arg = appendServerOwned.mock.calls[0]?.[0];
    expect(arg?.records[0]?.oarSeq).toBe(5);
  });

  it('publishes account_switch team events via ctx.hub.publish', () => {
    let emitted: unknown;
    const ctx = {
      hub: {
        publish: (_teamId: string, factory: () => unknown) => {
          emitted = factory();
        },
      },
    } as never;

    publishTeamAccountSwitchEvent(ctx, {
      teamId: 't1',
      machineId: 'm1',
      vendor: 'claude',
      fromAccountId: 'a1',
      toAccountId: 'a2',
      state: 'switched',
      automatic: true,
      sessionIds: ['s1'],
      reason: 'no-account',
    });
    expect(emitted).toEqual({
      type: 'account_switch',
      machineId: 'm1',
      vendor: 'claude',
      fromAccountId: 'a1',
      toAccountId: 'a2',
      state: 'switched',
      automatic: true,
      sessionIds: ['s1'],
      reason: 'no-account',
    });
  });

  it('records enriched labels, machineName, limitedModel, and reason on automatic quota switch', async () => {
    const s = bootServer({ authToken: 'owner-auto-switch-meta' });
    disposables.push(() => s.dispose());
    const now = Date.now();
    const teamId = s.team.id;
    s.db.update(team).set({ automaticAccountSwitching: true }).where(eq(team.id, teamId)).run();
    s.db
      .insert(project)
      .values({
        id: 'p-auto-meta',
        teamId,
        name: 'cairn',
        repoKind: 'github',
        githubRepo: 'cairn-workspace/cairn',
        baseBranch: 'main',
      })
      .run();

    const mId = insertMachine(s, {
      name: 'Mac',
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        accounts: {
          antigravity: {
            activeAccountId: 'acct-a',
            accounts: [
              { id: 'acct-a', label: 'a@cairn.test', state: 'signed-in', paused: false },
              { id: 'acct-b', label: 'b@cairn.test', state: 'signed-in', paused: false },
            ],
          },
        },
      },
    });
    const runner = runnerConfirmingAccountChanges(s, mId);
    disposables.push(runner.release);

    s.db
      .insert(session)
      .values({
        id: 'sess-auto-meta',
        teamId,
        kind: 'worker',
        runtime: 'antigravity',
        machineId: mId,
        projectId: 'p-auto-meta',
        status: 'failed',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const store = oarStreamStoreOf(s.ctx);
    store.writeSessionMetadata('sess-auto-meta', {
      prompt: 'Fix issue',
      model: 'gemini-pro-orchestrator-neon',
      accountId: 'acct-a',
      projectId: 'p-auto-meta',
    });
    await store.appendServerOwned({
      sessionId: 'sess-auto-meta',
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now,
          kind: 'error',
          payload: {
            event: 'turn_ended',
            outcome: 'failed',
            failure: 'quota',
            reason: 'Quota reached for model.',
          },
        },
      ],
    });

    const row = s.db.select().from(session).where(eq(session.id, 'sess-auto-meta')).get()!;
    const settled = await settleAutomaticAccountSwitchOnTurnEnd(s.ctx, {
      row,
      runEpoch: 1,
      reportedStatus: 'failed',
      store,
      dispatchDeps: oarWorkerDispatchOf(s.ctx),
      quotaDeps: oarControlPlaneDepsOf(s.ctx),
      recordFailure: () => {},
    });
    expect(settled?.kind).toBe('switched');
    const switchRec = store
      .readAll('sess-auto-meta')
      .find(
        (r) =>
          r.kind === 'lifecycle' &&
          (r.payload as { event?: string }).event === ACCOUNT_SWITCH_EVENT,
      );
    expect(switchRec?.payload).toMatchObject({
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor: 'antigravity',
      fromAccountId: 'acct-a',
      toAccountId: 'acct-b',
      fromLabel: 'a@cairn.test',
      toLabel: 'b@cairn.test',
      machineName: 'Mac',
      limitedModel: 'gemini-pro-orchestrator-neon',
      limitReason: 'Quota reached for model.',
      automatic: true,
    });
    const switchPayload = switchRec?.payload as { summary?: unknown } | undefined;
    expect(typeof switchPayload?.summary).toBe('string');
    expect(String(switchPayload?.summary ?? '').length).toBeGreaterThan(0);
  });

  it('falls back to account id for empty toLabel and error message when reason is blank', async () => {
    const s = bootServer({ authToken: 'owner-auto-switch-fallback' });
    disposables.push(() => s.dispose());
    const now = Date.now();
    const teamId = s.team.id;
    s.db.update(team).set({ automaticAccountSwitching: true }).where(eq(team.id, teamId)).run();
    s.db
      .insert(project)
      .values({
        id: 'p-auto-fallback',
        teamId,
        name: 'cairn',
        repoKind: 'github',
        githubRepo: 'cairn-workspace/cairn',
        baseBranch: 'main',
      })
      .run();

    const mId = insertMachine(s, {
      name: 'Mac',
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        accounts: {
          antigravity: {
            activeAccountId: 'acct-a',
            accounts: [
              { id: 'acct-a', label: 'a@cairn.test', state: 'signed-in', paused: false },
              { id: 'acct-b', label: 'b-fallback@cairn.test', state: 'signed-in', paused: false },
            ],
          },
        },
      },
    });
    const runner = runnerConfirmingAccountChanges(s, mId);
    disposables.push(runner.release);

    s.db
      .insert(session)
      .values({
        id: 'sess-auto-fallback',
        teamId,
        kind: 'worker',
        runtime: 'antigravity',
        machineId: mId,
        projectId: 'p-auto-fallback',
        status: 'failed',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const store = oarStreamStoreOf(s.ctx);
    store.writeSessionMetadata('sess-auto-fallback', {
      prompt: 'Fix fallback',
      model: 'gemini-pro-orchestrator-neon',
      accountId: 'acct-a',
      projectId: 'p-auto-fallback',
    });
    await store.appendServerOwned({
      sessionId: 'sess-auto-fallback',
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now,
          kind: 'error',
          payload: {
            event: 'turn_ended',
            outcome: 'failed',
            failure: 'quota',
            reason: '   ',
            message: 'Fallback quota message',
          },
        },
      ],
    });

    const row = s.db.select().from(session).where(eq(session.id, 'sess-auto-fallback')).get()!;
    const settled = await settleAutomaticAccountSwitchOnTurnEnd(s.ctx, {
      row,
      runEpoch: 1,
      reportedStatus: 'failed',
      store,
      dispatchDeps: oarWorkerDispatchOf(s.ctx),
      quotaDeps: oarControlPlaneDepsOf(s.ctx),
      recordFailure: () => {},
    });
    expect(settled?.kind).toBe('switched');
    const switchRec = store
      .readAll('sess-auto-fallback')
      .find(
        (r) =>
          r.kind === 'lifecycle' &&
          (r.payload as { event?: string }).event === ACCOUNT_SWITCH_EVENT,
      );
    expect(switchRec?.payload).toMatchObject({
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      toAccountId: 'acct-b',
      toLabel: 'b-fallback@cairn.test',
      limitReason: 'Fallback quota message',
      automatic: true,
    });
  });
});
