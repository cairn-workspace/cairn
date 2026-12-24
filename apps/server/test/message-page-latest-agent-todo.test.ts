import type Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { build, message, project, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { latestAgentTodo } from '../src/services/conversations/message-page.js';
import { bootServer, req, type TestServer } from './helpers.js';

let s: TestServer;
afterEach(() => s?.dispose());

function sqliteClientOf(db: TestServer['db']): Database.Database {
  const client = Reflect.get(db, '$client');
  if (typeof client !== 'object' || client === null || !('prepare' in client)) {
    throw new Error('Expected better-sqlite3 $client on Db');
  }
  return client as Database.Database;
}

function seedBuild(cid: string) {
  const now = nowMs();
  s.db
    .insert(project)
    .values({ id: `p-${cid}`, name: `p-${cid}`, teamId: s.team.id, repoKind: 'local' })
    .run();
  s.db
    .insert(todo)
    .values({
      id: `t-${cid}`,
      teamId: s.team.id,
      projectId: `p-${cid}`,
      title: `t-${cid}`,
      spec: '',
      phase: 'building',
      phaseAt: now,
      seqNum: 1,
    })
    .run();
  s.db
    .insert(build)
    .values({ id: cid, todoId: `t-${cid}`, withPlan: false, triggerSource: 'user', createdAt: now })
    .run();
  return now;
}

describe('message-page latestAgentTodo composite index and keyset scan (#5875)', () => {
  test('EXPLAIN QUERY PLAN uses composite indexes with no TEMP B-TREE for pagination and latestAgentTodo', () => {
    s = bootServer();
    const cid = 'build-plan-5875';
    seedBuild(cid);

    const pagePlan = s.db.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT * FROM message WHERE conversationId = ${cid} ORDER BY createdAt DESC, rowid DESC LIMIT 51`,
    );
    const pageDetails = pagePlan.map((r) => r.detail).join(' | ');
    expect(pageDetails).toContain('message_conversation_created_idx');
    expect(pageDetails).not.toContain('TEMP B-TREE');

    const todoPlan = s.db.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT content, createdAt, rowid FROM message WHERE conversationId = ${cid} AND role = 'assistant' AND instr(CAST(content AS TEXT), '"toolcall"') > 0 ORDER BY createdAt DESC, rowid DESC LIMIT 50`,
    );
    const todoDetails = todoPlan.map((r) => r.detail).join(' | ');
    expect(todoDetails).toContain('message_conversation_role_created_idx');
    expect(todoDetails).not.toContain('TEMP B-TREE');
  });

  test('finds latest markdown or toolcall agentTodo past false-positive candidates via keyset cursor', () => {
    s = bootServer();
    const cid = 'build-keyset-5875';
    const now = seedBuild(cid);

    s.db.transaction(() => {
      s.db
        .insert(message)
        .values({
          id: 'm-older-todo',
          conversationId: cid,
          role: 'assistant',
          content: '- [x] First step\n- [ ] Second step',
          createdAt: now,
        })
        .run();
      for (let i = 1; i <= 65; i += 1) {
        s.db
          .insert(message)
          .values({
            id: `m-fp-${i}`,
            conversationId: cid,
            role: 'assistant',
            content: '```md\n- [x] fenced false positive\n```',
            createdAt: now + i,
          })
          .run();
      }
      s.db
        .insert(message)
        .values({
          id: 'm-user-todo',
          conversationId: cid,
          role: 'user',
          content: '- [x] User checklist ignored',
          createdAt: now + 100,
        })
        .run();
    });

    expect(latestAgentTodo(s.db, cid)).toEqual([
      { text: 'First step', state: 'done' },
      { text: 'Second step', state: 'todo' },
    ]);

    s.db
      .insert(message)
      .values({
        id: 'm-toolcall-todo',
        conversationId: cid,
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            name: 'TodoWrite',
            arguments: { todos: [{ content: 'Ship fix', status: 'in_progress' }] },
          },
        },
        createdAt: now + 200,
      })
      .run();

    expect(latestAgentTodo(s.db, cid)).toEqual([{ text: 'Ship fix', state: 'doing' }]);
  });

  test('handles 10,000 messages without agentTodo using bounded indexed SQL statements and returns complete 50-item first page', async () => {
    s = bootServer();
    const cid = 'build-10k-5875';
    const now = seedBuild(cid);

    s.db.transaction(() => {
      for (let i = 0; i < 10_000; i += 1) {
        s.db
          .insert(message)
          .values({
            id: `m-${i}`,
            conversationId: cid,
            role: i % 2 === 0 ? 'user' : 'assistant',
            content: `Plain message body ${i}`,
            createdAt: now + i,
          })
          .run();
      }
    });

    const sqlite = sqliteClientOf(s.db);
    const executedSql: string[] = [];
    const originalPrepare = sqlite.prepare.bind(sqlite);
    const prepareSpy = vi.spyOn(sqlite, 'prepare').mockImplementation((source: string) => {
      executedSql.push(source);
      return originalPrepare(source);
    });

    const res = await req(s.app, 'GET', `/api/conversations/${cid}/messages?limit=50`);
    prepareSpy.mockRestore();

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ id: string }>;
      agentTodo: unknown;
      nextCursor: string | null;
    };
    expect(body.messages).toHaveLength(50);
    expect(body.agentTodo).toBeNull();
    expect(body.nextCursor).toBe('m-9950');

    const messageQueries = executedSql.filter((q) => /\bfrom\s+"?message"?\b/i.test(q));
    expect(messageQueries).toHaveLength(2);
    expect(executedSql.length).toBeLessThanOrEqual(8);

    const plans = messageQueries.map((query) => {
      const bindCount = query.match(/\?/g)?.length ?? 0;
      const rows = originalPrepare(`EXPLAIN QUERY PLAN ${query}`).all(
        ...Array<string>(bindCount).fill(cid),
      );
      return rows
        .map((row: unknown) =>
          typeof row === 'object' && row !== null && 'detail' in row ? String(row.detail) : '',
        )
        .join(' | ');
    });
    expect(plans.some((d) => d.includes('message_conversation_created_idx'))).toBe(true);
    expect(plans.some((d) => d.includes('message_conversation_role_created_idx'))).toBe(true);
    for (const detail of plans) {
      expect(detail).not.toContain('SCAN message');
      expect(detail).not.toContain('TEMP B-TREE');
    }
  });
});
