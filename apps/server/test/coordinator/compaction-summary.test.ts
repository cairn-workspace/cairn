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
