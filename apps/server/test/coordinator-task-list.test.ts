import { describe, expect, onTestFinished, test } from 'vitest';
import { build, project, session, todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  linkedTaskRefForSession,
  listCoordinatorTasks,
  taskMatchesQuery,
} from '../src/runtime/coordinator/coordinator-task-list.js';
import {
  handleInspectTask,
  handleListTasks,
} from '../src/runtime/coordinator/oar-coordinator-mcp-query.js';
import { oarStreamPath } from '../src/runtime/oar/oar-stream-store.js';
import { bootServer, seedResearchProject } from './helpers.js';

describe('taskMatchesQuery', () => {
  test('matches a plain substring, case-insensitively, and needs every word', () => {
    expect(taskMatchesQuery('Fix the Login 500', 'login')).toBe(true);
    expect(taskMatchesQuery('Fix the Login 500', 'login 500')).toBe(true);
    expect(taskMatchesQuery('Fix the Login 500', 'login 404')).toBe(false);
  });

  test('does not fuzzy-match Latin words by their letter pairs', () => {
    expect(taskMatchesQuery('ab-cd', 'abcd')).toBe(false);
  });

  test('fuzzy-matches a Chinese phrase of three or more characters by half its character pairs', () => {
    expect(taskMatchesQuery('修复登录页面报错', '登录页报错')).toBe(true);
    expect(taskMatchesQuery('修复登录页面报错', '支付失败了')).toBe(false);
  });

  test('a two-character Chinese word must appear as is', () => {
    expect(taskMatchesQuery('修复登录', '登录')).toBe(true);
    expect(taskMatchesQuery('修复登 录', '登录')).toBe(false);
  });
});

describe('linkedTaskRefForSession', () => {
  test('resolves by explicit todoId first, falls back to sessionId, uses safeTaskLink, and returns null when missing', () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const proj = seedResearchProject(s.db, s.team.id);
    const now = Date.now();

    s.db
      .insert(todo)
      .values([
        {
          id: 'todo-by-session',
          teamId: s.team.id,
          projectId: proj.id,
          seqNum: 1,
          title: '修复列表分页',
          spec: 'fix pagination',
          phase: 'building',
          phaseAt: now,
          latestBuildId: 'sess-1',
          v: 1,
        },
        {
          id: 'todo-explicit-gh',
          teamId: s.team.id,
          projectId: proj.id,
          seqNum: 42,
          title: 'Untrusted](todo:bad)',
          spec: 'issue body',
          sourceKind: 'github-issue',
          sourceRef: 'github:octo/web#42',
          phase: 'building',
          phaseAt: now,
          latestBuildId: 'sess-2',
          v: 1,
        },
      ])
      .run();

    expect(linkedTaskRefForSession(s.db, s.team.id, 'sess-missing')).toBeNull();
    expect(linkedTaskRefForSession(s.db, s.team.id, 'sess-missing', 'todo-missing')).toBeNull();

    expect(linkedTaskRefForSession(s.db, s.team.id, 'sess-1')).toEqual({
      taskId: 'todo-by-session',
      todoId: 'todo-by-session',
      title: '修复列表分页',
      link: '[修复列表分页](todo:todo-by-session)',
    });

    expect(linkedTaskRefForSession(s.db, s.team.id, 'sess-1', 'todo-explicit-gh')).toEqual({
      taskId: 'todo-explicit-gh',
      todoId: 'todo-explicit-gh',
      title: 'Untrusted](todo:bad)',
      link: '[#42](todo:todo-explicit-gh)',
    });

    expect(linkedTaskRefForSession(s.db, s.team.id, 'sess-1', 'todo-missing')).toEqual({
      taskId: 'todo-by-session',
      todoId: 'todo-by-session',
      title: '修复列表分页',
      link: '[修复列表分页](todo:todo-by-session)',
    });
  });
});

