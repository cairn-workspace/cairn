import { taskShipSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { session } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { rollbackMergeIfStillPending } from '../src/services/tasks/task-ship.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function seedShippingSession(s: TestServer, sessionId: string, shipId: string, at: number) {
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: s.team.id,
      projectId: null,
      kind: 'worker',
      runtime: 'codex',
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      ship: taskShipSchema.parse({ state: 'shipping', target: 'main', at }),
      createdAt: at,
      updatedAt: at,
    })
    .run();
  oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
    pendingShip: { shipId, targetBranch: 'main', customInstruction: false, startedAt: at },
  });
}

describe('rollbackMergeIfStillPending', () => {
  test('rolls back when session is still in the same shipping transaction', () => {
    const s = bootServer();
    servers.push(s);
    const at = 1_700_000_000_000;
    seedShippingSession(s, 'sess-1', 'ship_1', at);

    const store = oarStreamStoreOf(s.ctx);
    const rolledBack = rollbackMergeIfStillPending({ db: s.db, store }, 'sess-1', {
      shipId: 'ship_1',
      shipAt: at,
    });
    expect(rolledBack).toBe(true);
    const row = s.db
      .select({ ship: session.ship })
      .from(session)
      .where(eq(session.id, 'sess-1'))
      .get();
    expect(row?.ship).toBeNull();
    expect(store.readSessionMetadata('sess-1')?.pendingShip).toBeNull();
  });

  test('does not clobber already-settled shipped state or concurrent metadata', () => {
    const s = bootServer();
    servers.push(s);
    const at = 1_700_000_000_000;
    seedShippingSession(s, 'sess-2', 'ship_2', at);

    const store = oarStreamStoreOf(s.ctx);
    s.db
      .update(session)
      .set({
        ship: taskShipSchema.parse({
          state: 'shipped',
          target: 'main',
          headSha: 'a'.repeat(40),
          at: at + 50,
        }),
        updatedAt: at + 50,
      })
      .where(eq(session.id, 'sess-2'))
      .run();
    store.writeSessionMetadata('sess-2', {
      pendingShip: null,
      prompt: 'concurrent-update',
    });

    const rolledBack = rollbackMergeIfStillPending({ db: s.db, store }, 'sess-2', {
      shipId: 'ship_2',
      shipAt: at,
    });
    expect(rolledBack).toBe(false);
    const row = s.db
      .select({ ship: session.ship })
      .from(session)
      .where(eq(session.id, 'sess-2'))
      .get();
    expect(row?.ship?.state).toBe('shipped');
    expect(store.readSessionMetadata('sess-2')?.prompt).toBe('concurrent-update');
  });

  test('does not clobber a newer shipping attempt with different shipId or timestamp', () => {
    const s = bootServer();
    servers.push(s);
    const at = 1_700_000_000_000;
    seedShippingSession(s, 'sess-3', 'ship_new', at + 100);

    const store = oarStreamStoreOf(s.ctx);
    const rolledBack = rollbackMergeIfStillPending({ db: s.db, store }, 'sess-3', {
      shipId: 'ship_old',
      shipAt: at,
    });
    expect(rolledBack).toBe(false);
    const row = s.db
      .select({ ship: session.ship })
      .from(session)
      .where(eq(session.id, 'sess-3'))
      .get();
    expect(row?.ship?.state).toBe('shipping');
    expect(row?.ship?.at).toBe(at + 100);
    expect(store.readSessionMetadata('sess-3')?.pendingShip?.shipId).toBe('ship_new');
  });
});
