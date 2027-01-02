import {
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineStreamEvent,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { settleAutomaticAccountSwitchOnTurnEnd } from '../src/accounts/providers/automatic-account-switch.js';
import { machine as machineTable, project, session, team } from '../src/db/schema.js';
import { acceptRunnerAccountChange } from '../src/machines/runner-account-changes.js';
import { oarControlPlaneDepsOf } from '../src/routes/oar-streams/shared.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const MODEL = 'claude-sonnet-5-5';
const TWO_HOURS_MS = 2 * 60 * 60_000;

function makeAccount(
  id: string,
  opts: {
    usedPercent: number;
    updatedAt: number;
    state?: MachineAccountEntry['state'];
    resetsAt?: string;
  },
): MachineAccountEntry {
  return {
    id,
    label: `${id}@cairn.test`,
    state: opts.state ?? (opts.usedPercent >= 100 ? 'limited' : 'signed-in'),
    paused: false,
    usage: {
      updatedAt: opts.updatedAt,
      windows: [
        {
          id: 'claude-5h',
          name: '5h',
          usedPercent: opts.usedPercent,
          ...(opts.resetsAt !== undefined ? { resetsAt: opts.resetsAt } : {}),
        },
      ],
    },
  };
}

function capsWith(
  accounts: MachineAccountEntry[],
  activeAccountId = 'acct-a',
): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    accounts: {
      antigravity: {
        activeAccountId,
        accounts,
      },
    },
  };
}

async function setupQuotaExhaustedSession(accounts: MachineAccountEntry[], sessionId: string) {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const teamId = s.team.id;
  const now = Date.now();
  s.db.update(team).set({ automaticAccountSwitching: true }).where(eq(team.id, teamId)).run();
  s.db
    .insert(project)
    .values({
      id: 'p-stale-quota',
      teamId,
      name: 'StaleQuota',
      repoKind: 'github',
      githubRepo: 'cairn-workspace/cairn',
      baseBranch: 'main',
    })
    .run();
  const machineId = insertMachine(s, {
    name: 'Mac',
    capabilities: capsWith(accounts, 'acct-a'),
  });
  const store = oarStreamStoreOf(s.ctx);
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId,
      kind: 'worker',
      runtime: 'antigravity',
      machineId,
      projectId: 'p-stale-quota',
      status: 'failed',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  store.writeSessionMetadata(sessionId, {
    prompt: 'Fix the failing build',
    model: MODEL,
    accountId: 'acct-a',
    projectId: 'p-stale-quota',
  });
  await store.appendServerOwned({
    sessionId,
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
          reason: 'Quota reached.',
        },
      },
    ],
  });
  return { s, store, machineId, sessionId, now };
}

function updateStoredAccount(
  s: TestServer,
  machineId: string,
  accountId: string,
  updater: (entry: MachineAccountEntry) => MachineAccountEntry,
) {
  const row = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
  const caps = row?.capabilities as MachineCapabilities;
  const pool = caps.accounts?.antigravity;
  if (!pool) return;
  const next: MachineCapabilities = {
    ...caps,
    accounts: {
      ...caps.accounts,
      antigravity: {
        ...pool,
        accounts: pool.accounts.map((entry) => (entry.id === accountId ? updater(entry) : entry)),
      },
    },
  };
  s.db.update(machineTable).set({ capabilities: next }).where(eq(machineTable.id, machineId)).run();
}

function settle(
  s: TestServer,
  store: ReturnType<typeof oarStreamStoreOf>,
  sessionId: string,
  quotaRefreshTimeoutMs = 150,
) {
  const row = s.db.select().from(session).where(eq(session.id, sessionId)).get();
  if (!row) throw new Error(`missing session ${sessionId}`);
  return settleAutomaticAccountSwitchOnTurnEnd(s.ctx, {
    store,
    dispatchDeps: oarWorkerDispatchOf(s.ctx),
    quotaDeps: oarControlPlaneDepsOf(s.ctx),
    recordFailure: () => {},
    row,
    runEpoch: row.runEpoch,
    reportedStatus: 'failed',
    quotaRefreshTimeoutMs,
  });
}