describe('listCoordinatorTasks attention ordering and error fallback', () => {
  test('surfaces older failed and needs_input tasks ahead of 12 newer healthy tasks with error fallback', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const proj = seedResearchProject(s.db, s.team.id);
    const store = oarStreamStoreOf(s.ctx);
    const now = Date.now();

    s.db
      .insert(session)
      .values([
        {
          id: 'sess-failed-db',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          status: 'failed',
          runEpoch: 1,
          epochCursors: {},
          createdAt: now - 60_000,
          updatedAt: now - 60_000,
        },
        {
          id: 'sess-needs-input',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          status: 'waiting_question',
          runEpoch: 1,
          epochCursors: {},
          createdAt: now - 55_000,
          updatedAt: now - 55_000,
        },
      ])
      .run();

    s.db
      .insert(todo)
      .values([
        {
          id: 'todo-failed-old',
          teamId: s.team.id,
          projectId: proj.id,
          seqNum: 100,
          title: '生产迁移失败任务',
          spec: 'migrate db',
          phase: 'failed',
          phaseAt: now - 60_000,
          latestBuildId: 'sess-failed-db',
          v: 1,
        },
        {
          id: 'todo-needs-input-old',
          teamId: s.team.id,
          projectId: proj.id,
          seqNum: 101,
          title: '等待用户确认配色任务',
          spec: 'theme palette',
          phase: 'needs_input',
          phaseAt: now - 55_000,
          latestBuildId: 'sess-needs-input',
          v: 1,
        },
        ...Array.from({ length: 12 }, (_, idx) => ({
          id: `todo-healthy-${idx}`,
          teamId: s.team.id,
          projectId: proj.id,
          seqNum: 200 + idx,
          title: `正常任务 ${idx}`,
          spec: 'routine work',
          phase: 'building' as const,
          phaseAt: now - idx * 100,
          latestBuildId: null,
          v: 1,
        })),
      ])
      .run();

    s.db
      .insert(build)
      .values({
        id: 'sess-failed-db',
        todoId: 'todo-failed-old',
        withPlan: false,
        triggerSource: 'user',
        errorMessage: 'DATABASE_URL missing in production env',
        createdAt: now - 60_000,
      })
      .run();

    await store.append({
      sessionId: 'sess-needs-input',
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now - 54_000,
          kind: 'assistant',
          payload: { text: '需要确认暗色配色还是亮色配色，以及队列并发上限？' },
        },
      ],
    });

    const result = await listCoordinatorTasks(
      { db: s.db, store },
      { teamId: s.team.id, limit: 10, now },
    );
    const ids = result.tasks.map((task) => task.todoId);
    expect(ids.slice(0, 2)).toEqual(['todo-needs-input-old', 'todo-failed-old']);
    const failedItem = result.tasks.find((task) => task.todoId === 'todo-failed-old');
    expect(failedItem?.error).toContain('DATABASE_URL missing');
    const needsInputItem = result.tasks.find((task) => task.todoId === 'todo-needs-input-old');
    expect(needsInputItem?.note).toContain('配色');
    expect(result.summary).toContain('DATABASE_URL missing');
    expect(result.summary).toContain('inspect_task');
  });
});

