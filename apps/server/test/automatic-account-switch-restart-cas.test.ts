import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { session as sessionTable, team as teamTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { settleAutomaticAccountSwitchOnTurnEnd } from '../src/services/providers/automatic-account-switch.js';
import { bootServer, insertMachine, runnerConfirmingAccountChanges } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function setupSwitchServer() {
  const s = bootServer({ authToken: 'owner-token-5834' });
  disposables.push(() => s.dispose());
  s.db
    .update(teamTable)
    .set({ automaticAccountSwitching: true })
    .where(eq(teamTable.id, s.team.id))
    .run();

  const capabilities = {
    runtimes: [],
    mcpServers: [],
    skills: [],
    accounts: {
      codex: {
        activeAccountId: 'acct-a',
        accounts: [
          { id: 'acct-a', label: 'A', state: 'signed-in' as const, paused: false },
          { id: 'acct-b', label: 'B', state: 'signed-in' as const, paused: false },
        ],
      },
    },
  };
  const mId = insertMachine(s, { capabilities });
  const { frames: sent, release } = runnerConfirmingAccountChanges(s, mId);
  disposables.push(release);

  const sessionId = 'sess-5834-cas';
  const now = Date.now();
  s.db
    .insert(sessionTable)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      machineId: mId,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  const store = oarWorkerDispatchOf(s.ctx).store;
  store.writeSessionMetadata(sessionId, { accountId: 'acct-a', prompt: 'finish task' });

  const baseRow = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()!;
  return { s, mId, sent, sessionId, store, baseRow };
}

describe('automatic-account-switch restart CAS guard (#5834)', () => {
  test('does not resurrect a session concurrently marked disposed across await append', async () => {
    const { s, sent, sessionId, store, baseRow } = setupSwitchServer();
    const origAppend = store.appendServerOwned.bind(store);
    let injected = false;
    store.appendServerOwned = ((...args: Parameters<typeof store.appendServerOwned>) => {
      const result = origAppend(...args);
      if (!injected) {
        injected = true;
        s.db
          .update(sessionTable)
          .set({ status: 'disposed', closedAt: Date.now(), updatedAt: Date.now() })
          .where(eq(sessionTable.id, sessionId))
          .run();
      }
      return result;
    }) as typeof store.appendServerOwned;

    await settleAutomaticAccountSwitchOnTurnEnd(s.ctx, {
      row: baseRow,
      runEpoch: 1,
      reportedStatus: 'rate_limited',
      store,
      dispatchDeps: oarWorkerDispatchOf(s.ctx),
      quotaDeps: { db: s.db, hub: s.hub, machineHub: s.machineHub, user: s.user, store },
      recordFailure: () => {},
    });

    const after = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()!;
    expect(after.status).toBe('disposed');
    expect(after.runEpoch).toBe(1);
    expect(sent.filter((e) => String(e.type).startsWith('oar.worker.'))).toHaveLength(0);
  });

  test('does not rewind or collide runEpoch when concurrently advanced across await append', async () => {
    const { s, sent, sessionId, store, baseRow } = setupSwitchServer();
    const origAppend = store.appendServerOwned.bind(store);
    let injected = false;
    store.appendServerOwned = ((...args: Parameters<typeof store.appendServerOwned>) => {
      const result = origAppend(...args);
      if (!injected) {
        injected = true;
        s.db
          .update(sessionTable)
          .set({ status: 'opening', runEpoch: 3, updatedAt: Date.now() })
          .where(eq(sessionTable.id, sessionId))
          .run();
      }
      return result;
    }) as typeof store.appendServerOwned;

    await settleAutomaticAccountSwitchOnTurnEnd(s.ctx, {
      row: baseRow,
      runEpoch: 1,
      reportedStatus: 'rate_limited',
      store,
      dispatchDeps: oarWorkerDispatchOf(s.ctx),
      quotaDeps: { db: s.db, hub: s.hub, machineHub: s.machineHub, user: s.user, store },
      recordFailure: () => {},
    });

    const after = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()!;
    expect(after.runEpoch).toBe(3);
    expect(sent.filter((e) => String(e.type).startsWith('oar.worker.'))).toHaveLength(0);
  });
});
