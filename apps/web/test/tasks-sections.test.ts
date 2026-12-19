import type { PrPanelRow } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { formatRetryWhen } from '../src/board/retry-copy.js';
import {
  ACTIVE_SECTIONS,
  bySection,
  deadEndBlockers,
  needsYouBadge,
  promoteStartingTasks,
  questionRowCopy,
  scopeTasks,
  taskRelationLinks,
  tasksFromQuery,
  type TaskEntry,
  type TaskSection,
  taskRowCopy,
  titlesNeedingProject,
  canArchiveTodo,
  canRetryTodo,
  leftControlOf,
  unfinishableLead,
} from '../src/board/tasks-sections.js';
import { threadCopy } from '../src/board/thread-copy.js';
import type { TodoRecord } from '../src/fixtures/records.js';
import { todo } from './helpers.js';

const entry = (
  seq: number,
  phase: TodoRecord['phase'],
  section: TaskSection,
  extra: Partial<TodoRecord> = {},
): TaskEntry => ({ todo: { ...todo(seq, phase), ...extra }, section });

const pr = (
  over: Omit<Partial<PrPanelRow>, 'checks'> & { checks?: Partial<PrPanelRow['checks']> },
): PrPanelRow => ({
  buildId: 'b1',
  threadId: 't1',
  projectId: null,
  repo: 'xiechimon/cairn',
  number: 3558,
  title: 'PR',
  url: 'https://github.com/xiechimon/cairn/pull/3558',
  state: 'open',
  mergeState: 'clean',
  additions: 1,
  deletions: 1,
  branch: 'b',
  base: 'main',
  head: 'abc',
  checksReadFor: 'abc',
  verdict: null,
  autoFix: true,
  mergeWhenReady: false,
  autoArchive: true,
  dismissed: false,
  blockedSince: null,
  wakeRounds: 0,
  lastReadAt: 0,
  ...over,
  checks: { passed: 41, failed: 0, running: 0, total: 41, failedNames: [], ...over.checks },
});

describe('a quota-held task row names its model beside the reset time', () => {
  test('the row phrase carries the model the task was running on', () => {
    const copy = taskRowCopy(
      entry(9, 'building', 'working', {
        quotaWait: {
          kind: 'quota',
          providerId: 'claude-pro',
          label: 'Claude Pro',
          modelId: 'claude-sonnet-5-5',
          retryAfterMs: 60_000,
          probeAt: Date.now() + 60_000,
        },
      }),
    );
    expect(copy.what.key).toBe('额度用完 · {model} · {time} 恢复');
    expect(copy.what.params?.model).toBe('claude-sonnet-5-5');
  });
});

describe('a task waiting on another task reads as waiting on it, not on a Runner', () => {
  const blocker = entry(1, 'building', 'working', { title: 'Build the forecast API' }).todo;
  const waiting = entry(2, 'queued', 'up_next', { blockedBy: [blocker.id], section: 'up_next' });
  const lookup = (id: string) => (id === blocker.id ? blocker : undefined);

  test('the up-next row names the task it waits for', () => {
    expect(taskRowCopy(waiting, undefined, lookup)).toMatchObject({
      word: '待开始',
      what: { key: '等「{title}」', params: { title: 'Build the forecast API' } },
    });
  });

  test('a blocker the panel does not list is counted, not named', () => {
    expect(taskRowCopy(waiting, undefined, () => undefined).what).toEqual({
      key: '等 {n} 个任务',
      params: { n: 1 },
    });
  });

  test('its status line no longer says it waits for a Runner', () => {
    expect(taskRowCopy(waiting, undefined, lookup).what.key).not.toMatch(/排队/);
    expect(threadCopy(waiting.todo).reason).toBe('等前置任务完成');
  });

  test('a failed or closed blocker names the failure and offers the edges to drop', () => {
    const failed = entry(3, 'failed', 'needs_input', { title: 'Build the forecast API' }).todo;
    const closed = entry(4, 'closed', 'resolved', { title: 'Retire the old job' }).todo;
    const held = entry(5, 'queued', 'up_next', { blockedBy: [failed.id, closed.id] });
    const find = (id: string) => [failed, closed].find((row) => row.id === id);
    expect(taskRowCopy(held, undefined, find).what).toEqual({
      key: '前置任务失败：{title}',
      params: { title: 'Build the forecast API' },
    });
    expect(deadEndBlockers(held.todo, find)).toEqual([failed.id, closed.id]);
  });

  test('a blocker the panel has not loaded is not called a failure', () => {
    const held = entry(6, 'queued', 'up_next', { blockedBy: ['gone'] });
    expect(taskRowCopy(held, undefined, () => undefined).what).toEqual({
      key: '等 {n} 个任务',
      params: { n: 1 },
    });
    expect(deadEndBlockers(held.todo, () => undefined)).toEqual([]);
  });
});

