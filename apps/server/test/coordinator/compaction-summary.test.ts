import { COMPACTION_ROW_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { sqliteClientOf } from '../../src/db/client.js';
import { chiefMessage, todo } from '../../src/db/schema.js';
import { HttpError } from '../../src/lib/errors.js';
import { recordCompactionMarker } from '../../src/runtime/conversations/compaction-state.js';
import { readCompactionSummary } from '../../src/runtime/conversations/compaction-summary.js';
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

test('readCompactionSummary clamps >30 tasks, >20 pending items, and overlong strings in deterministic and model paths', async () => {
  const longTitle = `超长任务标题-${'甲'.repeat(340)}`;
  const longQuestion = `超长问题-${'乙'.repeat(1180)}`;
  const rows: Array<{
    id: string;
    threadId: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    createdAt: number;
  }> = [
    {
      id: 'clamp-u1',
      threadId: H.threadId,
      role: 'user',
      content: '批量排查 35 个任务和 25 个待确认问题',
      createdAt: BASE + 1,
    },
  ];
  for (let i = 1; i <= 35; i += 1) {
    rows.push({
      id: `clamp-tc-${i}`,
      threadId: H.threadId,
      role: 'assistant',
      content: JSON.stringify({
        kind: 'toolcall',
        call: {
          id: `call-clamp-${i}`,
          name: 'dispatch_task',
          arguments: { title: i === 35 ? longTitle : `任务 ${i}` },
          result: JSON.stringify({ todoId: `clamp-todo-${i}` }),
          isError: false,
        },
      }),
      createdAt: BASE + 10 + i,
    });
  }
  for (let i = 1; i <= 25; i += 1) {
    rows.push({
      id: `clamp-q-${i}`,
      threadId: H.threadId,
      role: 'assistant',
      content: JSON.stringify({
        kind: 'ask_user_question',
        requestId: `clamp-ask-${i}`,
        status: 'pending',
        questions: [
          { header: `确认 ${i}`, question: i === 1 ? longQuestion : `问题 ${i}`, options: [] },
        ],
        answers: null,
      }),
      createdAt: BASE + 100 + i,
    });
  }
  rows.push(
    {
      id: 'clamp-marker-det',
      threadId: H.threadId,
      role: 'system',
      content: JSON.stringify({
        kind: COMPACTION_ROW_KIND,
        firstKept: 'clamp-det',
        entries: 61,
        boundaryAt: null,
      }),
      createdAt: BASE + 200,
    },
    {
      id: 'clamp-marker-model',
      threadId: H.threadId,
      role: 'system',
      content: JSON.stringify({
        kind: COMPACTION_ROW_KIND,
        firstKept: 'clamp-model',
        entries: 61,
        boundaryAt: null,
      }),
      createdAt: BASE + 201,
    },
  );
  H.s.db.insert(chiefMessage).values(rows).run();

  const scope = { threadId: H.threadId, userId: H.userId, teamId: H.teamId };
  const det = await readCompactionSummary({ db: H.s.db }, scope, 'clamp-marker-det');
  expect(det.empty).toBe(false);
  expect(det.summary?.source).toBe('deterministic');
  expect(det.summary?.tasks.length).toBeLessThanOrEqual(30);
  expect(det.summary?.tasks.some((t) => t.todoId === 'clamp-todo-35')).toBe(true);
  expect(det.summary?.tasks.every((t) => t.title.length <= 300)).toBe(true);
  expect(det.summary?.pending.length).toBeLessThanOrEqual(20);
  expect(det.summary?.pending.every((p) => p.length <= 1000)).toBe(true);

  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'clamp-m2-u',
        threadId: H.threadId,
        role: 'user',
        content: '再汇总一次',
        createdAt: BASE + 210,
      },
      ...Array.from({ length: 35 }, (_, idx) => {
        const i = idx + 1;
        return {
          id: `clamp-m2-tc-${i}`,
          threadId: H.threadId,
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: 'toolcall',
            call: {
              id: `call-clamp-m2-${i}`,
              name: 'dispatch_task',
              arguments: { title: i === 35 ? longTitle : `新任务 ${i}` },
              result: JSON.stringify({ todoId: `clamp-m2-todo-${i}` }),
              isError: false,
            },
          }),
          createdAt: BASE + 220 + i,
        };
      }),
      ...Array.from({ length: 25 }, (_, idx) => {
        const i = idx + 1;
        return {
          id: `clamp-m2-q-${i}`,
          threadId: H.threadId,
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: 'ask_user_question',
            requestId: `clamp-m2-ask-${i}`,
            status: 'pending',
            questions: [{ header: `再确认 ${i}`, question: `再问 ${i}`, options: [] }],
            answers: null,
          }),
          createdAt: BASE + 300 + i,
        };
      }),
      {
        id: 'clamp-marker-model-run',
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({
          kind: COMPACTION_ROW_KIND,
          firstKept: 'clamp-model-run',
          entries: 61,
          boundaryAt: null,
        }),
        createdAt: BASE + 400,
      },
    ])
    .run();

  const model = await readCompactionSummary(
    {
      db: H.s.db,
      summarize: async () =>
        JSON.stringify({
          lead: '甲'.repeat(1200),
          decisions: Array.from({ length: 30 }, (_, i) => `结论 ${i}`),
          tasks: [{ todoId: 'clamp-m2-todo-35', title: '模型标题', note: '注'.repeat(500) }],
          pending: Array.from({ length: 20 }, (_, i) => `待办 ${i}`),
          narrative: [{ label: '标'.repeat(80), text: '文'.repeat(1000) }],
          clues: ['线'.repeat(500)],
        }),
    },
    scope,
    'clamp-marker-model-run',
  );
  expect(model.empty).toBe(false);
  expect(model.summary?.source).toBe('model');
  expect(model.summary?.tasks.length).toBeLessThanOrEqual(30);
  expect(model.summary?.tasks.some((t) => t.todoId === 'clamp-m2-todo-35')).toBe(true);
  expect(model.summary?.pending.length).toBeLessThanOrEqual(20);
  expect((model.summary?.lead ?? '').length).toBeLessThanOrEqual(1000);
});

