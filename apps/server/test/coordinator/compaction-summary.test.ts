import { COMPACTION_ROW_KIND } from '@cairn/shared';
import { expect, test } from 'vitest';
import { chiefMessage } from '../../src/db/schema.js';
import { readCompactionSummary } from '../../src/services/conversations/compaction-summary.js';
import { H, registerChiefHarness } from '../chief-harness.js';

registerChiefHarness();

const BASE = 1_700_000_000_000;

test('readCompactionSummary extracts tasks from toolcall arguments, MCP array results, and markdown links', async () => {
  const exact64 = 'a'.repeat(64);
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'u-64',
        threadId: H.threadId,
        role: 'user',
        content: exact64,
        createdAt: BASE + 10,
      },
      {
        id: 'tc-empty-first',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: 'toolcall',
          call: {
            id: 'c1',
            name: 'dispatch_task',
            arguments: {},
            result: JSON.stringify({ todoId: 'todo-empty-first' }),
            isError: false,
          },
        }),
        createdAt: BASE + 20,
      },
      {
        id: 'a-fill-title',
        threadId: H.threadId,
        role: 'assistant',
        content: [{ type: 'text', text: '进度同步 [补全后的标题](todo:todo-empty-first)' }],
        createdAt: BASE + 30,
      },
      {
        id: 'tc-arg-title',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: 'toolcall',
          call: {
            id: 'c2',
            name: 'dispatch_task',
            arguments: { title: '来自参数的标题' },
            result: JSON.stringify({ todoId: 'todo-from-arg-title' }),
            isError: false,
          },
        }),
        createdAt: BASE + 40,
      },
      {
        id: 'tc-arg-id',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: 'toolcall',
          call: {
            id: 'c3',
            name: 'update_todo',
            arguments: { todoId: 'todo-from-arg-id' },
            result: JSON.stringify({ title: '来自更新的标题' }),
            isError: false,
          },
        }),
        createdAt: BASE + 50,
      },
      {
        id: 'tc-mcp-array',
        threadId: H.threadId,
        role: 'assistant',
        content: JSON.stringify({
          kind: 'toolcall',
          call: {
            id: 'c4',
            name: 'dispatch_task',
            arguments: {},
            result: JSON.stringify([
              {
                type: 'text',
                text: JSON.stringify({ todoId: 'todo-mcp-array', title: '数组文本提取' }),
              },
            ]),
            isError: false,
          },
        }),
        createdAt: BASE + 60,
      },
      {
        id: 'marker-mutants',
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({
          kind: COMPACTION_ROW_KIND,
          firstKept: '50',
          entries: 6,
          boundaryAt: null,
        }),
        createdAt: BASE + 70,
      },
    ])
    .run();

  const res = await readCompactionSummary(
    { db: H.s.db },
    { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
    'marker-mutants',
  );

  expect(res.empty).toBe(false);
  expect(res.summary?.lead).toContain(exact64);
  expect(res.summary?.lead).not.toContain('…');
  expect(res.summary?.tasks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ todoId: 'todo-empty-first', title: '补全后的标题' }),
      expect.objectContaining({ todoId: 'todo-from-arg-title', title: '来自参数的标题' }),
      expect.objectContaining({ todoId: 'todo-from-arg-id', title: '来自更新的标题' }),
      expect.objectContaining({ todoId: 'todo-mcp-array', title: '数组文本提取' }),
    ]),
  );
  expect(res.summary?.tasks).toHaveLength(4);
});