describe('a working row held by a dead-end blocker names the failure', () => {
  test('the working row shows the failed prerequisite instead of a start note', () => {
    const failed = entry(7, 'failed', 'needs_input', { title: 'Build the forecast API' }).todo;
    const held = entry(8, 'queued', 'working', { blockedBy: [failed.id] });
    const find = (id: string) => (id === failed.id ? failed : undefined);
    expect(taskRowCopy(held, undefined, find)).toMatchObject({
      waiting: true,
      running: false,
      what: { key: '前置任务失败：{title}', params: { title: 'Build the forecast API' } },
    });
  });
});

describe('a needs-you row says what is waiting and where to act', () => {
  test('a legacy missing-evidence field never replaces the row copy', () => {
    const legacy = {
      ...todo(1, 'needs_input'),
      phase: 'needs_input' as const,
      missingEvidence: 'Attach live screenshot via attach_file',
    } as TodoRecord;
    const copy = taskRowCopy({ todo: legacy, section: 'needs_input' });
    expect(copy.what.key).not.toBe('还缺：{missing}');
    expect(copy.what.key).toBe(threadCopy(legacy).reason);
  });

  test('legacy confirm phase maps cleanly to question waiting copy without plan approval prompts', () => {
    expect(taskRowCopy(entry(1, 'confirm', 'needs_input'))).toMatchObject({
      word: '待回答',
      what: { key: '在问你一个问题' },
      where: '到任务里回答',
    });
  });

  test('a question from the task points at the task', () => {
    expect(taskRowCopy(entry(1, 'needs_input', 'needs_input')).where).toBe('到任务里回答');
  });

  test('a failed task handed to the owner says it failed and where to handle it', () => {
    expect(taskRowCopy(entry(1, 'failed', 'failed'))).toMatchObject({
      word: '失败',
      what: { key: '运行异常，请查看详情后重试' },
      where: '点击重试',
      waiting: false,
    });
  });

  test('a failed task with failureCode surfaces the specific cause and does not inflate needsYouBadge', () => {
    const queryEntries = [
      {
        kind: 'todo' as const,
        ...todo(1, 'needs_input'),
        createdBy: 'owner' as const,
        ownerId: 'owner-1',
        sourceBuildId: null,
        sourceKind: null,
        sourceRef: null,
        output: 'code' as const,
        owner: null,
        section: 'needs_input' as const,
      },
      {
        kind: 'todo' as const,
        ...todo(2, 'failed'),
        createdBy: 'owner' as const,
        ownerId: 'owner-1',
        sourceBuildId: null,
        sourceKind: null,
        sourceRef: null,
        output: 'code' as const,
        owner: null,
        section: 'failed' as const,
        failureCode: 'auth' as const,
        failureReason: '401: {"type":"authentication_error","message":"Invalid credential"}',
      },
    ];
    const view = tasksFromQuery({ entries: queryEntries });
    expect(needsYouBadge(view.entries, view.questions)).toBe(1);
    const groups = bySection(view.entries);
    expect(groups.failed).toHaveLength(1);
    expect(taskRowCopy(groups.failed[0]!).what).toEqual({
      key: '认证或登录已失效，请检查凭据后重试',
    });
  });

  test('a task whose worker asked a question is one row that points at the question', () => {
    const view = tasksFromQuery({
      entries: [
        {
          kind: 'todo',
          ...todo(1, 'needs_input'),
          createdBy: 'owner',
          ownerId: 'owner-1',
          sourceBuildId: null,
          sourceKind: null,
          sourceRef: null,
          output: 'code' as const,
          owner: 'owner',
          section: 'needs_input',
          question: {
            requestId: 'q-div',
            threadId: 'chief-t1',
            projectId: null,
            text: '除以 0 时怎么处理？',
          },
        },
      ],
    });
    expect(view.questions).toEqual([]);
    expect(needsYouBadge(view.entries, view.questions)).toBe(1);
    const [asking] = view.entries;
    expect(asking?.question).toEqual({
      requestId: 'q-div',
      threadId: 'chief-t1',
      projectId: null,
      text: '除以 0 时怎么处理？',
    });
    expect(taskRowCopy(asking!)).toMatchObject({ word: '待回答', where: '在对话里回答' });
  });

  test('a failed task never shows the raw provider error, even when nothing classified it', () => {
    const raw = '401: {"type":"authentication_error","message":"Invalid credential"}';
    expect(taskRowCopy(entry(1, 'failed', 'failed', { failureReason: raw })).what).toEqual({
      key: '运行异常，请查看详情后重试',
    });
    expect(
      taskRowCopy(entry(1, 'failed', 'failed', { failureReason: raw, failureCode: 'auth' })).what,
    ).toEqual({ key: '认证或登录已失效，请检查凭据后重试' });
  });

  test('superseded failed attempts are hidden once a newer retry run exists', () => {
    const view = tasksFromQuery({
      entries: [
        {
          kind: 'todo',
          ...todo(1, 'failed'),
          createdBy: 'owner',
          ownerId: 'owner-1',
          sourceBuildId: null,
          sourceKind: null,
          sourceRef: null,
          output: 'code' as const,
          owner: null,
          id: 'todo-old-fail',
          section: 'failed',
        },
        {
          kind: 'todo',
          ...todo(2, 'building'),
          createdBy: 'owner',
          ownerId: 'owner-1',
          sourceBuildId: null,
          sourceKind: null,
          sourceRef: null,
          output: 'code' as const,
          owner: null,
          id: 'todo-new-retry',
          sourceTodo: 'todo-old-fail',
          section: 'working',
        },
      ],
    });
    expect(view.entries.map((e) => e.todo.id)).toEqual(['todo-new-retry']);
  });

  test('a failed task with a missing setup command names the missing command in plain words', () => {
    expect(
      taskRowCopy(entry(1, 'failed', 'needs_input', { missingCommand: 'pnpm' })),
    ).toMatchObject({
      word: '待处理',
      what: { key: '缺少命令 {command}', params: { command: 'pnpm' } },
      where: '到任务里处理',
      waiting: true,
    });
    expect(
      taskRowCopy(entry(1, 'failed', 'working', { missingCommand: 'pnpm' })).what,
    ).toEqual({ key: '缺少命令 {command}', params: { command: 'pnpm' } });
  });

  test('a blocked task handed to the owner says it is blocked', () => {
    expect(
      taskRowCopy(entry(1, 'building', 'needs_input', { blockedBy: ['todo-blocker'] })),
    ).toMatchObject({
      word: '待处理',
      what: { key: '已阻塞，等待你处理' },
      where: '到任务里处理',
    });
  });

  test('a standalone Coordinator question points at the question card', () => {
    expect(questionRowCopy()).toMatchObject({ waiting: true, where: '在对话里回答' });
  });

  test('no waiting row asks the user to decide whether to merge', () => {
    const copies = [
      taskRowCopy(entry(1, 'done', 'resolved')),
      taskRowCopy(entry(2, 'confirm', 'needs_input')),
      taskRowCopy(entry(3, 'needs_input', 'needs_input')),
    ];
    for (const copy of copies) {
      expect(copy.what.key).not.toContain('合并');
      expect(copy.where ?? '').not.toContain('合并');
    }
  });
});

