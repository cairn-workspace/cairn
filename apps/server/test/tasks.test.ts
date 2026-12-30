import type {
  NeedsYouQuery,
  Phase,
  ScheduleRecord,
  SearchResponse,
  TasksQuery,
  TodoOwner,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine,
  project,
  schedule,
  session,
  team,
  todo,
} from '../src/db/schema.js';
import { cancelQuestion } from '../src/services/coordinator/coordinator-question-store.js';
import {
  answerQuestion,
  createOrGetQuestion,
} from '../src/services/coordinator/coordinator-questions.js';
import { listTasks } from '../src/services/tasks/tasks.js';
import { createTodo, getTodo } from '../src/services/tasks/todos.js';
import * as ownership from '../src/system/owner.js';
import { bootServer, postProject, req, seedRoute } from './helpers.js';

const WEEK = 7 * 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

describe('sectionOf first-match table', () => {
  const cases: {
    phase: Phase;
    owner: TodoOwner;
    reason?: 'question' | 'needs_input' | 'failed' | 'handoff';
    from?: 'question' | 'failed' | 'blocked';
    section: string;
  }[] = [
    { phase: 'todo', owner: null, section: 'up_next' },
    { phase: 'queued', owner: null, section: 'working' },
    { phase: 'building', owner: null, section: 'working' },
    { phase: 'building', owner: null, section: 'working' },
    { phase: 'needs_input', owner: 'coordinator', reason: 'question', section: 'working' },
    { phase: 'failed', owner: 'coordinator', reason: 'failed', section: 'failed' },
    { phase: 'done', owner: null, section: 'working' },
    { phase: 'needs_input', owner: 'owner', reason: 'needs_input', section: 'needs_input' },
    { phase: 'building', owner: 'owner', reason: 'question', section: 'needs_input' },
    { phase: 'todo', owner: 'owner', reason: 'question', section: 'needs_input' },
    {
      phase: 'needs_input',
      owner: 'owner',
      reason: 'handoff',
      from: 'question',
      section: 'needs_input',
    },
    {
      phase: 'failed',
      owner: 'owner',
      reason: 'handoff',
      from: 'failed',
      section: 'failed',
    },
    {
      phase: 'building',
      owner: 'owner',
      reason: 'handoff',
      from: 'blocked',
      section: 'needs_input',
    },
    { phase: 'done', owner: null, section: 'resolved' },
    { phase: 'closed', owner: null, section: 'resolved' },
  ];
  for (const entry of cases) {
    for (const archived of [false, true]) {
      for (const age of [0, WEEK, WEEK + 1]) {
        test(`${entry.phase}/${entry.owner}/${entry.reason}${entry.from === undefined ? '' : `:${entry.from}`} archived=${archived} age=${age}`, () => {
          const terminal = entry.phase === 'done' || entry.phase === 'closed';
          const expected = terminal
            ? age > WEEK
              ? null
              : 'resolved'
            : archived
              ? null
              : entry.section;
          const owner =
            entry.owner === null
              ? null
              : ({
                  owner: entry.owner,
                  reason: entry.reason,
                  from: entry.from,
                  workKey: 'test',
                } as ownership.Ownership);
          expect(
            ownership.sectionOf(
              { phase: entry.phase, phaseAt: NOW - age, archivedAt: archived ? NOW : null },
              owner,
              NOW,
            ),
          ).toBe(expected);
        });
      }
    }
  }
});