test('readCompactionSummary deterministic fallback retains hard constraints from turns 5+ and latest turns (#7023)', async () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'cr-u1',
        threadId: H.threadId,
        role: 'user',
        content: 'Prepare the billing proxy cutover for this week.',
        createdAt: BASE + 100,
      },
      {
        id: 'cr-a1',
        threadId: H.threadId,
        role: 'assistant',
        content: 'Reviewing current staging listener and traffic split.',
        createdAt: BASE + 110,
      },
      {
        id: 'cr-u2',
        threadId: H.threadId,
        role: 'user',
        content: 'General status check: metrics dashboard looks calm.',
        createdAt: BASE + 120,
      },
      {
        id: 'cr-u3',
        threadId: H.threadId,
        role: 'user',
        content: 'Also confirm QA signed off on the copy tweaks.',
        createdAt: BASE + 130,
      },
      {
        id: 'cr-u4',
        threadId: H.threadId,
        role: 'user',
        content: 'Check team availability for the afternoon standup.',
        createdAt: BASE + 140,
      },
      {
        id: 'cr-u5',
        threadId: H.threadId,
        role: 'user',
        content: 'Hard rule: NEVER run migration before Sunday 03:00 UTC.',
        createdAt: BASE + 150,
      },
      {
        id: 'cr-u6',
        threadId: H.threadId,
        role: 'user',
        content:
          'Health check port must stay on 9443; rollback command is helm rollback billing-proxy 18.',
        createdAt: BASE + 160,
      },
      {
        id: 'cr-u7',
        threadId: H.threadId,
        role: 'user',
        content: 'On-call approval owner is Priya; config path apps/server/src/index.ts.',
        createdAt: BASE + 170,
      },
      {
        id: 'cr-a2',
        threadId: H.threadId,
        role: 'assistant',
        content: '严禁直接推送 main，截止时间 2026-12-10，观察端口 :9091。',
        createdAt: BASE + 180,
      },
      {
        id: 'cr-u8',
        threadId: H.threadId,
        role: 'user',
        content: 'Final wrap-up note: draft the release checklist and ping me when ready.',
        createdAt: BASE + 190,
      },
      {
        id: 'marker-constraints',
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({
          kind: COMPACTION_ROW_KIND,
          firstKept: '90',
          entries: 10,
          boundaryAt: null,
        }),
        createdAt: BASE + 200,
      },
    ])
    .run();

  const res = await readCompactionSummary(
    { db: H.s.db },
    { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
    'marker-constraints',
  );

  expect(res.empty).toBe(false);
  expect(res.summary?.source).toBe('deterministic');
  const joinedNarrative = (res.summary?.narrative ?? []).map((item) => item.text).join('\n');
  const joinedDecisions = (res.summary?.decisions ?? []).join('\n');
  const joined = `${joinedNarrative}\n${joinedDecisions}`;

  expect(joinedNarrative).toContain('Prepare the billing proxy cutover');
  expect(joined).toContain('NEVER run migration before Sunday 03:00 UTC');
  expect(joined).toContain('9443');
  expect(joined).toContain('helm rollback billing-proxy 18');
  expect(joined).toContain('Priya');
  expect(joined).toContain('apps/server/src/index.ts');
  expect(joined).toContain('严禁直接推送 main');
  expect(joined).toContain('2026-12-10');
  expect(joined).toContain(':9091');
  expect(joinedNarrative).toContain('draft the release checklist');
});

test('the model is asked in English and told who said what and which questions wait', async () => {
  const row = (id: string, role: 'user' | 'assistant' | 'system', content: string, at: number) => ({
    id,
    threadId: H.threadId,
    role,
    content,
    createdAt: BASE + at,
  });
  const marker = (id: string, at: number) =>
    row(
      id,
      'system',
      JSON.stringify({ kind: COMPACTION_ROW_KIND, firstKept: '50', entries: 2, boundaryAt: null }),
      at,
    );
  const asked: string[] = [];
  const summarize = async (prompt: string) => {
    asked.push(prompt);
    return JSON.stringify({ lead: '按钮用绿色。' });
  };
  const scope = { threadId: H.threadId, userId: H.userId, teamId: H.teamId };
  H.s.db
    .insert(chiefMessage)
    .values([
      row('p-u', 'user', '按钮用绿色', 10),
      row('p-a', 'assistant', '好的', 20),
      marker('p-m1', 30),
      row(
        'p-q',
        'assistant',
        JSON.stringify({
          kind: 'ask_user_question',
          requestId: 'ask-1',
          status: 'pending',
          questions: [{ header: '标题', question: '要加粗吗？', options: [] }],
          answers: null,
        }),
        40,
      ),
      row('p-u2', 'user', '再想想', 50),
      marker('p-m2', 60),
    ])
    .run();

  const first = await readCompactionSummary({ db: H.s.db, summarize }, scope, 'p-m1');
  await readCompactionSummary({ db: H.s.db, summarize }, scope, 'p-m2');

  expect(first.summary).toMatchObject({ source: 'model', lead: '按钮用绿色。' });
  expect(asked[0]).toContain('User: 按钮用绿色\nCoordinator: 好的');
  expect(asked[0]).toContain('Questions waiting for the user:\n(none)');
  expect(asked[1]).toContain('Questions waiting for the user:\n- 标题：要加粗吗？');
  expect(asked[0]).toContain('in the language the user writes in');
});