describe('rows that do not wait on the owner', () => {
  test('working rows have no action and carry the running dot only while a run is active', () => {
    expect(taskRowCopy(entry(1, 'building', 'working'))).toMatchObject({
      waiting: false,
      running: true,
      where: null,
      what: { key: '正在动手' },
    });
    expect(taskRowCopy(entry(2, 'queued', 'working')).running).toBe(false);
  });

  test('a task the Coordinator owns says the Coordinator is on it', () => {
    const copy = taskRowCopy(entry(1, 'failed', 'working', { owner: 'coordinator' }));
    expect(copy.what.key).toBe('Coordinator 在跟进');
    expect(copy.waiting).toBe(false);
  });

  test('a failed task nobody owns yet waits for its automatic retry with time and count', () => {
    const now = 1_700_000_000_000;
    const retryAt = now + 2 * 60_000;
    const scheduled = taskRowCopy(
      entry(1, 'failed', 'working', {
        retry: {
          state: 'scheduled',
          failureClass: 'transient',
          reasonCode: 'server_error',
          attempt: 2,
          nextRetryAt: retryAt,
        },
      }),
    );
    expect(scheduled.what).toEqual({
      key: '自动重试中 · 第 {attempt} 次 · 下次 {time}',
      params: { time: formatRetryWhen(retryAt), attempt: 2 },
    });
    expect(scheduled.where).toBeNull();

    const parked = taskRowCopy(
      entry(2, 'failed', 'working', {
        owner: 'coordinator',
        retry: {
          state: 'parked',
          failureClass: 'permanent',
          reasonCode: 'setup_hook',
          attemptsMade: 0,
          detail: null,
        },
      }),
    );
    expect(parked.what).toEqual({ key: '环境初始化失败，已停止自动重试' });

    const fallback = taskRowCopy(entry(3, 'failed', 'working'));
    expect(fallback.what).toEqual({
      key: '即将自动重试（第 {attempt} 次）',
      params: { attempt: 1 },
    });
  });

  test('resolved rows name the phase and a merged PR', () => {
    expect(taskRowCopy(entry(1, 'done', 'resolved'), pr({ state: 'merged' }))).toMatchObject({
      word: '已完成',
      what: { key: 'PR #{n} 已合并', params: { n: 3558 } },
    });
    expect(taskRowCopy(entry(2, 'closed', 'resolved')).word).toBe('已归档');
  });
});

