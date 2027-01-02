import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { session, todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
} from '../src/runtime/coordinator/oar-coordinator-mcp-dispatch.js';
import { supersedePriorFailedTodos } from '../src/runtime/coordinator/oar-coordinator-mcp-todo-link.js';
import { createTodo } from '../src/runtime/tasks/todos.js';
import { bootServer, insertMachine, postProject } from './helpers.js';

function seedWorkerSession(
  srv: Awaited<ReturnType<typeof bootServer>>,
  args: { id: string; status: 'rate_limited' | 'stopping' | 'active'; machineId?: string | null },
) {
  const now = Date.now();
  srv.db
    .insert(session)
    .values({
      id: args.id,
      teamId: srv.team.id,
      kind: 'worker',
      runtime: 'acp',
      machineId: args.machineId ?? null,
      status: args.status,
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
}
describe('oar-coordinator-mcp-dispatch', () => {
  test('supersedes matching failed todos by title without self-superseding or touching unrelated todos', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const failedMatch = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Retry worker build',
        spec: 'first attempt',
        createdBy: null,
        ownerId: null,
      });
      srv.db.update(todo).set({ phase: 'failed' }).where(eq(todo.id, failedMatch.id)).run();

      const failedOther = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Unrelated task',
        spec: 'other',
        createdBy: null,
        ownerId: null,
      });
      srv.db.update(todo).set({ phase: 'failed' }).where(eq(todo.id, failedOther.id)).run();

      const retryTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: '  retry   worker build ',
        spec: 'second attempt',
        createdBy: null,
        ownerId: null,
      });
      srv.db.update(todo).set({ phase: 'failed' }).where(eq(todo.id, retryTodo.id)).run();

      const superseded = supersedePriorFailedTodos(
        { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
        { newTodoId: retryTodo.id, projectId, title: retryTodo.title },
      );

      expect(superseded).toEqual([failedMatch.id]);
      const selfRow = srv.db.select().from(todo).where(eq(todo.id, retryTodo.id)).get();
      expect(selfRow?.supersededBy).toBeNull();
      const otherRow = srv.db.select().from(todo).where(eq(todo.id, failedOther.id)).get();
      expect(otherRow?.supersededBy).toBeNull();
    } finally {
      srv.dispose();
    }
  });

  test('supersedes explicitSourceTodoId for failed or stopped todos and skips done, missing, or self refs', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const failedExplicit = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Original failed title',
        spec: 'failed',
        createdBy: null,
        ownerId: null,
      });
      srv.db.update(todo).set({ phase: 'failed' }).where(eq(todo.id, failedExplicit.id)).run();

      const stoppedExplicit = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Original stopped title',
        spec: 'stopped',
        createdBy: null,
        ownerId: null,
      });
      srv.db.update(todo).set({ phase: 'stopped' }).where(eq(todo.id, stoppedExplicit.id)).run();

      const doneTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Completed title',
        spec: 'done',
        createdBy: null,
        ownerId: null,
      });
      srv.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, doneTodo.id)).run();

      const replacement = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Fresh replacement title',
        spec: 'replacement',
        createdBy: null,
        ownerId: null,
      });

      expect(
        supersedePriorFailedTodos(
          { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
          {
            newTodoId: replacement.id,
            projectId,
            title: replacement.title,
            explicitSourceTodoId: failedExplicit.id,
          },
        ),
      ).toEqual([failedExplicit.id]);

      expect(
        supersedePriorFailedTodos(
          { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
          {
            newTodoId: replacement.id,
            projectId,
            title: replacement.title,
            explicitSourceTodoId: stoppedExplicit.id,
          },
        ),
      ).toEqual([stoppedExplicit.id]);

      expect(
        supersedePriorFailedTodos(
          { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
          {
            newTodoId: replacement.id,
            projectId,
            title: replacement.title,
            explicitSourceTodoId: doneTodo.id,
          },
        ),
      ).toEqual([]);

      expect(
        supersedePriorFailedTodos(
          { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
          {
            newTodoId: replacement.id,
            projectId,
            title: replacement.title,
            explicitSourceTodoId: replacement.id,
          },
        ),
      ).toEqual([]);

      expect(
        supersedePriorFailedTodos(
          { db: srv.db, teamId: srv.team.id, hub: srv.hub, user: srv.user },
          {
            newTodoId: replacement.id,
            projectId,
            title: replacement.title,
            explicitSourceTodoId: 'todo-nonexistent',
          },
        ),
      ).toEqual([]);
    } finally {
      srv.dispose();
    }
  });

  test('handleDispatchTask derives placeholder title for new tasks and links existing targetTodoId', async () => {
    const srv = bootServer();
    try {
      const projectId = await postProject(srv.app);
      const machineId = insertMachine(srv, { name: 'dispatch-unit-runner' });
      const releaseMachine = srv.machineHub.subscribeMachine(srv.team.id, machineId, () => {});
      const deps = {
        db: srv.db,
        store: oarStreamStoreOf(srv.ctx),
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        hub: srv.hub,
        user: srv.user,
        teamId: srv.team.id,
        sessionId: 'coord-session-dispatch-unit',
        attachmentsDir: srv.attachmentsDir,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);

      const createdRes = (await handleDispatchTask(deps, runtime, {
        prompt: 'Inspect disk usage and report summary',
        projectId,
        machineId,
      })) as Record<string, unknown>;
      expect(createdRes.todoId).toEqual(expect.any(String));
      expect(createdRes.workerSessionId).toEqual(expect.any(String));
      const createdRow = srv.db
        .select()
        .from(todo)
        .where(eq(todo.id, String(createdRes.todoId)))
        .get();
      expect(createdRow?.title).toContain('Inspect disk usage');
      expect(createdRow?.phase).toBe('building');
      expect(createdRow?.latestBuildId).toBe(createdRes.workerSessionId);

      const existing = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Pre-existing queued todo',
        spec: 'Run existing spec',
        createdBy: null,
        ownerId: null,
      });
      const linkedRes = (await handleDispatchTask(deps, runtime, {
        taskId: existing.id,
        machineId,
      })) as Record<string, unknown>;
      expect(linkedRes.todoId).toBe(existing.id);
      const linkedRow = srv.db.select().from(todo).where(eq(todo.id, existing.id)).get();
      expect(linkedRow?.latestBuildId).toBe(linkedRes.workerSessionId);
      expect(linkedRow?.phase).toBe('building');
      releaseMachine();
    } finally {
      srv.dispose();
    }
  });

  test('dispatch_task does not silently swallow a distinct title in the same chief thread and reports true dedup explicitly', async () => {
    const srv = bootServer();
    try {
      const projectId = await postProject(srv.app);
      const machineId = insertMachine(srv, { name: 'dispatch-dedup-runner', kind: 'local' });
      const releaseMachine = srv.machineHub.subscribeMachine(srv.team.id, machineId, () => {});
      try {
        const deps = {
          db: srv.db,
          store: oarStreamStoreOf(srv.ctx),
          machineHub: srv.machineHub,
          secretBox: srv.secretBox,
          hub: srv.hub,
          user: srv.user,
          teamId: srv.team.id,
          sessionId: 'coord-session-dedup-check',
          threadId: 'chief-dedup-regression-thread',
          attachmentsDir: srv.attachmentsDir,
        };
        const runtime = createCoordinatorDispatchRuntime(deps);
        const ownerPrompt = '把登录 500 和退款幂等键都修一下';

        const first = (await handleDispatchTask(deps, runtime, {
          prompt: ownerPrompt,
          title: '修复登录 500',
          projectId,
          machineId,
        })) as Record<string, unknown>;

        const second = (await handleDispatchTask(deps, runtime, {
          prompt: ownerPrompt,
          title: '补退款幂等键 idempotencyKey',
          projectId,
          machineId,
        })) as Record<string, unknown>;

        expect(second.workerSessionId).not.toBe(first.workerSessionId);
        expect(second.todoId).not.toBe(first.todoId);
        expect(second.deduplicated).toBe(false);
        const secondRow = srv.db
          .select()
          .from(todo)
          .where(eq(todo.id, String(second.todoId)))
          .get();
        expect(secondRow?.title).toBe('补退款幂等键 idempotencyKey');

        const trueDup = (await handleDispatchTask(deps, runtime, {
          prompt: ownerPrompt,
          title: '修复登录 500',
          projectId,
          machineId,
        })) as Record<string, unknown>;

        expect(trueDup.workerSessionId).toBe(first.workerSessionId);
        expect(trueDup.todoId).toBe(first.todoId);
        expect(trueDup.deduplicated).toBe(true);
        expect(String(trueDup.summary)).toMatch(/existing|already|reused|in-flight/i);
        expect(String(trueDup.note)).toMatch(/message_task/);
        expect(String(trueDup.note)).toMatch(/scopeQuotes/);
      } finally {
        releaseMachine();
      }
    } finally {
      srv.dispose();
    }
  });

  test('dispatch_task exposes accountId in inputSchema and routes without machineId to the runner owning that account', async () => {
    const srv = bootServer();
    try {
      const projectId = await postProject(srv.app);
      const deps = {
        db: srv.db,
        store: oarStreamStoreOf(srv.ctx),
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        hub: srv.hub,
        user: srv.user,
        teamId: srv.team.id,
        sessionId: 'coord-session-account-pin',
        attachmentsDir: srv.attachmentsDir,
      };
      const tools = buildCoordinatorMcpTools(deps);
      const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
      expect(dispatchTool).toBeDefined();
      const props = (
        dispatchTool?.inputSchema as { properties?: Record<string, { description?: string }> }
      )?.properties;
      expect(props?.accountId).toMatchObject({ type: 'string' });
      expect(props?.accountId?.description).toContain('get_runtime_and_quota');
      expect(props?.accountId?.description).not.toContain('read_settings');

      const m1 = insertMachine(srv, {
        name: 'pin-runner-1',
        kind: 'local',
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: {
            installed: true,
            models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          runtimes: [
            {
              runtime: 'antigravity',
              installState: 'available',
              authState: 'logged_in',
              installable: true,
              probedAt: 1,
            },
          ],
          accounts: {
            antigravity: {
              activeAccountId: 'acct_other',
              routingMode: 'balanced',
              accounts: [
                {
                  id: 'acct_other',
                  label: 'other',
                  state: 'signed-in',
                  paused: false,
                  plan: 'Google AI Pro',
                },
              ],
            },
          },
        },
      });
      const m2 = insertMachine(srv, {
        name: 'pin-runner-2',
        kind: 'remote',
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: {
            installed: true,
            models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          runtimes: [
            {
              runtime: 'antigravity',
              installState: 'available',
              authState: 'logged_in',
              installable: true,
              probedAt: 1,
            },
          ],
          accounts: {
            antigravity: {
              activeAccountId: 'acct_pinned',
              routingMode: 'balanced',
              accounts: [
                {
                  id: 'acct_pinned',
                  label: 'pinned',
                  state: 'signed-in',
                  paused: false,
                  plan: 'Google AI Pro',
                },
              ],
            },
          },
        },
      });
      const sentM2: Array<Record<string, unknown>> = [];
      const unsub1 = srv.machineHub.subscribeMachine(srv.team.id, m1, () => {});
      const unsub2 = srv.machineHub.subscribeMachine(srv.team.id, m2, (ev) => {
        sentM2.push(ev as Record<string, unknown>);
      });
      try {
        const runtime = createCoordinatorDispatchRuntime(deps);
        const res = (await handleDispatchTask(deps, runtime, {
          prompt: 'Verify accountId pinning across online runners',
          title: 'Pinned account check',
          projectId,
          accountId: 'acct_pinned',
          model: 'antigravity/gemini-4-neon',
        })) as Record<string, unknown>;
        expect(res.machineId).toBe(m2);
        const workerEv = sentM2.find((ev) => ev.type === 'oar.worker');
        expect(workerEv?.accountId).toBe('acct_pinned');
      } finally {
        unsub1();
        unsub2();
      }
    } finally {
      srv.dispose();
    }
  });

  test('start:false persists accountId in routeOverride and rejects missing accountId with 400 (never selecting runners without accounts)', async () => {
    const srv = bootServer();
    try {
      const projectId = await postProject(srv.app);
      const deps = {
        db: srv.db,
        store: oarStreamStoreOf(srv.ctx),
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        hub: srv.hub,
        user: srv.user,
        teamId: srv.team.id,
        sessionId: 'coord-session-account-strict',
        attachmentsDir: srv.attachmentsDir,
      };
      const mNoAccounts = insertMachine(srv, {
        name: 'pin-runner-no-accounts',
        kind: 'local',
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: {
            installed: true,
            models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          runtimes: [
            {
              runtime: 'antigravity',
              installState: 'available',
              authState: 'logged_in',
              installable: true,
              probedAt: 1,
            },
          ],
        },
      });
      const mWithAccount = insertMachine(srv, {
        name: 'pin-runner-with-acct',
        kind: 'remote',
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: {
            installed: true,
            models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          runtimes: [
            {
              runtime: 'antigravity',
              installState: 'available',
              authState: 'logged_in',
              installable: true,
              probedAt: 1,
            },
          ],
          accounts: {
            antigravity: {
              activeAccountId: 'acct_deferred_pin',
              routingMode: 'balanced',
              accounts: [
                {
                  id: 'acct_deferred_pin',
                  label: 'deferred',
                  state: 'signed-in',
                  paused: false,
                  plan: 'Google AI Pro',
                },
              ],
            },
          },
        },
      });
      const unsub1 = srv.machineHub.subscribeMachine(srv.team.id, mNoAccounts, () => {});
      const sentWithAccount: Array<Record<string, unknown>> = [];
      const unsub2 = srv.machineHub.subscribeMachine(srv.team.id, mWithAccount, (ev) => {
        sentWithAccount.push(ev as Record<string, unknown>);
      });
      try {
        const runtime = createCoordinatorDispatchRuntime(deps);
        const saved = (await handleDispatchTask(deps, runtime, {
          prompt: 'Deferred pinned account task',
          title: 'Deferred account pin',
          projectId,
          accountId: 'acct_deferred_pin',
          model: 'antigravity/gemini-4-neon',
          start: false,
        })) as { taskId: string };
        const savedRow = srv.db.select().from(todo).where(eq(todo.id, saved.taskId)).get();
        expect(savedRow?.routeOverride?.accountId).toBe('acct_deferred_pin');

        const started = (await handleDispatchTask(deps, runtime, {
          taskId: saved.taskId,
        })) as Record<string, unknown>;
        expect(started.machineId).toBe(mWithAccount);
        const workerEv = sentWithAccount.find((ev) => ev.type === 'oar.worker');
        expect(workerEv?.accountId).toBe('acct_deferred_pin');

        await expect(
          handleDispatchTask(deps, runtime, {
            prompt: 'Unknown account check',
            title: 'Unknown account',
            projectId,
            accountId: 'acct_does_not_exist',
            model: 'antigravity/gemini-4-neon',
          }),
        ).rejects.toMatchObject({ status: 400 });
      } finally {
        unsub1();
        unsub2();
      }
    } finally {
      srv.dispose();
    }
  });

  test('dispatch_task with supersedesTaskId stops and archives a rate_limited prior task', async () => {
    const srv = await bootServer();
    try {
      const projectId = await postProject(srv.app);
      const pausedTodo = createTodo(srv.svc, {
        teamId: srv.team.id,
        projectId,
        title: 'Quota paused build',
        spec: 'Fix the failing query and verify',
        createdBy: null,
        ownerId: null,
      });
      seedWorkerSession(srv, { id: 'sess-paused-dispatch-1', status: 'rate_limited' });
      srv.db
        .update(todo)
        .set({ phase: 'building', latestBuildId: 'sess-paused-dispatch-1' })
        .where(eq(todo.id, pausedTodo.id))
        .run();

      const deps = {
        db: srv.db,
        teamId: srv.team.id,
        store: oarStreamStoreOf(srv),
        machineHub: srv.machineHub,
        convHub: srv.convHub,
        hub: srv.hub,
        user: srv.user,
        secretBox: srv.secretBox,
        sessionId: 'chief-test-9459',
        attachmentsDir: srv.attachmentsDir,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);
      const result = await handleDispatchTask(deps, runtime, {
        supersedesTaskId: pausedTodo.id,
        projectId,
      });

      const replacementId = (result as { todoId?: string }).todoId;
      expect(replacementId).toBeTruthy();
      expect(replacementId).not.toBe(pausedTodo.id);

      const pausedAfter = srv.db.select().from(todo).where(eq(todo.id, pausedTodo.id)).get();
      expect(pausedAfter?.archivedAt).not.toBeNull();
      expect(pausedAfter?.supersededBy).toBe(replacementId);

      const priorSessionAfter = srv.db
        .select()
        .from(session)
        .where(eq(session.id, 'sess-paused-dispatch-1'))
        .get();
      expect(priorSessionAfter?.status).not.toBe('rate_limited');
    } finally {
      srv.dispose();
    }
  });
});
