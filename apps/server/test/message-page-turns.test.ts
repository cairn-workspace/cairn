import { afterEach, describe, expect, test } from 'vitest';
import { releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { chiefMessage, chiefThread } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { newestMessagePage } from '../src/services/conversations/message-page.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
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
            role: 'assistant',
            content: JSON.stringify([{ type: 'toolCall', id: `tc-${turn}-${step}`, name: 'bash' }]),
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

    const page1 = newestMessagePage(s.db, chiefMessage, threadId, { limit: 100 });
    const page1Users = page1.messages.filter((m) => m.role === 'user');
    const page1Robots = page1.messages.filter(
      (m) =>
        m.role === 'assistant' && typeof m.content === 'string' && m.content.startsWith('answer '),
    );
    expect(page1Users.length).toBeGreaterThanOrEqual(25);
    expect(page1Robots.length).toBeGreaterThanOrEqual(25);
    expect(page1.messages[0]?.role).toBe('user');
    expect(page1.hasEarlier).toBe(true);

    const page2 = newestMessagePage(s.db, chiefMessage, threadId, {
      limit: 100,
      before: page1.messages[0]?.id,
    });
    expect(page2.hasEarlier).toBe(false);
    const allUsers = [...page2.messages, ...page1.messages].filter((m) => m.role === 'user');
    expect(allUsers.map((m) => m.content)).toEqual(
      Array.from({ length: 30 }, (_, i) => `question ${i}`),
    );
  });

  test('OarStreamStore.read delivers >=25 turns in 1 default tail read despite 80+ tool records per turn', async () => {
    const s = bootServer();
    const now = Date.now();
    const store = oarStreamStoreOf(s.ctx);
    const session = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
      runtimeSessionId: 'native-turn-page-1',
    });

    const records: Array<{
      oarSeq: number;
      at: number;
      kind: 'user' | 'tool' | 'assistant';
      payload: Record<string, unknown>;
    }> = [];
    let oarSeq = 0;
    for (let turn = 0; turn < 30; turn += 1) {
      records.push({
        oarSeq,
        at: now + oarSeq,
        kind: 'user',
        payload: { text: `user ${turn}` },
      });
      oarSeq += 1;
      for (let step = 0; step < 80; step += 1) {
        records.push({
          oarSeq,
          at: now + oarSeq,
          kind: 'tool',
          payload: { toolCallId: `tc-${turn}-${step}`, name: 'read', status: 'done' },
        });
        oarSeq += 1;
      }
      records.push({
        oarSeq,
        at: now + oarSeq,
        kind: 'assistant',
        payload: { text: `reply ${turn}` },
      });
      oarSeq += 1;
    }

    for (let i = 0; i < records.length; i += 500) {
      await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: records.slice(i, i + 500),
      });
    }

    const page1 = await store.read({ sessionId: session.id, viewKind: 'worker' });
    const users1 = page1.records.filter((r) => r.kind === 'user');
    expect(users1.length).toBeGreaterThanOrEqual(25);
    expect(page1.records[0]?.kind).toBe('user');
    expect(page1.nextBeforeSeq).not.toBeNull();

    const page2 = await store.read({
      sessionId: session.id,
      viewKind: 'worker',
      beforeSeq: page1.nextBeforeSeq ?? undefined,
    });
    expect(page2.nextBeforeSeq).toBeNull();
    const allUsers = [...page2.records, ...page1.records].filter((r) => r.kind === 'user');
    expect(allUsers.length).toBe(30);

    const httpRes1 = await s.app.request(
      `/api/oar/sessions/${session.id}/records?viewKind=worker`,
      {
        headers: { host: '127.0.0.1:8787' },
      },
    );
    expect(httpRes1.status).toBe(200);
    const httpBody1 = (await httpRes1.json()) as {
      records: Array<{ kind: string; globalSeq: number }>;
      nextBeforeSeq: number | null;
    };
    const httpUsers1 = httpBody1.records.filter((r) => r.kind === 'user');
    expect(httpUsers1.length).toBeGreaterThanOrEqual(25);
    expect(httpBody1.nextBeforeSeq).not.toBeNull();

    const httpRes2 = await s.app.request(
      `/api/oar/sessions/${session.id}/records?viewKind=worker&beforeSeq=${httpBody1.nextBeforeSeq}`,
      { headers: { host: '127.0.0.1:8787' } },
    );
    expect(httpRes2.status).toBe(200);
    const httpBody2 = (await httpRes2.json()) as {
      records: Array<{ kind: string; globalSeq: number }>;
      nextBeforeSeq: number | null;
    };
    expect(httpBody2.nextBeforeSeq).toBeNull();
    const allHttpUsers = [...httpBody2.records, ...httpBody1.records].filter(
      (r) => r.kind === 'user',
    );
    expect(allHttpUsers.length).toBe(30);
  });
});