describe('sections and the badge come from the server section, not the phase', () => {
  test('the active tab lists input, failed, and working; resolved and up next have their own tabs', () => {
    expect(ACTIVE_SECTIONS).toEqual(['needs_input', 'failed', 'working']);
  });

  test('rows group by their section, newest first, whatever their phase says', () => {
    const groups = bySection([
      { ...entry(1, 'done', 'working'), todo: { ...todo(1, 'done'), phaseAt: 1 } },
      { ...entry(2, 'building', 'working'), todo: { ...todo(2, 'building'), phaseAt: 2 } },
      entry(3, 'confirm', 'needs_input'),
      entry(4, 'todo', 'up_next'),
    ]);
    expect(groups.working.map((row) => row.todo.seqNum)).toEqual([2, 1]);
    expect(groups.needs_input).toHaveLength(1);
    expect(groups.up_next).toHaveLength(1);
  });

  test('the badge counts needs-input rows plus standalone questions', () => {
    const entries = [
      entry(1, 'done', 'resolved'),
      entry(2, 'confirm', 'needs_input'),
      entry(3, 'done', 'working'),
      entry(4, 'done', 'resolved'),
    ];
    expect(needsYouBadge(entries, [{ requestId: 'q', threadId: null, header: 'h', text: '', createdAt: 0, projectId: null }])).toBe(2);
  });
});

describe('the panel reads the one Tasks query as the server sent it', () => {
  test('rows with a null section are dropped and questions keep their own list', () => {
    const wire = (seq: number, section: TaskSection | null) => ({
      ...todo(seq, 'done'),
      ownerId: null,
      createdBy: null,
      sourceBuildId: null,
      sourceKind: null,
      sourceRef: null,
      output: 'code' as const,
      owner: 'owner' as const,
      kind: 'todo' as const,
      section,
    });
    const view = tasksFromQuery({
      entries: [
        wire(1, 'resolved'),
        wire(2, null),
        {
          kind: 'question',
          requestId: 'r1',
          threadId: 'th',
          projectId: 'p1',
          title: 'Remove Feishu entirely?',
          section: 'needs_input',
          createdAt: 5,
          content: {
            kind: 'ask_user_question',
            requestId: 'r1',
            status: 'pending',
            questions: [{ header: 'Remove Feishu entirely?', question: '飞书订阅要先删掉吗？', options: [] }],
          },
        },
      ],
    } as unknown as Parameters<typeof tasksFromQuery>[0]);
    expect(view.entries.map((row) => [row.todo.seqNum, row.section])).toEqual([[1, 'resolved']]);
    expect(view.questions).toEqual([
      {
        requestId: 'r1',
        threadId: 'th',
        header: 'Remove Feishu entirely?',
        text: '飞书订阅要先删掉吗？',
        createdAt: 5,
        projectId: 'p1',
      },
    ]);
  });

  test('a project lens keeps only that project, questions included', () => {
    const view = scopeTasks(
      {
        entries: [
          { ...entry(1, 'done', 'resolved'), todo: { ...todo(1, 'done'), projectId: 'a' } },
          { ...entry(2, 'done', 'resolved'), todo: { ...todo(2, 'done'), projectId: 'b' } },
        ],
        questions: [
          { requestId: 'x', threadId: null, header: 'h', text: '', createdAt: 0, projectId: 'a' },
          { requestId: 'y', threadId: null, header: 'h', text: '', createdAt: 0, projectId: null },
        ],
      },
      'a',
    );
    expect(view.entries.map((row) => row.todo.seqNum)).toEqual([1]);
    expect(view.questions.map((q) => q.requestId)).toEqual(['x']);
  });
});

