import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { chiefMessage, chiefThread, session as sessionTable } from '../src/db/schema.js';
import { ensureChief } from '../src/services/chief-store.js';
import { newestMessagePage } from '../src/services/message-page.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { bootServer } from './helpers.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

describe('turn-aware backward pagination', () => {
  test('newestMessagePage delivers >=25 visible turns in 1 call even with 100+ raw rows per turn', () => {
    const s = bootServer();
    const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
    const threadId = 'chief-turn-page-test';
    const now = 1_700_000_000_000;

    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Turn Pagination Test',
        createdAt: now,
        updatedAt: now,
        sessionId: '',
        sessionOpenedAt: now,
      })
      .run();

    let seq = 0;
    for (let turn = 0; turn < 30; turn += 1) {
      s.db
        .insert(chiefMessage)
        .values({
          id: `u-${turn}`,
          threadId,
          role: 'user',
          content: `question ${turn}`,
          createdAt: now + seq,
        })
        .run();
      seq += 1;

      for (let step = 0; step < 100; step += 1) {
        s.db
          .insert(chiefMessage)
          .values({
            id: `s-${turn}-${step}`,
            threadId,
            role: 'tool',
            content: JSON.stringify({ name: 'bash', step }),
            createdAt: now + seq,
          })
          .run();
        seq += 1;
      }

      s.db
        .insert(chiefMessage)
        .values({
          id: `r-${turn}`,
          threadId,
          role: 'assistant',
          content: `answer ${turn}`,
          createdAt: now + seq,
        })
        .run();
      seq += 1;
    }

    const page1 = newestMessagePage(s.db, chiefMessage, threadId, {});
    const page1Users = page1.messages.filter((m) => m.role === 'user');
    const page1Robots = page1.messages.filter((m) => m.role === 'assistant');
    expect(page1Users.length).toBeGreaterThanOrEqual(25);
    expect(page1Robots.length).toBeGreaterThanOrEqual(25);
    expect(page1.messages[0]?.role).toBe('user');
    expect(page1.nextCursor).not.toBeNull();

    const page2 = newestMessagePage(s.db, chiefMessage, threadId, {
      before: page1.nextCursor ?? undefined,
    });
    expect(page2.nextCursor).toBeUndefined();
    const allUsers = [...page2.messages, ...page1.messages].filter((m) => m.role === 'user');
    expect(allUsers.map((m) => m.content)).toEqual(
      Array.from({ length: 30 }, (_, i) => `question ${i}`),
    );
  });

  test('OarStreamStore.read delivers >=25 turns in 1 default tail read despite 80+ tool records per turn', async () => {
    const s = bootServer();
    const dir = makeTestTempDir('oar-turn-page-');
    dirs.push(dir);

    const sessionId = 'oar-turn-session-1';
    const now = Date.now();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        status: 'done',
        runtime: 'pi',
        title: 'Turn Test',
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const store = new OarStreamStore({ db: s.db, streamsDir: dir });
    const records: Array<{
      seq: number;
      ts: number;
      kind: 'user' | 'tool' | 'assistant';
      payload: Record<string, unknown>;
      idempotencyKey: string;
    }> = [];
    let seq = 1;
    for (let turn = 0; turn < 30; turn += 1) {
      records.push({
        seq,
        ts: now + seq,
        kind: 'user',
        payload: { text: `user ${turn}` },
        idempotencyKey: `u-${turn}`,
      });
      seq += 1;
      for (let step = 0; step < 80; step += 1) {
        records.push({
          seq,
          ts: now + seq,
          kind: 'tool',
          payload: { toolCallId: `tc-${turn}-${step}`, name: 'read', status: 'done' },
          idempotencyKey: `t-${turn}-${step}`,
        });
        seq += 1;
      }
      records.push({
        seq,
        ts: now + seq,
        kind: 'assistant',
        payload: { text: `reply ${turn}` },
        idempotencyKey: `r-${turn}`,
      });
      seq += 1;
    }

    await store.append({ sessionId, runEpoch: 1, records });

    const page1 = await store.read({ sessionId, viewKind: 'worker' });
    const users1 = page1.records.filter((r) => r.kind === 'user');
    expect(users1.length).toBeGreaterThanOrEqual(25);
    expect(page1.records[0]?.kind).toBe('user');
    expect(page1.nextBeforeSeq).not.toBeNull();

    const page2 = await store.read({
      sessionId,
      viewKind: 'worker',
      beforeSeq: page1.nextBeforeSeq ?? undefined,
    });
    expect(page2.nextBeforeSeq).toBeNull();
    const allUsers = [...page2.records, ...page1.records].filter((r) => r.kind === 'user');
    expect(allUsers.length).toBe(30);
  });
});