describe('automatic account switch stale quota refresh (#9361)', () => {
  test('refreshes a candidate whose reading is older than a minute and skips it when the fresh reading shows no room', async () => {
    const staleAt = Date.now() - TWO_HOURS_MS;
    const { s, store, machineId, sessionId } = await setupQuotaExhaustedSession(
      [
        makeAccount('acct-a', { usedPercent: 100, updatedAt: Date.now() }),
        makeAccount('acct-b', { usedPercent: 10, updatedAt: staleAt }),
        makeAccount('acct-c', { usedPercent: 25, updatedAt: staleAt }),
      ],
      'sess-stale-skip-empty',
    );
    const refreshedIds: string[] = [];
    const unsubscribe = s.machineHub.subscribeMachine(
      s.team.id,
      machineId,
      (frame: MachineStreamEvent) => {
        if (frame.type === 'machine.account.refresh_quota' && frame.requestId) {
          refreshedIds.push(frame.accountId);
          const now = Date.now();
          if (frame.accountId === 'acct-b') {
            updateStoredAccount(s, machineId, 'acct-b', (entry) => ({
              ...entry,
              state: 'limited',
              usage: {
                updatedAt: now,
                windows: [
                  {
                    id: 'claude-5h',
                    name: '5h',
                    usedPercent: 100,
                    resetsAt: new Date(now + 3 * 3_600_000).toISOString(),
                  },
                ],
              },
            }));
          } else if (frame.accountId === 'acct-c') {
            updateStoredAccount(s, machineId, 'acct-c', (entry) => ({
              ...entry,
              state: 'signed-in',
              usage: {
                updatedAt: now,
                windows: [{ id: 'claude-5h', name: '5h', usedPercent: 30 }],
              },
            }));
          }
          const connectionId = s.machineHub.connectionId(machineId);
          if (connectionId)
            acceptRunnerAccountChange(s.machineHub, machineId, frame.requestId, {
              connectionId,
              result: { status: 'done' },
            });
        }
      },
    );
    disposables.push(unsubscribe);

    const outcome = await settle(s, store, sessionId);
    expect(outcome?.kind).toBe('switched');
    expect(refreshedIds).toEqual(['acct-b', 'acct-c']);
    expect(store.readSessionMetadata(sessionId)?.accountId).toBe('acct-c');
  });

  test('parks the task when every stale candidate has no room after refresh', async () => {
    const staleAt = Date.now() - TWO_HOURS_MS;
    const { s, store, machineId, sessionId } = await setupQuotaExhaustedSession(
      [
        makeAccount('acct-a', { usedPercent: 100, updatedAt: Date.now() }),
        makeAccount('acct-b', { usedPercent: 10, updatedAt: staleAt }),
        makeAccount('acct-c', { usedPercent: 20, updatedAt: staleAt }),
      ],
      'sess-stale-all-full',
    );
    const refreshedIds: string[] = [];
    const unsubscribe = s.machineHub.subscribeMachine(
      s.team.id,
      machineId,
      (frame: MachineStreamEvent) => {
        if (frame.type === 'machine.account.refresh_quota' && frame.requestId) {
          refreshedIds.push(frame.accountId);
          const now = Date.now();
          updateStoredAccount(s, machineId, frame.accountId, (entry) => ({
            ...entry,
            state: 'limited',
            usage: {
              updatedAt: now,
              windows: [
                {
                  id: 'claude-5h',
                  name: '5h',
                  usedPercent: 100,
                  resetsAt: new Date(now + 2 * 3_600_000).toISOString(),
                },
              ],
            },
          }));
          const connectionId = s.machineHub.connectionId(machineId);
          if (connectionId)
            acceptRunnerAccountChange(s.machineHub, machineId, frame.requestId, {
              connectionId,
              result: { status: 'done' },
            });
        }
      },
    );
    disposables.push(unsubscribe);

    const outcome = await settle(s, store, sessionId);
    expect(outcome?.kind).toBe('parked_rate_limited');
    expect(refreshedIds).toEqual(['acct-b', 'acct-c']);
  });

  test('proceeds with the stored reading when the machine does not answer in time', async () => {
    const staleAt = Date.now() - TWO_HOURS_MS;
    const { s, store, machineId, sessionId } = await setupQuotaExhaustedSession(
      [
        makeAccount('acct-a', { usedPercent: 100, updatedAt: Date.now() }),
        makeAccount('acct-b', { usedPercent: 10, updatedAt: staleAt }),
      ],
      'sess-stale-timeout',
    );
    const refreshedIds: string[] = [];
    const unsubscribe = s.machineHub.subscribeMachine(
      s.team.id,
      machineId,
      (frame: MachineStreamEvent) => {
        if (frame.type === 'machine.account.refresh_quota') {
          refreshedIds.push(frame.accountId);
        }
      },
    );
    disposables.push(unsubscribe);

    const outcome = await settle(s, store, sessionId, 80);
    expect(outcome?.kind).toBe('switched');
    expect(refreshedIds).toEqual(['acct-b']);
    expect(store.readSessionMetadata(sessionId)?.accountId).toBe('acct-b');
  });

  test('skips refresh when the chosen candidate reading is within one minute', async () => {
    const freshAt = Date.now() - 20_000;
    const { s, store, machineId, sessionId } = await setupQuotaExhaustedSession(
      [
        makeAccount('acct-a', { usedPercent: 100, updatedAt: Date.now() }),
        makeAccount('acct-b', { usedPercent: 10, updatedAt: freshAt }),
      ],
      'sess-fresh-no-refresh',
    );
    const refreshedIds: string[] = [];
    const unsubscribe = s.machineHub.subscribeMachine(
      s.team.id,
      machineId,
      (frame: MachineStreamEvent) => {
        if (frame.type === 'machine.account.refresh_quota') {
          refreshedIds.push(frame.accountId);
        }
      },
    );
    disposables.push(unsubscribe);

    const outcome = await settle(s, store, sessionId);
    expect(outcome?.kind).toBe('switched');
    expect(refreshedIds).toEqual([]);
    expect(store.readSessionMetadata(sessionId)?.accountId).toBe('acct-b');
  });
});