test('compaction summary HTTP route handles colon-encoded markerId, recovers legacy malformed summary, handles legacy phase, and keeps cross-user 404', async () => {
  const legacyTodoId = 'todo-legacy-phase-1';
  H.s.db
    .insert(todo)
    .values({
      id: legacyTodoId,
      teamId: H.teamId,
      projectId: H.projectId,
      title: '遗留阶段任务',
      spec: '',
      phase: 'building',
      phaseAt: BASE,
      seqNum: 500,
      orderIndex: 0,
      hasChanges: false,
      hasPlan: false,
      v: 1,
    })
    .run();
  sqliteClientOf(H.s.db)
    .prepare('UPDATE todo SET phase = ? WHERE id = ?')
    .run('legacy_unknown', legacyTodoId);

  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'colon-u1',
        threadId: H.threadId,
        role: 'user',
        content: '核对带冒号 ID 与遗留阶段 [遗留阶段任务](todo:todo-legacy-phase-1)',
        createdAt: BASE + 10,
      },
    ])
    .run();

  const colonMarkerId = recordCompactionMarker(
    { db: H.s.db },
    {
      threadId: H.threadId,
      firstKept: `sess_real:epoch-2:${BASE}`,
      entries: 3,
      reason: 'idle_pre_ttl',
      summaryChars: 0,
      boundaryAt: BASE + 20,
    },
  );
  expect(colonMarkerId).toBe(`compaction-${H.threadId}-sess_real:epoch-2:${BASE}`);
  H.s.db
    .update(chiefMessage)
    .set({ createdAt: BASE + 21 })
    .where(eq(chiefMessage.id, colonMarkerId ?? ''))
    .run();

  const colonRes = await H.s.app.request(
    `/api/teams/${H.teamId}/chief/threads/${H.threadId}/compactions/${encodeURIComponent(colonMarkerId ?? '')}`,
  );
  expect(colonRes.status).toBe(200);
  const colonBody = (await colonRes.json()) as {
    markerId: string;
    empty: boolean;
    summary: { tasks: Array<{ todoId: string | null; phase: string | null }> };
  };
  expect(colonBody.empty).toBe(false);
  expect(colonBody.summary.tasks).toEqual([
    expect.objectContaining({ todoId: legacyTodoId, phase: null }),
  ]);

  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'legacy-u1',
        threadId: H.threadId,
        role: 'user',
        content: '旧格式摘要恢复测试',
        createdAt: BASE + 30,
      },
      {
        id: 'legacy-marker-1',
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({
          kind: COMPACTION_ROW_KIND,
          firstKept: 'legacy-1',
          entries: 2,
          boundaryAt: BASE + 40,
          summary: 'legacy-string',
        }),
        createdAt: BASE + 41,
      },
    ])
    .run();

  const legacyRes = await H.s.app.request(
    `/api/teams/${H.teamId}/chief/threads/${H.threadId}/compactions/legacy-marker-1`,
  );
  expect(legacyRes.status).toBe(200);
  const legacyBody = (await legacyRes.json()) as { empty: boolean; summary: { lead: string } };
  expect(legacyBody.empty).toBe(false);
  expect(legacyBody.summary.lead).toContain('旧格式摘要恢复测试');

  await expect(
    readCompactionSummary(
      { db: H.s.db },
      { threadId: H.threadId, userId: 'other-user-negative-control', teamId: H.teamId },
      'legacy-marker-1',
    ),
  ).rejects.toThrow(HttpError);
});
