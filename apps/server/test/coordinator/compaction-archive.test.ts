import { COMPACTION_ROW_KIND } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { chiefMessage, todo } from '../../src/db/schema.js';
import { HttpError } from '../../src/lib/errors.js';
import { rewindChiefThread } from '../../src/services/chief.js';
import { readHistory, searchHistory } from '../../src/services/chief-history.js';
import {
  compactionMarkerOf,
  recordCompactionMarker,
  saveCompactionSummary,
} from '../../src/services/compaction-state.js';
import { readCompactionSummary } from '../../src/services/compaction-summary.js';
import { H, registerChiefHarness, toolDeps } from '../chief-harness.js';

registerChiefHarness();

const BASE = 1_700_000_000_000;

function markerRow(id: string, createdAt: number, content?: string) {
  return {
    id,
    threadId: H.threadId,
    role: 'system' as const,
    content:
      content ??
      JSON.stringify({ kind: COMPACTION_ROW_KIND, firstKept: '40', entries: 12, boundaryAt: null }),
    createdAt,
  };
}

function markers() {
  return H.s.db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, H.threadId), eq(chiefMessage.role, 'system')))
    .all()
    .filter((row) => String(row.content).includes(COMPACTION_ROW_KIND));
}

function insertTodoRow(id: string, seqNum: number, title: string, phase: 'building' | 'done') {
  H.s.db
    .insert(todo)
    .values({
      id,
      teamId: H.teamId,
      projectId: H.projectId,
      title,
      spec: '',
      phase,
      phaseAt: BASE,
      seqNum,
      orderIndex: 0,
      hasChanges: false,
      hasPlan: false,
      v: 1,
    })
    .run();
}

test('a replayed compaction writes one divider', () => {
  const published: string[] = [];
  const publishedContent: string[] = [];
  const hub = {
    publishMessage: (_threadId: string, row: { id: string; content?: unknown }) => {
      published.push(row.id);
      publishedContent.push(String(row.content));
    },
  };
  const input = {
    threadId: H.threadId,
    firstKept: '40',
    entries: 12,
    reason: 'threshold',
    summaryChars: 900,
  };
  const first = recordCompactionMarker({ db: H.s.db, hub }, input);
  const second = recordCompactionMarker({ db: H.s.db, hub }, input);
  expect(first).not.toBeNull();
  expect(second).toBe(first);
  expect(markers()).toHaveLength(1);
  expect(published).toEqual([first]);
  expect(publishedContent).toEqual([JSON.stringify({ kind: COMPACTION_ROW_KIND })]);
  expect(JSON.parse(String(markers()[0]?.content))).toMatchObject({ firstKept: '40' });
});

test('an empty segment writes no marker', () => {
  expect(
    recordCompactionMarker(
      { db: H.s.db, hub: { publishMessage: () => {} } },
      { threadId: H.threadId, firstKept: '41', entries: 0, reason: 'threshold', summaryChars: 0 },
    ),
  ).toBeNull();
  expect(markers()).toHaveLength(0);
});

test('history tools search and page a tool result that compaction removed', async () => {
  const fact = 'deploy token rotates at 03:17 in build-4711';
  H.s.db
    .insert(chiefMessage)
    .values({
      id: 'tool-row-1',
      threadId: H.threadId,
      role: 'assistant',
      content: JSON.stringify({
        kind: 'toolcall',
        call: {
          id: 'call-1',
          name: 'run_builds',
          arguments: { todoIds: ['b'] },
          result: [{ type: 'text', text: `noise\n${fact}\nnoise` }],
          isError: false,
        },
      }),
      createdAt: BASE,
    })
    .run();
  const scope = { threadId: H.threadId, userId: H.userId, teamId: H.teamId };
  const found = await searchHistory(H.s.db, scope, { query: 'rotates 03:17' });
  expect(found.hits).toHaveLength(1);
  expect(found.hits[0]?.id).toBe('tool-row-1');
  expect(found.hits[0]?.snippet).toContain('03:17');
  const read = readHistory(H.s.db, scope, ['tool-row-1']);
  expect(read.messages[0]?.content).toContain(fact);
  expect(read.messages[0]?.content).not.toContain('payload omitted');
});