describe('C10 the all-projects view names a project only where it tells two tasks apart', () => {
  test('a title one project owns needs no project; a title two projects share does', () => {
    const rows = [
      entry(1, 'queued', 'working', { title: 'Fix the login loop', projectId: 'pay' }),
      entry(2, 'queued', 'working', { title: 'Update the README', projectId: 'web' }),
      entry(3, 'todo', 'up_next', { title: 'Update the README', projectId: 'docs' }),
      entry(4, 'todo', 'up_next', { title: 'Fix the login loop', projectId: 'pay' }),
    ];
    expect([...titlesNeedingProject(rows)]).toEqual(['Update the README']);
  });
});

describe('unfinishableLead and phase contract helpers (s230)', () => {
  test('failed and stopped rows use a non-checkbox status icon without refusal tooltip copy', () => {
    expect(unfinishableLead(todo(1, 'failed'))).toEqual({ glyph: 'failed', why: null });
    expect(unfinishableLead(todo(1, 'stopped'))).toEqual({ glyph: 'closed', why: null });
    expect(leftControlOf(todo(1, 'failed'))).toBe('status-icon');
    expect(leftControlOf(todo(1, 'stopped'))).toBe('status-icon');
    expect(canRetryTodo(todo(1, 'failed'))).toBe(true);
    expect(canRetryTodo(todo(1, 'stopped'))).toBe(true);
    expect(canArchiveTodo(todo(1, 'failed'))).toBe(true);
    expect(canArchiveTodo(todo(1, 'stopped'))).toBe(true);
  });

  test('keeps archived copy for non-closed archived todos and disables archive when already archived', () => {
    const archived = { ...todo(1, 'todo'), archivedAt: 123 };
    expect(unfinishableLead(archived)).toEqual({
      glyph: 'todo',
      why: '已归档',
    });
    expect(leftControlOf(archived)).toBe('status-icon');
    expect(canArchiveTodo(archived)).toBe(false);
  });
});

describe('starting tasks with active orchestration promote from up_next to working', () => {
  const thread = (todoId: string, state: 'queued' | 'running' | 'failed') => ({
    id: 'chief-1',
    chiefId: 'c1',
    userId: 'u1',
    teamId: 't1',
    projectId: null,
    title: 'Coordinator',
    createdAt: 1,
    updatedAt: 1,
    lastTurnAt: null,
    session: { runtime: 'pi' as const, id: 's1', openedAt: 1 },
    pendingSessionResumeAt: null,
    toolDefHashes: {},
    toolResultHashes: {},
    activeRun: state === 'failed' ? null : { phase: 'chief' },
    orchestration: { todoId, state, error: state === 'failed' ? 'boom' : null },
  });

  test('promotes phase=todo with queued or running orchestration into working and copies as 正在启动', () => {
    const view = promoteStartingTasks(
      {
        entries: [
          entry(1, 'todo', 'up_next', { id: 'todo-starting' }),
          entry(2, 'todo', 'up_next', { id: 'todo-deferred' }),
        ],
        questions: [],
      },
      [thread('todo-starting', 'queued')],
    );
    expect(view.entries.map((item) => [item.todo.id, item.section])).toEqual([
      ['todo-starting', 'working'],
      ['todo-deferred', 'up_next'],
    ]);
    expect(taskRowCopy(view.entries[0]!)).toMatchObject({
      word: '运行中',
      what: { key: '正在启动' },
      waiting: false,
      running: false,
    });
  });

  test('leaves failed orchestration and blocker-held todos in up_next', () => {
    const view = promoteStartingTasks(
      {
        entries: [
          entry(1, 'todo', 'up_next', { id: 'todo-failed-orch' }),
          entry(2, 'todo', 'up_next', { id: 'todo-blocked', blockedBy: ['todo-blocker'] }),
          entry(3, 'building', 'working', { id: 'todo-blocker' }),
        ],
        questions: [],
      },
      [thread('todo-failed-orch', 'failed'), thread('todo-blocked', 'running')],
    );
    expect(view.entries.map((item) => [item.todo.id, item.section])).toEqual([
      ['todo-failed-orch', 'up_next'],
      ['todo-blocked', 'up_next'],
      ['todo-blocker', 'working'],
    ]);
  });

  test('demotes a phase=todo working row back to up_next when its orchestration fails or stops', () => {
    const view = promoteStartingTasks(
      {
        entries: [entry(1, 'todo', 'working', { id: 'todo-stopped-orch' })],
        questions: [],
      },
      [thread('todo-stopped-orch', 'failed')],
    );
    expect(view.entries[0]?.section).toBe('up_next');
    expect(view.entries[0]?.todo.section).toBe('up_next');
  });
});