describe('listCoordinatorTasks and handleListTasks visibility scope', () => {
  function seedVisibilityRows(s: ReturnType<typeof bootServer>) {
    const proj = seedResearchProject(s.db, s.team.id);
    const now = Date.now();
    s.db
      .insert(todo)
      .values([
        {
          id: 'vis-open',
          teamId: s.team.id,
          projectId: proj.id,
          seqNum: 201,
          title: '登录限流改造',
          spec: 'rate limit login',
          phase: 'building',
          phaseAt: now - 30_000,
          v: 1,
        },
        {
          id: 'vis-arch',
          teamId: s.team.id,
          projectId: proj.id,
          seqNum: 202,
          title: '订单导出 CSV 格式兼容',
          spec: 'legacy csv encoding',
          phase: 'done',
          phaseAt: now - 60 * 60_000,
          archivedAt: now - 30_000,
          v: 1,
        },
        {
          id: 'vis-old-done',
          teamId: s.team.id,
          projectId: proj.id,
          seqNum: 203,
          title: 'Stripe webhook 密钥轮换',
          spec: 'rotate stripe signing secret',
          phase: 'done',
          phaseAt: now - 30 * 60 * 60_000,
          lastRunAt: now - 30 * 60 * 60_000,
          v: 1,
        },
      ])
      .run();
    return now;
  }

  test('default list hides archived and >24h resolved items and marks archived=false', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const store = oarStreamStoreOf(s.ctx);
    seedVisibilityRows(s);

    const res = await listCoordinatorTasks({ db: s.db, store }, { teamId: s.team.id, limit: 30 });
    const byId = new Map(res.tasks.map((t) => [t.todoId, t]));
    expect(byId.has('vis-open')).toBe(true);
    expect(byId.get('vis-open')?.archived).toBe(false);
    expect(byId.has('vis-arch')).toBe(false);
    expect(byId.has('vis-old-done')).toBe(false);
  });

  test('includeArchived: true returns archived=true items and lifts the 24h resolved cutoff', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const store = oarStreamStoreOf(s.ctx);
    seedVisibilityRows(s);

    const res = await listCoordinatorTasks(
      { db: s.db, store },
      { teamId: s.team.id, includeArchived: true, limit: 30 },
    );
    const byId = new Map(res.tasks.map((t) => [t.todoId, t]));
    expect(byId.get('vis-arch')?.archived).toBe(true);
    expect(byId.get('vis-old-done')?.archived).toBe(false);
    expect(byId.get('vis-open')?.archived).toBe(false);
  });

  test('explicit non-empty query finds >24h resolved non-archived items while still excluding archived ones', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    seedVisibilityRows(s);

    const viaHandler = await handleListTasks(
      { db: s.db, store: oarStreamStoreOf(s.ctx), teamId: s.team.id } as never,
      { query: 'Stripe' },
    );
    const qIds = viaHandler.tasks.map((t) => t.todoId);
    expect(qIds).toContain('vis-old-done');
    expect(qIds).not.toContain('vis-arch');

    const archViaHandler = await handleListTasks(
      { db: s.db, store: oarStreamStoreOf(s.ctx), teamId: s.team.id } as never,
      { includeArchived: true },
    );
    expect(archViaHandler.tasks.map((t) => t.todoId)).toContain('vis-arch');
  });

  test('handleListTasks resolves projectId passed as project name', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const now = Date.now();
    s.db.insert(project).values({ id: 'proj-web', teamId: s.team.id, name: 'web-app' }).run();
    s.db
      .insert(todo)
      .values({
        id: 'todo-web-1',
        teamId: s.team.id,
        projectId: 'proj-web',
        title: 'Add dark mode toggle',
        phase: 'building',
        phaseAt: now,
        seqNum: 99,
        ownerId: s.user.id,
      })
      .run();

    const res = await handleListTasks(
      { db: s.db, store: oarStreamStoreOf(s.ctx), teamId: s.team.id } as never,
      { projectId: 'web-app', limit: 15 },
    );
    expect(res.tasks.map((t) => t.todoId)).toContain('todo-web-1');
    expect(res.tasks[0]?.status).toBe('running');
    expect(JSON.stringify(res)).not.toMatch(/\bbuilding\b/);
  });

  test('exposes runtimeSessionId, streamPath, workspacePath, and branch on dispatched tasks and null on undispatched tasks', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const store = oarStreamStoreOf(s.ctx);
    const now = Date.now();
    s.db.insert(project).values({ id: 'proj-loc', teamId: s.team.id, name: 'loc-app' }).run();
    s.db
      .insert(session)
      .values({
        id: 'sess-loc-1',
        teamId: s.team.id,
        projectId: 'proj-loc',
        kind: 'worker',
        runtime: 'codebuddy',
        runtimeSessionId: 'cb-rt-999',
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    store.writeSessionMetadata('sess-loc-1', {
      projectId: 'proj-loc',
      model: 'hy4.1-flash',
      workspace: {
        repoKind: 'local',
        projectId: 'proj-loc',
        localPath: '/tmp/worktrees/loc-1',
        branch: 'cairn/task-loc-1',
        baseBranch: 'main',
      },
    });
    s.db
      .insert(todo)
      .values([
        {
          id: 'todo-loc-dispatched',
          teamId: s.team.id,
          projectId: 'proj-loc',
          title: 'Dispatched with location',
          phase: 'building',
          phaseAt: now,
          latestBuildId: 'sess-loc-1',
          seqNum: 101,
          ownerId: s.user.id,
        },
        {
          id: 'todo-loc-unstarted',
          teamId: s.team.id,
          projectId: 'proj-loc',
          title: 'Unstarted without session',
          phase: 'todo',
          phaseAt: now,
          latestBuildId: null,
          seqNum: 102,
          ownerId: s.user.id,
        },
      ])
      .run();

    const listRes = await listCoordinatorTasks(
      { db: s.db, store },
      { teamId: s.team.id, projectId: 'proj-loc', limit: 15 },
    );
    const byId = new Map(listRes.tasks.map((t) => [t.todoId, t]));
    expect(byId.get('todo-loc-dispatched')).toMatchObject({
      sessionId: 'sess-loc-1',
      runtimeSessionId: 'cb-rt-999',
      streamPath: oarStreamPath(store.streamsDir(), 'sess-loc-1'),
      workspacePath: '/tmp/worktrees/loc-1',
      branch: 'cairn/task-loc-1',
    });
    expect(byId.get('todo-loc-unstarted')).toMatchObject({
      sessionId: null,
      runtimeSessionId: null,
      streamPath: null,
      workspacePath: null,
      branch: null,
    });

    const inspectRes = await handleInspectTask(
      { db: s.db, store, teamId: s.team.id } as never,
      { machineNameOf: () => null } as never,
      { sessionId: 'sess-loc-1' },
    );
    expect('session' in inspectRes && inspectRes.session).toMatchObject({
      id: 'sess-loc-1',
      runtimeSessionId: 'cb-rt-999',
      streamPath: oarStreamPath(store.streamsDir(), 'sess-loc-1'),
    });
  });
});
