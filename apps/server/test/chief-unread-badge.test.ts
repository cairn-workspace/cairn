import { chiefIdFormat } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import {
  chief as chiefTable,
  chiefThread,
  notification as notificationTable,
} from '../src/db/schema.js';
import { notifyChiefMessage } from '../src/integrations/notifications/notifications.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { bootServer, type TestServer } from './helpers.js';

const IDLE_MS = 7 * 24 * 60 * 60 * 1000;

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

function chiefNotif(s: TestServer, threadId: string) {
  return s.db
    .select()
    .from(notificationTable)
    .where(eq(notificationTable.entityId, threadId))
    .get();
}

describe('idle chief unread sweep (#1303)', () => {
  function seedUnread(s: TestServer, id: string, updatedAt: number, lastTurnAt: number | null) {
    const chiefId = chiefIdFormat(s.user.id, s.team.id);
    const existing = s.db.select().from(chiefTable).where(eq(chiefTable.id, chiefId)).get();
    if (!existing) {
      s.db
        .insert(chiefTable)
        .values({
          id: chiefId,
          userId: s.user.id,
          teamId: s.team.id,
          watches: [],
          wakes: [],
          lastTurnAt: null,
          createdAt: updatedAt,
          tz: null,
        })
        .run();
    }
    s.db
      .insert(chiefThread)
      .values({
        id,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        title: id,
        createdAt: updatedAt,
        updatedAt,
        lastTurnAt,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: updatedAt,
        toolDefHashes: {},
        toolResultHashes: {},
        archivedAt: updatedAt,
      })
      .run();
    notifyChiefMessage(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId: id,
        message: '旧回复',
        agent: { name: s.user.displayName, avatarUrl: null },
      },
    );
  }

  test('tick marks a chief thread idle more than 7 days read', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    seedUnread(s, 'chief-idle-old', now - IDLE_MS - 1, now - IDLE_MS - 1);
    const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
    scheduler.tick(now);
    scheduler.stop();
    expect(chiefNotif(s, 'chief-idle-old')?.readAt).toBe(now);
  });

  test('tick leaves a thread at exactly 7 days, a fresh thread, and a recent lastTurnAt unread', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    seedUnread(s, 'chief-idle-exact', now - IDLE_MS, now - IDLE_MS);
    seedUnread(s, 'chief-idle-fresh', now - 60_000, now - 60_000);
    seedUnread(s, 'chief-idle-turn', now - IDLE_MS - 1, now - 1000);
    const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
    scheduler.tick(now);
    scheduler.stop();
    expect(chiefNotif(s, 'chief-idle-exact')?.readAt).toBeNull();
    expect(chiefNotif(s, 'chief-idle-fresh')?.readAt).toBeNull();
    expect(chiefNotif(s, 'chief-idle-turn')?.readAt).toBeNull();
  });

  test('tick does not mark a todo notification read', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    s.db
      .insert(notificationTable)
      .values({
        id: `${s.user.id}:todo-keep`,
        teamId: s.team.id,
        userId: s.user.id,
        type: 'plan_ready',
        entityId: 'todo-keep',
        entityRef: { title: '保持未读', projectId: 'p', seqNum: 1 },
        agentName: s.user.displayName,
        agentAvatarUrl: null,
        snippet: null,
        readAt: null,
        createdAt: now - IDLE_MS - 1,
        channels: ['in_app'],
      })
      .run();
    const scheduler = createScheduler(s.svc, { tickMs: 60_000 });
    scheduler.tick(now);
    scheduler.stop();
    expect(chiefNotif(s, 'todo-keep')?.readAt).toBeNull();
  });
});