test('marker and summary reads are scoped and tolerate empty or missing markers', async () => {
  H.s.db.insert(chiefMessage).values(markerRow('bad-marker', BASE)).run();
  const scope = { threadId: H.threadId, userId: H.userId, teamId: H.teamId };
  await expect(readCompactionSummary({ db: H.s.db }, scope, 'missing')).rejects.toThrow(HttpError);
  await expect(
    readCompactionSummary({ db: H.s.db }, { ...scope, userId: 'someone-else' }, 'bad-marker'),
  ).rejects.toThrow(HttpError);
  expect(readHistory(H.s.db, scope, ['bad-marker']).messages[0]?.content).toBe('');
  const emptyRes = await readCompactionSummary({ db: H.s.db }, scope, 'bad-marker');
  expect(emptyRes).toEqual({ markerId: 'bad-marker', empty: true, summary: null });
});

test('an unresolved boundary falls back to the previous divider', async () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      markerRow('divider-1', BASE),
      {
        id: 'user-1',
        threadId: H.threadId,
        role: 'user' as const,
        content: '排查桌面端窗口拖动问题',
        createdAt: BASE + 10,
      },
      {
        id: 'robot-1',
        threadId: H.threadId,
        role: 'assistant' as const,
        content: [{ type: 'text', text: '已确认顶栏拦截区域原因' }],
        createdAt: BASE + 20,
      },
      markerRow('divider-2', BASE + 30),
    ])
    .run();
  const res = await readCompactionSummary(
    { db: H.s.db },
    { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
    'divider-2',
  );
  expect(res.empty).toBe(false);
  expect(res.summary?.messageCount).toBe(2);
  expect(res.summary?.lead).toContain('排查桌面端窗口拖动问题');
});

test('the previous marker boundary, not its write time, starts the next segment', async () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'old-before-first',
        threadId: H.threadId,
        role: 'user' as const,
        content: '旧片段的专属内容',
        createdAt: BASE,
      },
      markerRow(
        'divider-first',
        BASE + 10,
        JSON.stringify({
          kind: COMPACTION_ROW_KIND,
          firstKept: '30',
          entries: 4,
          boundaryAt: BASE + 5,
        }),
      ),
      {
        id: 'kept-last-time',
        threadId: H.threadId,
        role: 'user' as const,
        content: '新片段才纳入的内容',
        createdAt: BASE + 20,
      },
      markerRow('divider-second', BASE + 30),
    ])
    .run();
  const res = await readCompactionSummary(
    { db: H.s.db },
    { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
    'divider-second',
  );
  expect(res.empty).toBe(false);
  expect(res.summary?.messageCount).toBe(1);
  expect(res.summary?.lead).toContain('新片段才纳入的内容');
  expect(res.summary?.lead).not.toContain('旧片段的专属内容');
});

test('a multi-row boundary entry is excluded as a whole', async () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'text-row',
        threadId: H.threadId,
        role: 'assistant' as const,
        content: [{ type: 'text', text: 'kept verbatim' }],
        createdAt: BASE,
      },
      {
        id: 'tool-row',
        threadId: H.threadId,
        role: 'assistant' as const,
        content: JSON.stringify({
          kind: 'toolcall',
          call: { id: 'c1', name: 'todos', arguments: {}, result: 'kept too', isError: false },
        }),
        createdAt: BASE,
      },
      markerRow('divider-3', BASE + 50),
    ])
    .run();
  const boundary = recordCompactionMarker(
    { db: H.s.db, hub: { publishMessage: () => {} } },
    { threadId: H.threadId, firstKept: '40', entries: 5, reason: 'threshold', summaryChars: 1 },
  );
  const res = await readCompactionSummary(
    { db: H.s.db },
    { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
    boundary ?? '',
  );
  expect(res.empty).toBe(true);
  expect(res.summary).toBeNull();
});

