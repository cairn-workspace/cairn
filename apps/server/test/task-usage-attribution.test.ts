import { type ConversationUsage, searchResponseSchema, todoRecordSchema } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import { session, todo as todoTable, tokenUsage } from '../src/db/schema.js';
import { conversationUsage } from '../src/services/conversations/conversation-usage.js';
import { dailyUsage } from '../src/services/providers/usage-daily.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

const DAY = Date.parse('2026-12-18T10:00:00+08:00');
const MODEL = 'gemini-pro-orchestrator-neon';

async function worldWithWorkerSession() {
  const s: TestServer = bootServer();
  disposables.push(() => s.dispose());
  const projectId = await postProject(s.app);
  const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'OAR task',
    spec: '',
  });
  const todoId = ((await created.json()) as { id: string }).id;
  const sessionId = 'oar-worker-session-1';
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      projectId,
      epochCursors: {},
      createdAt: DAY,
      updatedAt: DAY,
    })
    .run();
  s.db.update(todoTable).set({ latestBuildId: sessionId, lastRunAt: DAY }).run();
  s.db
    .insert(tokenUsage)
    .values({
      buildId: sessionId,
      model: MODEL,
      input: 40_000,
      output: 2_000,
      cacheRead: 30_000,
      cacheWrite: 0,
      costInput: 0.4,
      costOutput: 0.2,
      costCacheRead: 0.03,
      costCacheWrite: 0,
      costTotal: 0.63,
    })
    .run();
  return { s, projectId, todoId, sessionId };
}

describe('OAR worker task usage (session id in token_usage, no build row)', () => {
  test('daily usage counts the worker on its session day and names its task', async () => {
    const { s, projectId, todoId } = await worldWithWorkerSession();
    const days = dailyUsage(s.db, s.team.id, {
      days: 7,
      tz: 'Asia/Shanghai',
      now: DAY + 3_600_000,
    }).days;
    expect(days).toHaveLength(1);
    expect(days[0]).toMatchObject({
      date: '2026-12-18',
      coordinator: 0,
      tasks: 72_000,
      projects: { [projectId]: 72_000 },
      todos: [todoId],
    });
  });

  test('daily usage still counts a worker session its task no longer points at', async () => {
    const { s, todoId } = await worldWithWorkerSession();
    s.db
      .insert(session)
      .values({
        id: 'oar-worker-session-0',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        epochCursors: {},
        createdAt: DAY,
        updatedAt: DAY,
      })
      .run();
    s.db
      .insert(tokenUsage)
      .values({ buildId: 'oar-worker-session-0', model: MODEL, input: 1_000 })
      .run();
    const days = dailyUsage(s.db, s.team.id, {
      days: 7,
      tz: 'Asia/Shanghai',
      now: DAY + 3_600_000,
    }).days;
    expect(days[0]).toMatchObject({ tasks: 73_000, todos: [todoId] });
  });

  test('the usage page lists the task conversation with the worker tokens and cost', async () => {
    const { s, todoId } = await worldWithWorkerSession();
    const usage: ConversationUsage = conversationUsage(s.db, s.team.id);
    expect(usage.conversations).toHaveLength(1);
    expect(usage.conversations[0]).toMatchObject({
      id: todoId,
      kind: 'task',
      tokens: 72_000,
      cost: 0.63,
    });
  });

  test('the task record carries the worker cost', async () => {
    const { s, todoId } = await worldWithWorkerSession();
    const res = await req(s.app, 'GET', `/api/todos/${todoId}`);
    expect(todoRecordSchema.parse(await res.json()).usageCost).toMatchObject({
      total: 0.63,
      priced: true,
    });
  });

  test('the cost: search filter prices a task by its worker session', async () => {
    const { s, todoId } = await worldWithWorkerSession();
    const search = async (q: string) => {
      const res = await req(s.app, 'GET', `/api/search?q=${encodeURIComponent(q)}`);
      return searchResponseSchema.parse(await res.json()).todos.map((t) => t.id);
    };
    expect(await search('cost:>0.5')).toEqual([todoId]);
    expect(await search('cost:>0.7')).toEqual([]);
  });
});