test('every todo read derives section from current ownership, without reconciliation or notification', async () => {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const record = createTodo(s.svc, {
    teamId: s.team.id,
    projectId,
    title: 'Task',
    spec: '',
    createdBy: s.user.id,
    ownerId: s.user.id,
  });
  const checkpoint = s.db
    .select()
    .from(todo)
    .where(eq(todo.id, record.id))
    .get()?.lastNotifiedOwner;
  const publish = vi.spyOn(s.hub, 'publishNotification');
  expect(getTodo(s.svc, record.id)).toMatchObject({ owner: null, section: 'up_next' });
  for (const [phase, section] of [['needs_input', 'needs_input']] as const) {
    s.db.update(todo).set({ phase }).where(eq(todo.id, record.id)).run();
    expect(getTodo(s.svc, record.id)).toMatchObject({ owner: 'owner', section });
    const response = await req(s.app, 'GET', `/api/todos/${record.id}`);
    expect(await response.json()).toMatchObject({ section });
  }
  expect(publish).not.toHaveBeenCalled();
  expect(s.db.select().from(todo).where(eq(todo.id, record.id)).get()?.lastNotifiedOwner).toBe(
    checkpoint,
  );
});

test('one Tasks read includes open rows and recently archived rows; section uses phaseAt, not archive time', async () => {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const now = Date.now();
  for (const [id, phase, archivedAt, phaseAt] of [
    ['open', 'todo', null, now - 10 * WEEK],
    ['recent', 'done', now, now],
    ['old-resolution', 'closed', now, now - WEEK - 1000],
    ['old-archive', 'done', now - WEEK - 1000, now],
    ['abandoned', 'building', now, now],
    ['unarchived-old', 'done', null, now - WEEK - 1000],
  ] as const) {
    s.db
      .insert(todo)
      .values({
        id,
        teamId: s.team.id,
        projectId,
        title: id,
        spec: '',
        phase,
        archivedAt,
        phaseAt,
        seqNum: 1,
      })
      .run();
  }
  const response = await req(s.app, 'GET', `/api/tasks?teamId=${s.team.id}`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as TasksQuery;
  expect(body).not.toHaveProperty('todos');
  expect(body).not.toHaveProperty('questions');
  expect(
    body.entries
      .map((entry) => [entry.kind === 'todo' ? entry.id : entry.requestId, entry.section])
      .sort(),
  ).toEqual([
    ['abandoned', null],
    ['old-resolution', null],
    ['open', 'up_next'],
    ['recent', 'resolved'],
    ['unarchived-old', null],
  ]);
  const sectioned = (await (
    await req(s.app, 'GET', `/api/tasks?teamId=${s.team.id}&sectioned=1`)
  ).json()) as TasksQuery;
  expect(
    sectioned.entries
      .map((entry) => [entry.kind === 'todo' ? entry.id : entry.requestId, entry.section])
      .sort(),
  ).toEqual([
    ['open', 'up_next'],
    ['recent', 'resolved'],
  ]);
  expect((await req(s.app, 'GET', '/api/todos?archived=1')).status).toBe(200);
});

test('archiving a project removes its tasks from Tasks and needs-you without changing them', async () => {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const activeProjectId = await postProject(s.app, 'Active project');
  for (const [id, parent, phase] of [
    ['waiting', projectId, 'needs_input'],
    ['working', projectId, 'building'],
    ['queued', projectId, 'todo'],
    ['active-waiting', activeProjectId, 'needs_input'],
  ] as const) {
    s.db
      .insert(todo)
      .values({
        id,
        teamId: s.team.id,
        projectId: parent,
        title: id,
        spec: '',
        phase,
        phaseAt: Date.now(),
        seqNum: 1,
      })
      .run();
  }
  s.db
    .insert(schedule)
    .values({
      id: 'daily',
      teamId: s.team.id,
      projectId,
      todoId: 'queued',
      kind: 'daily',
      tz: 'UTC',
      createdBy: s.user.id,
      nextRunAt: Date.now() + WEEK,
    })
    .run();
  const read = async () => {
    const tasks = (await (await req(s.app, 'GET', '/api/tasks?sectioned=1')).json()) as TasksQuery;
    const needsYou = (await (await req(s.app, 'GET', '/api/needs-you')).json()) as NeedsYouQuery;
    const search = (await (
      await req(s.app, 'GET', '/api/search?q=is%3Awaiting')
    ).json()) as SearchResponse;
    const schedules = (await (
      await req(s.app, 'GET', '/api/schedules')
    ).json()) as ScheduleRecord[];
    return {
      waitingCount: tasks.entries.filter((row) => row.section === 'needs_input').length,
      taskIds: tasks.entries.flatMap((row) => (row.kind === 'todo' ? [row.id] : [])),
      waitingIds: needsYou.current.map((row) => row.todo.id).sort(),
      searchIds: search.todos.map((row) => row.id).sort(),
      schedules: schedules.map((row) => row.id),
    };
  };
  const before = await read();
  expect(before).toEqual({
    waitingCount: 2,
    taskIds: ['active-waiting', 'waiting', 'queued', 'working'],
    waitingIds: ['active-waiting', 'waiting'],
    searchIds: ['active-waiting', 'waiting'],
    schedules: ['daily'],
  });
  expect((await req(s.app, 'POST', `/api/projects/${projectId}/archive`)).status).toBe(200);
  expect(await read()).toEqual({
    waitingCount: 1,
    taskIds: ['active-waiting'],
    waitingIds: ['active-waiting'],
    searchIds: ['active-waiting'],
    schedules: [],
  });
  expect(getTodo(s.svc, 'waiting')).toMatchObject({ phase: 'needs_input', archivedAt: null });
  expect((await req(s.app, 'POST', `/api/projects/${projectId}/unarchive`)).status).toBe(200);
  expect(await read()).toEqual(before);
  s.dispose();
});

test('Tasks scopes both sources to the team and lists parked pending standalone questions until answered or cancelled', async () => {
  const s = bootServer();
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
  const start = await req(s.app, 'POST', `/api/teams/${s.team.id}/chief/threads`, {
    content: 'Help choose',
  });
  expect(start.status).toBe(201);
  const { thread } = (await start.json()) as { thread: { id: string } };
  const questions = [{ header: 'Scope', question: 'Which scope?', options: [] }];
  for (const requestId of ['pending', 'answered', 'cancelled']) {
    createOrGetQuestion({ db: s.db }, { threadId: thread.id, requestId, questions, askedFor: [] });
  }
  answerQuestion(
    { db: s.db },
    { threadId: thread.id, requestId: 'answered', answers: [{ header: 'Scope', text: 'small' }] },
  );
  cancelQuestion({ db: s.db }, { threadId: thread.id, requestId: 'cancelled', reason: 'Stopped' });
  const saved = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'pending')).get()!;
  s.db
    .update(chiefMessage)
    .set({
      content: JSON.stringify({ ...JSON.parse(saved.content as string), parkedAt: Date.now() }),
    })
    .where(eq(chiefMessage.id, 'pending'))
    .run();
  const read = async (teamId: string) => {
    const response = await req(s.app, 'GET', `/api/tasks?teamId=${teamId}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as TasksQuery;
    expect(Array.isArray(body.entries)).toBe(true);
    return {
      todos: body.entries.filter((entry) => entry.kind === 'todo'),
      questions: body.entries.filter((entry) => entry.kind === 'question'),
    };
  };
  expect(await read(s.team.id)).toMatchObject({
    todos: [],
    questions: [
      { requestId: 'pending', threadId: thread.id, title: 'Scope', section: 'needs_input' },
    ],
  });
  s.db.insert(team).values({ id: 'other-team', name: 'Other', createdAt: Date.now() }).run();
  s.db.insert(project).values({ id: 'other-project', teamId: 'other-team', name: 'Other' }).run();
  s.db
    .insert(todo)
    .values({
      id: 'other-todo',
      teamId: 'other-team',
      projectId: 'other-project',
      title: 'Other',
      spec: '',
      phase: 'todo',
      phaseAt: Date.now(),
      seqNum: 1,
    })
    .run();
  expect(await read(s.team.id)).toMatchObject({ todos: [] });
  expect((await req(s.app, 'GET', '/api/tasks?teamId=other-team')).status).toBe(404);
  answerQuestion(
    { db: s.db },
    { threadId: thread.id, requestId: 'pending', answers: [{ header: 'Scope', text: 'small' }] },
  );
  expect(await read(s.team.id)).toMatchObject({ questions: [] });
  createOrGetQuestion(
    { db: s.db },
    { threadId: thread.id, requestId: 'archived', questions, askedFor: [] },
  );
  expect(await read(s.team.id)).toMatchObject({ questions: [{ requestId: 'archived' }] });
  s.db
    .update(chiefThread)
    .set({ archivedAt: Date.now() })
    .where(eq(chiefThread.id, thread.id))
    .run();
  expect(await read(s.team.id)).toMatchObject({ questions: [] });
});

test('start: true saves the todo without opening an execution step', async () => {
  const s = bootServer();
  seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
  const projectId = await postProject(s.app);

  const deferredRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: '',
    spec: 'Deferred task',
    start: false,
  });
  expect(deferredRes.status).toBe(201);
  expect(await deferredRes.json()).toMatchObject({ phase: 'todo', section: 'up_next' });

  const startedRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: '',
    spec: 'Immediate task',
    start: true,
  });
  expect(startedRes.status).toBe(201);
  // Under OAR vNext start:true hands the todo to the Coordinator thread, so the
  // todo stays in `todo` phase but appears in the working section.
  expect(await startedRes.json()).toMatchObject({ phase: 'todo', section: 'working' });

  const tasksRes = await req(s.app, 'GET', `/api/tasks?teamId=${s.team.id}&sectioned=1`);
  expect(tasksRes.status).toBe(200);
  const tasksBody = (await tasksRes.json()) as TasksQuery;
  expect(
    tasksBody.entries
      .filter((entry) => entry.kind === 'todo')
      .map((entry) => [entry.spec, entry.section])
      .sort(),
  ).toEqual([
    ['Deferred task', 'up_next'],
    ['Immediate task', 'working'],
  ]);
});

test('listTasks defaults to unsectioned and hides only failed todos superseded by non-closed retries', async () => {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const now = Date.now();
  const rows: Array<{
    id: string;
    phase: Phase;
    archivedAt?: number | null;
    sourceTodo?: string | null;
    supersededBy?: string | null;
  }> = [
    { id: 'abandoned-building', phase: 'building', archivedAt: now },
    { id: 'failed-by-prop', phase: 'failed', supersededBy: 'replacement-1' },
    { id: 'failed-by-open-retry', phase: 'failed' },
    { id: 'open-retry', phase: 'todo', sourceTodo: 'failed-by-open-retry' },
    { id: 'failed-by-closed-retry', phase: 'failed' },
    { id: 'closed-retry', phase: 'closed', sourceTodo: 'failed-by-closed-retry' },
    { id: 'todo-with-superseded-by', phase: 'todo', supersededBy: 'replacement-2' },
  ];
  for (const row of rows) {
    s.db
      .insert(todo)
      .values({
        id: row.id,
        teamId: s.team.id,
        projectId,
        title: row.id,
        spec: '',
        phase: row.phase,
        archivedAt: row.archivedAt ?? null,
        phaseAt: now,
        seqNum: 1,
        sourceTodo: row.sourceTodo ?? null,
        supersededBy: row.supersededBy ?? null,
      })
      .run();
  }

  const defaultResult = listTasks(s.svc, s.team.id);
  const defaultIds = defaultResult.entries
    .filter((entry) => entry.kind === 'todo')
    .map((entry) => entry.id)
    .sort();
  expect(defaultIds).toContain('abandoned-building');
  expect(defaultIds).toContain('failed-by-prop');
  expect(defaultIds).toContain('failed-by-open-retry');

  const sectionedResult = listTasks(s.svc, s.team.id, { sectionedOnly: true, now });
  const sectionedIds = sectionedResult.entries
    .filter((entry) => entry.kind === 'todo')
    .map((entry) => entry.id)
    .sort();
  expect(sectionedIds).toEqual([
    'closed-retry',
    'failed-by-closed-retry',
    'open-retry',
    'todo-with-superseded-by',
  ]);
});

test('listTasks attaches linked todo execution or coordinator execution to standalone questions', async () => {
  const s = bootServer();
  seedRoute(s, 'coordinator', { provider: 'anthropic', modelId: 'claude-sonnet-5-5' });
  const projectId = await postProject(s.app);
  const now = Date.now();
  s.db
    .insert(machine)
    .values({
      id: 'm-mac',
      teamId: s.team.id,
      name: "Ian's Mac mini",
      online: true,
      lastSeenAt: now,
    })
    .run();
  s.db
    .insert(session)
    .values({
      id: 'build-exec-1',
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'm-mac',
      projectId,
      status: 'completed',
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db
    .insert(todo)
    .values({
      id: 'todo-linked-1',
      teamId: s.team.id,
      projectId,
      title: '修复快速滑动任务列表时悬停浮卡残留空壳或重叠的 bug',
      spec: '',
      phase: 'done',
      phaseAt: now - 60_000,
      seqNum: 1,
      latestBuildId: 'build-exec-1',
      routeOverride: {
        model: { provider: 'antigravity', modelId: 'gemini-4-hydrogen', thinkingLevel: null },
        machineId: 'm-mac',
      },
    })
    .run();

  const start = await req(s.app, 'POST', `/api/teams/${s.team.id}/chief/threads`, {
    content: 'Check status',
  });
  expect(start.status).toBe(201);
  const { thread } = (await start.json()) as { thread: { id: string } };

  s.db
    .insert(coordinatorInput)
    .values({
      id: 'wake-step-1',
      threadId: thread.id,
      stepId: 'wake-step-1',
      kind: 'initial',
      ownerMessageIds: [],
      content: '[wake:settle] provenance=watch:todo-linked-1\n任务已结束',
      state: 'consumed',
      entryId: 'entry-1',
      createdAt: now - 30_000,
    })
    .run();

  createOrGetQuestion(
    { db: s.db },
    {
      threadId: thread.id,
      requestId: 'q-wake-linked',
      questions: [
        {
          header: '确认合并',
          question:
            '「修复快速滑动任务列表时悬停浮卡残留空壳或重叠的 bug」已对齐最新主干，接下来怎么处理？',
          options: [],
        },
      ],
      askedFor: ['wake-step-1'],
      projectId,
    },
  );

  createOrGetQuestion(
    { db: s.db },
    {
      threadId: thread.id,
      requestId: 'q-quoted-linked',
      questions: [
        {
          header: '确认合并',
          question:
            '「修复快速滑动任务列表时悬停浮卡残留空壳或重叠的 bug」已更新验收报告，要合并吗？',
          options: [],
        },
      ],
      askedFor: ['owner-msg-1'],
      projectId,
    },
  );

  createOrGetQuestion(
    { db: s.db },
    {
      threadId: thread.id,
      requestId: 'q-coordinator-only',
      questions: [
        {
          header: '确认发布目标',
          question: '要直接推送到生产环境吗？',
          options: [],
        },
      ],
      askedFor: ['owner-msg-2'],
      projectId,
    },
  );

  const result = listTasks(s.svc, s.team.id, { sectionedOnly: true, now });
  const qById = new Map(
    result.entries
      .filter((e): e is Extract<typeof e, { kind: 'question' }> => e.kind === 'question')
      .map((q) => [q.requestId, q]),
  );

  expect(qById.get('q-wake-linked')?.execution).toMatchObject({
    runtime: 'antigravity',
    provider: 'antigravity',
    modelId: 'gemini-4-hydrogen',
    machineId: 'm-mac',
  });
  expect(qById.get('q-quoted-linked')?.execution).toMatchObject({
    runtime: 'antigravity',
    provider: 'antigravity',
    modelId: 'gemini-4-hydrogen',
    machineId: 'm-mac',
  });
  expect(qById.get('q-coordinator-only')?.execution).toMatchObject({
    runtime: 'pi',
    provider: 'anthropic',
    modelId: 'claude-sonnet-5-5',
  });
});