test('a rewind removes the divider it rewinds past', async () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'anchor',
        threadId: H.threadId,
        role: 'user' as const,
        content: 'anchor',
        createdAt: BASE,
      },
      markerRow('divider-4', BASE + 10),
    ])
    .run();
  rewindChiefThread(toolDeps(), H.teamId, H.threadId, { messageId: 'anchor' });
  expect(markers().map((row) => row.id)).not.toContain('divider-4');
  await expect(
    readCompactionSummary(
      { db: H.s.db },
      { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
      'divider-4',
    ),
  ).rejects.toThrow(HttpError);
});

test('toolcall dispatch JSON is stripped and linked todos receive live phases', async () => {
  const todoId = 'todo-flash-138';
  insertTodoRow(todoId, 138, '排查并修复发消息时界面一闪一闪的状态问题', 'building');
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'u-flash',
        threadId: H.threadId,
        role: 'user' as const,
        content: '还有一个问题就是在发信息的时候有一闪一闪的状态',
        createdAt: BASE + 10,
      },
      {
        id: 'tool-dispatch',
        threadId: H.threadId,
        role: 'assistant' as const,
        content: JSON.stringify({
          kind: 'toolcall',
          call: {
            id: 'call-dispatch-1',
            name: 'dispatch_task',
            arguments: { title: '排查并修复发消息时界面一闪一闪的状态问题' },
            result: JSON.stringify({
              id: todoId,
              todoId,
              seqNum: 138,
              title: '排查并修复发消息时界面一闪一闪的状态问题',
              workerSessionId: 'yxyaragJfj2tWOUXX8MKS',
            }),
            isError: false,
          },
        }),
        createdAt: BASE + 20,
      },
      {
        id: 'a-flash',
        threadId: H.threadId,
        role: 'assistant' as const,
        content: [
          {
            type: 'text',
            text: `已新开任务 [排查并修复发消息时界面一闪一闪的状态问题](todo:${todoId})，完成后会自动汇报。`,
          },
        ],
        createdAt: BASE + 30,
      },
      markerRow('divider-clean', BASE + 40),
    ])
    .run();

  const res = await readCompactionSummary(
    { db: H.s.db },
    { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
    'divider-clean',
  );
  const serialized = JSON.stringify(res);
  expect(serialized).not.toContain('toolcall');
  expect(serialized).not.toContain('workerSessionId');
  expect(serialized).not.toContain('yxyaragJfj2tWOUXX8MKS');
  expect(res.empty).toBe(false);
  expect(res.summary?.tasks).toEqual([
    expect.objectContaining({
      todoId,
      title: '排查并修复发消息时界面一闪一闪的状态问题',
      phase: 'building',
    }),
  ]);
});

test('historical markers without cached summary generate on demand once and reuse cache', async () => {
  const todoId = 'todo-cache-1';
  insertTodoRow(todoId, 139, '排查并优化发消息后响应等待时间过长的问题', 'building');
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'u-slow',
        threadId: H.threadId,
        role: 'user' as const,
        content: '发信息后等待响应太久，尽量提速',
        createdAt: BASE + 10,
      },
      {
        id: 'a-slow',
        threadId: H.threadId,
        role: 'assistant' as const,
        content: [
          {
            type: 'text',
            text: `已派给任务 [排查并优化发消息后响应等待时间过长的问题](todo:${todoId})。`,
          },
        ],
        createdAt: BASE + 20,
      },
      markerRow('divider-ondemand', BASE + 30),
    ])
    .run();

  let calls = 0;
  const summarize = async () => {
    calls += 1;
    return JSON.stringify({
      lead: '本段围绕首响延迟展开排查。',
      decisions: ['优先治理热路径首响延迟。'],
      tasks: [{ todoId, title: '排查并优化发消息后响应等待时间过长的问题', note: '正在定位阻塞' }],
      pending: ['确认等待上限预期'],
      narrative: [{ label: '排查启动', text: '已派发专项排查任务。' }],
      clues: ['热路径位于 `apps/server/src/services/oar-coordinator-supervisor.ts`'],
    });
  };

  const scope = { threadId: H.threadId, userId: H.userId, teamId: H.teamId };
  const first = await readCompactionSummary({ db: H.s.db, summarize }, scope, 'divider-ondemand');
  expect(calls).toBe(1);
  expect(first.summary?.source).toBe('model');
  expect(first.summary?.decisions).toEqual(['优先治理热路径首响延迟。']);
  expect(first.summary?.tasks[0]?.phase).toBe('building');

  const stored = H.s.db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, 'divider-ondemand'))
    .get();
  expect(compactionMarkerOf(stored?.content)?.summary?.source).toBe('model');

  H.s.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, todoId)).run();
  const second = await readCompactionSummary({ db: H.s.db, summarize }, scope, 'divider-ondemand');
  expect(calls).toBe(1);
  expect(second.summary?.source).toBe('model');
  expect(second.summary?.tasks[0]?.phase).toBe('done');
});