describe('read-only DAG clustering and relation links', () => {
  test('clusters blockedBy and sourceTodo children directly below their same-section parent', () => {
    const parent = entry(1, 'todo', 'up_next', {
      id: 'todo-schema',
      title: 'Migrate auth schema',
      phaseAt: 100,
    });
    const middleUnrelated = entry(2, 'todo', 'up_next', {
      id: 'todo-docs',
      title: 'Update API docs',
      phaseAt: 200,
    });
    const dependentChild = entry(3, 'todo', 'up_next', {
      id: 'todo-middleware',
      title: 'Wire login middleware',
      blockedBy: ['todo-schema'],
      phaseAt: 300,
    });
    const splitChild = entry(4, 'todo', 'up_next', {
      id: 'todo-tests',
      title: 'Add auth integration tests',
      sourceTodo: 'todo-schema',
      phaseAt: 250,
    });
    const groups = bySection([parent, middleUnrelated, dependentChild, splitChild]);
    expect(groups.up_next.map((item) => item.todo.id)).toEqual([
      'todo-docs',
      'todo-schema',
      'todo-middleware',
      'todo-tests',
    ]);
  });

  test('terminates safely on cyclic dependencies without dropping any entry', () => {
    const first = entry(1, 'todo', 'up_next', {
      id: 'todo-a',
      title: 'First cycle step',
      blockedBy: ['todo-b'],
      phaseAt: 200,
    });
    const second = entry(2, 'todo', 'up_next', {
      id: 'todo-b',
      title: 'Second cycle step',
      blockedBy: ['todo-a'],
      phaseAt: 100,
    });
    const groups = bySection([first, second]);
    expect(groups.up_next.map((item) => item.todo.id)).toEqual(['todo-a', 'todo-b']);
  });

  test('derives deduplicated title-only relation links and counts multiple blocked dependents', () => {
    const root = entry(1, 'building', 'working', {
      id: 'todo-root',
      title: 'Refactor webhook signer',
    });
    const blockedAndSameSource = entry(2, 'queued', 'up_next', {
      id: 'todo-child-one',
      title: 'Update Stripe webhook verify',
      blockedBy: ['todo-root'],
      sourceTodo: 'todo-root',
    });
    const secondBlocked = entry(3, 'todo', 'up_next', {
      id: 'todo-child-two',
      title: 'Update GitHub webhook verify',
      blockedBy: ['todo-root'],
    });
    const all = [root, blockedAndSameSource, secondBlocked];

    expect(taskRelationLinks(blockedAndSameSource.todo, all)).toEqual([
      {
        kind: 'blocked_by',
        todoId: 'todo-root',
        label: { key: '等「{title}」', params: { title: 'Refactor webhook signer' } },
      },
    ]);
    expect(taskRelationLinks(root.todo, all)).toEqual([
      {
        kind: 'blocks',
        todoId: null,
        label: { key: '阻塞 {n} 个后续任务', params: { n: 2 } },
      },
    ]);
    expect(taskRelationLinks(secondBlocked.todo, [root, secondBlocked])).toEqual([
      {
        kind: 'blocked_by',
        todoId: 'todo-root',
        label: { key: '等「{title}」', params: { title: 'Refactor webhook signer' } },
      },
    ]);
    expect(taskRelationLinks(root.todo, [root, secondBlocked])).toEqual([
      {
        kind: 'blocks',
        todoId: 'todo-child-two',
        label: { key: '阻塞「{title}」', params: { title: 'Update GitHub webhook verify' } },
      },
    ]);
  });
});

describe('a task the owner stopped sits in the resolved group without claiming completion', () => {
  test('stopped row says 已停止 and done row says 已完成', () => {
    expect(taskRowCopy(entry(1, 'stopped', 'resolved')).word).toBe('已停止');
    expect(taskRowCopy(entry(2, 'done', 'resolved')).word).toBe('已完成');
  });
});