test('concurrent summary reads for the same marker coalesce to one model call', async () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'u-concurrent',
        threadId: H.threadId,
        role: 'user' as const,
        content: '并发读取摘要测试消息',
        createdAt: BASE + 10,
      },
      markerRow('divider-concurrent', BASE + 20),
    ])
    .run();

  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const summarize = async () => {
    calls += 1;
    await gate;
    return JSON.stringify({
      lead: '并发合并生成的结果。',
      decisions: ['同一压缩点只生成一次摘要。'],
      tasks: [],
      pending: [],
      narrative: [],
      clues: [],
    });
  };

  const scope = { threadId: H.threadId, userId: H.userId, teamId: H.teamId };
  const p1 = readCompactionSummary({ db: H.s.db, summarize }, scope, 'divider-concurrent');
  const p2 = readCompactionSummary({ db: H.s.db, summarize }, scope, 'divider-concurrent');
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(calls).toBe(1);
  expect(r1.summary?.lead).toBe('并发合并生成的结果。');
  expect(r2.summary?.lead).toBe('并发合并生成的结果。');
});

test('unregistered summary model falls back cleanly to deterministic summary without throwing', async () => {
  H.s.db
    .insert(chiefMessage)
    .values([
      {
        id: 'u-fallback',
        threadId: H.threadId,
        role: 'user' as const,
        content: '请帮我核对移动端弹窗宽度',
        createdAt: BASE + 10,
      },
      markerRow('divider-fallback', BASE + 20),
    ])
    .run();

  const res = await readCompactionSummary(
    { db: H.s.db, box: H.s.secretBox },
    { threadId: H.threadId, userId: H.userId, teamId: H.teamId },
    'divider-fallback',
  );
  expect(res.empty).toBe(false);
  expect(res.summary?.source).toBe('deterministic');
  expect(res.summary?.lead).toContain('请帮我核对移动端弹窗宽度');
});

test('summary HTTP route returns cached structured summary with live todo state', async () => {
  const todoId = 'todo-http-1';
  insertTodoRow(todoId, 140, '压缩弹窗改为结构简报', 'building');
  H.s.db
    .insert(chiefMessage)
    .values([markerRow('divider-http', BASE + 10)])
    .run();
  saveCompactionSummary(H.s.db, H.threadId, 'divider-http', {
    lead: '已确认采用结构简报展示摘要。',
    decisions: ['隐藏原始工具调用 JSON。'],
    tasks: [{ todoId, title: '旧标题' }],
    pending: [],
    narrative: [],
    clues: [],
    source: 'model',
    generatedAt: BASE + 10,
    startAt: BASE,
    endAt: BASE + 5,
    messageCount: 6,
  });

  const res = await H.s.app.request(
    `/api/teams/${H.teamId}/chief/threads/${H.threadId}/compactions/divider-http`,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    markerId: string;
    empty: boolean;
    summary: { lead: string; tasks: { todoId: string; title: string; phase: string }[] };
  };
  expect(body.markerId).toBe('divider-http');
  expect(body.empty).toBe(false);
  expect(body.summary.lead).toBe('已确认采用结构简报展示摘要。');
  expect(body.summary.tasks[0]).toMatchObject({
    todoId,
    title: '压缩弹窗改为结构简报',
    phase: 'building',
  });
});
