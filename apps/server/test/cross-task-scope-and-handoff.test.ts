import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { machineCapabilitiesSchema } from '@cairn/shared';
import Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';
import { openDbWithHandle, openMemoryDb } from '../src/db/client.js';
import * as dbSchema from '../src/db/schema.js';
import {
  machine as machineTable,
  message as messageTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
  oarWorkerTodoSyncDepsOf,
} from '../src/routes/oar-streams.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
  handleSteerTask,
} from '../src/services/coordinator/oar-coordinator-mcp-dispatch.js';
import {
  isSessionWaitingOnScopeLease,
  resumeScopeUnblockedWorkers,
} from '../src/services/oar/worker-scope-dispatch.js';
import * as scopeLeasesModule from '../src/services/oar/worker-scope-leases.js';
import {
  acquireWorkerScopeLease,
  findWorkerScopeCollision,
  listActiveWorkerScopeLeases,
  normalizeScopePath,
  releaseWorkerScopeLease,
  scopesOverlap,
} from '../src/services/oar/worker-scope-leases.js';
import { syncOarWorkerTodoStatus } from '../src/services/oar/worker-todo-sync-lifecycle.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { bootServer, insertMachine } from './helpers.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function makeTempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'cairn.db');
}

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function setupRepoServer() {
  const s = bootServer({});
  cleanups.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 't6-runner', kind: 'local' });
  const existing = s.db
    .select({ capabilities: machineTable.capabilities })
    .from(machineTable)
    .where(eq(machineTable.id, machineId))
    .get();
  const vendor = {
    activeAccountId: 'system',
    accounts: [{ id: 'system', label: 'default', state: 'signed-in' as const, paused: false }],
  };
  s.db
    .update(machineTable)
    .set({
      claudeCodeReport: { installed: true, hostname: machineId, models: [] },
      capabilities: machineCapabilitiesSchema.parse({
        ...(existing?.capabilities ?? {}),
        accounts: { claude: vendor, codex: vendor },
      }),
    })
    .where(eq(machineTable.id, machineId))
    .run();

  const dispatchedEvents: Array<{ type?: string; sessionId?: string }> = [];
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    dispatchedEvents.push(event as { type?: string; sessionId?: string });
  });
  cleanups.push(release);

  const projectId = 'proj-t6-repo';
  s.db
    .insert(projectTable)
    .values({
      id: projectId,
      teamId: s.team.id,
      name: 't6-app',
      repoKind: 'local',
      localPath: '/tmp/t6-app',
      localMachineId: machineId,
      baseBranch: 'main',
    })
    .run();

  const mcpDeps = {
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    convHub: s.convHub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-t6',
    threadId: 'chief-t6-thread',
    attachmentsDir: s.attachmentsDir,
  };

  return { s, machineId, projectId, dispatchedEvents, mcpDeps };
}

function runBootReconcileIfPresent(
  db: ReturnType<typeof openMemoryDb>,
  opts?: { now?: number },
): { releasedSessionIds: readonly string[]; unleasedActiveSessionIds: readonly string[] } {
  const fn = (
    scopeLeasesModule as {
      reconcileWorkerScopeLeasesOnStartup?: (
        db: ReturnType<typeof openMemoryDb>,
        options?: { now?: number },
      ) => {
        releasedSessionIds: readonly string[];
        unblockedSessionIds: readonly string[];
        unleasedActiveSessionIds: readonly string[];
      };
    }
  ).reconcileWorkerScopeLeasesOnStartup;
  if (typeof fn !== 'function') {
    throw new Error('reconcileWorkerScopeLeasesOnStartup is not implemented');
  }
  return fn(db, opts);
}

describe('T6 durable SQLite scope leases, empty-scope policy, collision routing, and handoff idempotency (#7977)', () => {
  test('T6-E1-lease-survives-restart: leases and pending scope waits persist across SQLite reopen', () => {
    const dbPath = makeTempDbPath('cairn-t6-e1-');
    const firstHandle = openDbWithHandle(dbPath);
    try {
      const s1 = acquireWorkerScopeLease(firstHandle.db, {
        sessionId: 'sess-s1',
        teamId: 'team-1',
        repo: 'proj-auth',
        plannedScopes: ['src/auth'],
        now: 1_000,
      });
      expect(s1.acquired).toBe(true);

      const s2Before = acquireWorkerScopeLease(firstHandle.db, {
        sessionId: 'sess-s2',
        teamId: 'team-1',
        repo: 'proj-auth',
        plannedScopes: ['src/auth/login.ts'],
        now: 2_000,
      });
      expect(s2Before).toEqual({
        acquired: false,
        conflict: {
          kind: 'scope',
          blockerSessionId: 'sess-s1',
          repo: 'proj-auth',
          overlappingScopes: ['src/auth/login.ts'],
        },
      });
    } finally {
      firstHandle.close();
    }

    const reopened = openDbWithHandle(dbPath);
    try {
      expect(listActiveWorkerScopeLeases(reopened.db, 'team-1').map((l) => l.sessionId)).toEqual([
        'sess-s1',
      ]);
      expect(isSessionWaitingOnScopeLease(reopened.db, 'sess-s2')).toBe(true);

      const s2After = acquireWorkerScopeLease(reopened.db, {
        sessionId: 'sess-s2',
        teamId: 'team-1',
        repo: 'proj-auth',
        plannedScopes: ['src/auth/login.ts'],
        now: 3_000,
      });
      expect(s2After.acquired).toBe(false);
      if (!s2After.acquired) {
        expect(s2After.conflict.blockerSessionId).toBe('sess-s1');
      }
    } finally {
      reopened.close();
    }
  });

  test('T6-E2-omitted-scopes-no-bypass: omitted, [], and ["./"] serialize repo-wide in both directions while read-only lookup is exempt', () => {
    const db = openMemoryDb();
    expect(
      acquireWorkerScopeLease(db, {
        sessionId: 'sess-scoped',
        teamId: 'team-1',
        repo: 'proj-r1',
        plannedScopes: ['packages/api'],
        now: 1_000,
      }).acquired,
    ).toBe(true);

    // Direction 1: scoped lease held, unscoped candidates (omitted / [] / ['./']) must collide.
    for (const [id, scopes] of [
      ['sess-omitted', undefined],
      ['sess-empty', []],
      ['sess-dot-slash', ['./']],
    ] as const) {
      const attempt = acquireWorkerScopeLease(db, {
        sessionId: id,
        teamId: 'team-1',
        repo: 'proj-r1',
        ...(scopes !== undefined ? { plannedScopes: scopes } : {}),
        now: 2_000,
      });
      expect(attempt.acquired, `${id} must not bypass scope collision`).toBe(false);
      if (!attempt.acquired) {
        expect(attempt.conflict.blockerSessionId).toBe('sess-scoped');
      }
    }

    // Sibling read-only / lookup task must NOT be blocked by active write leases.
    const lookupCollision = findWorkerScopeCollision(db, 'team-1', {
      sessionId: 'sess-lookup',
      repo: 'proj-r1',
      readOnly: true,
    } as Parameters<typeof findWorkerScopeCollision>[2]);
    expect(lookupCollision).toBeNull();
    const lookupAcquire = acquireWorkerScopeLease(db, {
      sessionId: 'sess-lookup',
      teamId: 'team-1',
      repo: 'proj-r1',
      readOnly: true,
      now: 2_500,
    } as Parameters<typeof acquireWorkerScopeLease>[1]);
    expect(lookupAcquire.acquired).toBe(true);

    // Direction 2: unscoped repo-wide lease held first blocks later scoped write tasks on same repo.
    expect(
      acquireWorkerScopeLease(db, {
        sessionId: 'sess-wide',
        teamId: 'team-1',
        repo: 'proj-r2',
        plannedScopes: ['./'],
        now: 3_000,
      }).acquired,
    ).toBe(true);
    const blockedByWide = acquireWorkerScopeLease(db, {
      sessionId: 'sess-narrow-after-wide',
      teamId: 'team-1',
      repo: 'proj-r2',
      plannedScopes: ['packages/web/index.ts'],
      now: 3_500,
    });
    expect(blockedByWide.acquired).toBe(false);
    if (!blockedByWide.acquired) {
      expect(blockedByWide.conflict.blockerSessionId).toBe('sess-wide');
    }
  });

  test('T6-E3-segment-boundary-regression (green on parent and head): preserves segment-boundary matching and CJK/spaces/backslashes', () => {
    expect(scopesOverlap('src/auth', 'src/authz')).toBe(false);
    expect(scopesOverlap('src/auth', 'src/auth/')).toBe(true);
    expect(scopesOverlap('src/auth', 'src/auth/login.ts')).toBe(true);
    expect(normalizeScopePath('./src/auth/**')).toBe('src/auth');
    expect(normalizeScopePath('src\\auth\\login.ts')).toBe('src/auth/login.ts');
    expect(normalizeScopePath('目录/用户 模块/登录.ts')).toBe('目录/用户 模块/登录.ts');
    expect(scopesOverlap('目录/用户 模块', '目录/用户 模块/登录.ts')).toBe(true);
    expect(scopesOverlap('目录/用户', '目录/用户2/登录.ts')).toBe(false);
  });

  test('security hardening: normalizeScopePath rejects .. traversal segments', () => {
    expect(() => normalizeScopePath('../other')).toThrow(/\.\./);
    expect(() => normalizeScopePath('src/../other')).toThrow(/\.\./);
    expect(() => normalizeScopePath('src\\..\\other')).toThrow(/\.\./);
    expect(normalizeScopePath('src/foo..bar/baz.ts')).toBe('src/foo..bar/baz.ts');
  });

  test('T6-E4-steer-and-handoff-overlap-conflict: dispatch_task and steer_task return structured collision while disjoint sibling is unaffected', async () => {
    const { machineId, projectId, mcpDeps } = setupRepoServer();
    const runtime = createCoordinatorDispatchRuntime(mcpDeps);

    const s1 = (await handleDispatchTask(mcpDeps, runtime, {
      title: 'API routes refactor',
      prompt: 'Refactor packages/api',
      projectId,
      machineId,
      plannedScopes: ['packages/api'],
    })) as Record<string, unknown>;
    expect(s1.todoId).toEqual(expect.any(String));
    expect(s1.workerSessionId).toEqual(expect.any(String));

    const s3 = (await handleDispatchTask(mcpDeps, runtime, {
      title: 'Web frontend work',
      prompt: 'Update packages/web',
      projectId,
      machineId,
      plannedScopes: ['packages/web'],
    })) as Record<string, unknown>;
    expect(s3.todoId).toEqual(expect.any(String));
    expect(s3.todoId).not.toBe(s1.todoId);

    // Overlapping dispatch_task returns structured collision (no uncoordinated parallel worker).
    const dispatchCollision = (await handleDispatchTask(mcpDeps, runtime, {
      title: 'Edit API routes handler',
      prompt: 'Update packages/api/routes',
      projectId,
      machineId,
      plannedScopes: ['packages/api/routes'],
    })) as Record<string, unknown>;
    expect(dispatchCollision.ok).toBe(false);
    expect(dispatchCollision.collision).toBe(true);
    expect(dispatchCollision.collidingTodoIds).toEqual([s1.todoId]);
    expect(dispatchCollision.blockerSessionIds).toEqual([s1.workerSessionId]);
    expect(dispatchCollision.overlappingScopes).toEqual(['packages/api/routes']);
    expect(dispatchCollision.options).toEqual(
      expect.arrayContaining(['steer_existing', 'serialize_with_blocked_by', 'narrow_scope']),
    );
    expect(dispatchCollision.recommendedOption).toBe('steer_existing');

    // Steering sibling S3 to expand into packages/api/routes returns structured collision too.
    const steerCollision = (await handleSteerTask(mcpDeps, runtime, {
      todoId: String(s3.todoId),
      text: 'Also update packages/api/routes/auth.ts',
      plannedScopes: ['packages/api/routes'],
    })) as Record<string, unknown>;
    expect(steerCollision.ok).toBe(false);
    expect(steerCollision.collision).toBe(true);
    expect(steerCollision.collidingTodoIds).toEqual([s1.todoId]);
    expect(steerCollision.options).toEqual(
      expect.arrayContaining(['steer_existing', 'serialize_with_blocked_by']),
    );

    // Multi-entity negative control: steering S3 within disjoint packages/web/views succeeds.
    const steerDisjoint = (await handleSteerTask(mcpDeps, runtime, {
      todoId: String(s3.todoId),
      text: 'Refine packages/web/views/home.tsx',
      plannedScopes: ['packages/web/views'],
    })) as Record<string, unknown>;
    expect(steerDisjoint.ok).toBe(true);
    expect(steerDisjoint.collision).not.toBe(true);
  });

  test('T6-E5 & T6-B14: dispatch_task and steer_task with handoffRequestId are at-most-once across retries and write 1 origin receipt', async () => {
    const { s, machineId, projectId, mcpDeps } = setupRepoServer();
    const runtime1 = createCoordinatorDispatchRuntime(mcpDeps);

    const originTodo = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Origin task A',
      spec: 'Original work A',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const handoffId = 'handoff-req-dispatch-001';

    const first = (await handleDispatchTask(mcpDeps, runtime1, {
      title: 'Handoff target B',
      prompt: 'Complete handed off billing slice',
      projectId,
      machineId,
      sourceTodoId: originTodo.id,
      handoffRequestId: handoffId,
      plannedScopes: ['src/billing'],
    })) as Record<string, unknown>;
    expect(first.todoId).toEqual(expect.any(String));
    expect(first.todoId).not.toBe(originTodo.id);
    expect(first.handoffRequestId).toBe(handoffId);

    const targetRow = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(first.todoId)))
      .get();
    expect(targetRow?.sourceTodo).toBe(originTodo.id);

    const receiptsAfterFirst = s.db
      .select()
      .from(messageTable)
      .where(eq(messageTable.clientMessageId, `receipt:${handoffId}`))
      .all();
    expect(receiptsAfterFirst).toHaveLength(1);
    expect(JSON.stringify(receiptsAfterFirst[0]?.content)).toContain(
      `todo:${String(first.todoId)}`,
    );

    // Simulate a fresh runtime & 10 minutes later (outside the 2-minute active dedup window).
    const runtime2 = createCoordinatorDispatchRuntime({
      ...mcpDeps,
      sessionId: 'coord-session-t6-later',
    });
    const second = (await handleDispatchTask(mcpDeps, runtime2, {
      title: 'Handoff target B (retried 10m later with slightly edited title)',
      prompt: 'Retried billing handoff after 10 minutes',
      projectId,
      machineId,
      sourceTodoId: originTodo.id,
      handoffRequestId: handoffId,
      plannedScopes: ['src/billing'],
    })) as Record<string, unknown>;

    expect(second.todoId).toBe(first.todoId);
    expect(second.idempotent).toBe(true);

    const createdChildren = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.sourceTodo, originTodo.id))
      .all();
    expect(createdChildren).toHaveLength(1);

    const receiptsAfterSecond = s.db
      .select()
      .from(messageTable)
      .where(eq(messageTable.clientMessageId, `receipt:${handoffId}`))
      .all();
    expect(receiptsAfterSecond).toHaveLength(1);

    // Also test steer_task with handoffRequestId + sourceTodoId idempotency.
    const steerHandoffId = 'handoff-req-steer-002';
    const steer1 = (await handleSteerTask(mcpDeps, runtime1, {
      todoId: String(first.todoId),
      sourceTodoId: originTodo.id,
      handoffRequestId: steerHandoffId,
      text: 'Absorb invoice rounding edge case into billing task',
      plannedScopes: ['src/billing/rounding.ts'],
    })) as Record<string, unknown>;
    expect(steer1.ok).toBe(true);
    expect(steer1.todoId).toBe(first.todoId);

    const steer2 = (await handleSteerTask(mcpDeps, runtime2, {
      todoId: String(first.todoId),
      sourceTodoId: originTodo.id,
      handoffRequestId: steerHandoffId,
      text: 'Absorb invoice rounding edge case into billing task',
      plannedScopes: ['src/billing/rounding.ts'],
    })) as Record<string, unknown>;
    expect(steer2.ok).toBe(true);
    expect(steer2.todoId).toBe(first.todoId);
    expect(steer2.idempotent).toBe(true);

    const steerReceipts = s.db
      .select()
      .from(messageTable)
      .where(eq(messageTable.clientMessageId, `receipt:${steerHandoffId}`))
      .all();
    expect(steerReceipts).toHaveLength(1);
  });

  test('T6-B12-blocked-by-cycle-guard: rejects direct and transitive blockedBy cycles and persists valid serialized blockedBy', async () => {
    const { s, machineId, projectId, mcpDeps } = setupRepoServer();
    const runtime = createCoordinatorDispatchRuntime(mcpDeps);

    const todoA = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Task A',
      spec: 'Work A',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const todoB = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Task B',
      spec: 'Work B',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const todoC = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Task C',
      spec: 'Work C',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });

    // Seed A blockedBy [B], and B blockedBy [C] => C -> B -> A would form a cycle.
    s.db
      .update(todoTable)
      .set({ blockedBy: [todoB.id] })
      .where(eq(todoTable.id, todoA.id))
      .run();

    // Direct 2-node cycle: B blockedBy [A] must be rejected and persist zero edges.
    await expect(
      handleDispatchTask(mcpDeps, runtime, {
        todoId: todoB.id,
        machineId,
        blockedBy: [todoA.id],
        plannedScopes: ['src/b'],
      }),
    ).rejects.toThrow(/cycle/i);
    expect(
      s.db
        .select({ blockedBy: todoTable.blockedBy })
        .from(todoTable)
        .where(eq(todoTable.id, todoB.id))
        .get()?.blockedBy,
    ).toBeNull();

    // Self cycle rejected.
    await expect(
      handleDispatchTask(mcpDeps, runtime, {
        todoId: todoC.id,
        machineId,
        blockedBy: [todoC.id],
        plannedScopes: ['src/c'],
      }),
    ).rejects.toThrow(/cycle/i);

    // Transitive 3-node cycle: A -> B -> C -> A rejected.
    s.db
      .update(todoTable)
      .set({ blockedBy: [todoC.id] })
      .where(eq(todoTable.id, todoB.id))
      .run();
    await expect(
      handleDispatchTask(mcpDeps, runtime, {
        todoId: todoC.id,
        machineId,
        blockedBy: [todoA.id],
        plannedScopes: ['src/c'],
      }),
    ).rejects.toThrow(/cycle/i);

    // Collision planner on B when A is active on overlapping scope and A already blockedBy B:
    // must NOT offer serialize_with_blocked_by and must surface cycle diagnostic.
    s.db.update(todoTable).set({ blockedBy: null }).where(eq(todoTable.id, todoB.id)).run();
    const activeA = (await handleDispatchTask(mcpDeps, runtime, {
      todoId: todoA.id,
      machineId,
      plannedScopes: ['src/shared'],
    })) as Record<string, unknown>;
    expect(activeA.todoId).toBe(todoA.id);

    const bCollision = (await handleDispatchTask(mcpDeps, runtime, {
      todoId: todoB.id,
      machineId,
      plannedScopes: ['src/shared/utils.ts'],
    })) as Record<string, unknown>;
    expect(bCollision.collision).toBe(true);
    expect(bCollision.options).not.toContain('serialize_with_blocked_by');
    expect(String(bCollision.blockedByCycleDiagnostic ?? '')).toMatch(/cycle/i);

    // Valid cycle-free serialization: new task D with blockedBy: [todoA.id] persists blockedBy and parks cleanly.
    const serializedD = (await handleDispatchTask(mcpDeps, runtime, {
      title: 'Serialized follow-on D',
      prompt: 'Edit src/shared/after.ts after A finishes',
      projectId,
      machineId,
      plannedScopes: ['src/shared/after.ts'],
      blockedBy: [todoA.id],
    })) as Record<string, unknown>;
    expect(serializedD.todoId).toEqual(expect.any(String));
    expect(serializedD.status).toBe('parked_offline');
    const dRow = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, String(serializedD.todoId)))
      .get();
    expect(dRow?.blockedBy).toEqual([todoA.id]);
    expect(isSessionWaitingOnScopeLease(s.db, String(serializedD.workerSessionId))).toBe(true);

    // Releasing A's session unblocks and starts D automatically.
    s.db
      .update(sessionTable)
      .set({ status: 'completed', updatedAt: Date.now() })
      .where(eq(sessionTable.id, String(activeA.workerSessionId)))
      .run();
    await syncOarWorkerTodoStatus(
      oarWorkerTodoSyncDepsOf(s.ctx),
      { id: String(activeA.workerSessionId), teamId: s.team.id, kind: 'worker' },
      'completed',
    );
    const dSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, String(serializedD.workerSessionId)))
      .get();
    expect(dSession?.status).toBe('opening');
  });

  test('T6-B13-no-ttl-steal-parked-offline: leases survive parked_offline, warm_idle, restart, and +24h clock jump until session ends', () => {
    const dbPath2 = makeTempDbPath('cairn-t6-b13-real-');
    const t0 = 1_700_000_000_000;
    const t24h = t0 + 24 * 60 * 60 * 1_000;

    const s1Handle = openDbWithHandle(dbPath2);
    try {
      s1Handle.sqlite
        .prepare("INSERT INTO team (id, name, createdAt) VALUES ('team-1', 'T1', ?)")
        .run(t0);
      s1Handle.db
        .insert(sessionTable)
        .values([
          {
            id: 'sess-offline',
            teamId: 'team-1',
            kind: 'worker',
            runtime: 'pi',
            status: 'parked_offline',
            epochCursors: {},
            createdAt: t0,
            updatedAt: t0,
          },
          {
            id: 'sess-warm',
            teamId: 'team-1',
            kind: 'worker',
            runtime: 'pi',
            status: 'warm_idle',
            epochCursors: {},
            createdAt: t0,
            updatedAt: t0,
          },
        ])
        .run();
      expect(
        acquireWorkerScopeLease(s1Handle.db, {
          sessionId: 'sess-offline',
          teamId: 'team-1',
          repo: 'repo-offline',
          plannedScopes: ['src/payments'],
          now: t0,
        }).acquired,
      ).toBe(true);
      expect(
        acquireWorkerScopeLease(s1Handle.db, {
          sessionId: 'sess-warm',
          teamId: 'team-1',
          repo: 'repo-warm',
          plannedScopes: ['src/checkout'],
          now: t0,
        }).acquired,
      ).toBe(true);
    } finally {
      s1Handle.close();
    }

    // Reopen DB after simulated restart + 24h clock jump.
    const s2Handle = openDbWithHandle(dbPath2);
    try {
      const bootRes = runBootReconcileIfPresent(s2Handle.db, { now: t24h });
      expect(bootRes.releasedSessionIds).toEqual([]);

      // Both parked_offline and warm_idle leases MUST still block overlapping requests after +24h.
      const collideOffline = acquireWorkerScopeLease(s2Handle.db, {
        sessionId: 'sess-intruder-1',
        teamId: 'team-1',
        repo: 'repo-offline',
        plannedScopes: ['src/payments/stripe.ts'],
        now: t24h,
      });
      expect(collideOffline.acquired).toBe(false);

      const collideWarm = acquireWorkerScopeLease(s2Handle.db, {
        sessionId: 'sess-intruder-2',
        teamId: 'team-1',
        repo: 'repo-warm',
        plannedScopes: ['src/checkout/cart.ts'],
        now: t24h,
      });
      expect(collideWarm.acquired).toBe(false);

      // Now transition both to ended ('completed') and reconcile: leases release deterministically.
      s2Handle.db
        .update(sessionTable)
        .set({ status: 'completed', updatedAt: t24h + 1_000 })
        .where(eq(sessionTable.id, 'sess-offline'))
        .run();
      s2Handle.db
        .update(sessionTable)
        .set({ status: 'completed', updatedAt: t24h + 1_000 })
        .where(eq(sessionTable.id, 'sess-warm'))
        .run();

      const bootAfterEnd = runBootReconcileIfPresent(s2Handle.db, { now: t24h + 2_000 });
      expect(bootAfterEnd.releasedSessionIds).toEqual(
        expect.arrayContaining(['sess-offline', 'sess-warm']),
      );

      expect(
        acquireWorkerScopeLease(s2Handle.db, {
          sessionId: 'sess-intruder-1',
          teamId: 'team-1',
          repo: 'repo-offline',
          plannedScopes: ['src/payments/stripe.ts'],
          now: t24h + 3_000,
        }).acquired,
      ).toBe(true);
      expect(
        acquireWorkerScopeLease(s2Handle.db, {
          sessionId: 'sess-intruder-2',
          teamId: 'team-1',
          repo: 'repo-warm',
          plannedScopes: ['src/checkout/cart.ts'],
          now: t24h + 3_000,
        }).acquired,
      ).toBe(true);
    } finally {
      s2Handle.close();
    }
  });

  test('T6-E6-randomized-lease-safety: 200 seeded interleavings preserve zero overlapping active write leases and liveness', () => {
    const sessions = ['s1', 's2', 's3', 's4'] as const;
    const scopeChoices: ReadonlyArray<readonly string[] | undefined> = [
      ['src/auth'],
      ['src/auth/login.ts'],
      ['src/authz'],
      ['src/billing'],
      ['src/billing/invoice.ts'],
      undefined, // unscoped repo-wide!
      ['./'], // normalizes to empty -> repo-wide!
    ];

    let totalViolations = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const rand = makePrng(seed * 7919 + 17);
      const db = openMemoryDb();
      let now = 10_000;

      for (let step = 0; step < 20; step += 1) {
        now += 10;
        const sid = sessions[Math.floor(rand() * sessions.length)]!;
        const op = rand();
        if (op < 0.65) {
          const scopes = scopeChoices[Math.floor(rand() * scopeChoices.length)];
          acquireWorkerScopeLease(db, {
            sessionId: sid,
            teamId: 'team-1',
            repo: 'repo-chaos',
            ...(scopes !== undefined ? { plannedScopes: scopes } : {}),
            now,
          });
        } else {
          const { unblockedSessionIds } = releaseWorkerScopeLease(db, sid);
          for (const waiterId of unblockedSessionIds) {
            const scopes = scopeChoices[Math.floor(rand() * scopeChoices.length)];
            acquireWorkerScopeLease(db, {
              sessionId: waiterId,
              teamId: 'team-1',
              repo: 'repo-chaos',
              ...(scopes !== undefined ? { plannedScopes: scopes } : {}),
              now: now + 1,
            });
          }
        }

        // Safety invariant: no two active write leases on same repo overlap (including repo-wide empty scopes).
        const active = listActiveWorkerScopeLeases(db, 'team-1');
        for (let i = 0; i < active.length; i += 1) {
          for (let j = i + 1; j < active.length; j += 1) {
            const a = active[i]!;
            const b = active[j]!;
            if (a.repo !== b.repo) continue;
            const aWide = a.plannedScopes.length === 0;
            const bWide = b.plannedScopes.length === 0;
            const overlaps =
              aWide ||
              bWide ||
              a.plannedScopes.some((sa) => b.plannedScopes.some((sb) => scopesOverlap(sa, sb)));
            if (overlaps) totalViolations += 1;
          }
        }
      }

      // Liveness sanity check: release all blockers, verify a new candidate can acquire.
      for (const sid of sessions) releaseWorkerScopeLease(db, sid);
      expect(listActiveWorkerScopeLeases(db, 'team-1')).toHaveLength(0);
      expect(
        acquireWorkerScopeLease(db, {
          sessionId: 's-liveness',
          teamId: 'team-1',
          repo: 'repo-chaos',
          plannedScopes: ['src/auth'],
          now: now + 100,
        }).acquired,
      ).toBe(true);
    }

    expect(totalViolations).toBe(0);
  });

  test('B7 concurrent lease acquisition (16 parallel) & restart race stress (20 runs x 200 ops)', async () => {
    // 1. 16 parallel acquisitions on identical overlapping scope: exactly 1 winner, 15 parked.
    const db = openMemoryDb();
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, idx) =>
        Promise.resolve().then(() =>
          acquireWorkerScopeLease(db, {
            sessionId: `parallel-${idx}`,
            teamId: 'team-1',
            repo: 'repo-parallel',
            plannedScopes: ['src/core/engine.ts'],
            now: 1_000 + idx,
          }),
        ),
      ),
    );
    const winners = results.filter((r) => r.acquired);
    const parked = results.filter((r) => !r.acquired);
    expect(winners).toHaveLength(1);
    expect(parked).toHaveLength(15);
    expect(listActiveWorkerScopeLeases(db, 'team-1')).toHaveLength(1);

    // 2. Restart race stress across 20 runs x 200 ops with real SQLite file reopens & parked_offline/warm_idle.
    const reopenMigratedFile = (path: string) => {
      const sqlite = new Database(path);
      sqlite.pragma('foreign_keys = ON');
      return { db: drizzle(sqlite, { schema: dbSchema }), close: () => sqlite.close() };
    };
    const scopePool: ReadonlyArray<readonly string[] | undefined> = [
      ['src/a'],
      ['src/a/sub'],
      ['src/b'],
      undefined,
    ];
    let safetyViolations = 0;
    for (let run = 0; run < 20; run += 1) {
      const dbPath = makeTempDbPath(`cairn-t6-b7-${run}-`);
      const initial = openDbWithHandle(dbPath);
      let handle: { db: ReturnType<typeof openMemoryDb>; close: () => void } = initial;
      const rand = makePrng(run * 997 + 42);
      const tStart = 1_700_000_000_000 + run * 100_000;
      try {
        initial.sqlite
          .prepare("INSERT INTO team (id, name, createdAt) VALUES ('team-1', 'T1', ?)")
          .run(tStart);
        for (const sid of ['w1', 'w2', 'w3', 'w4']) {
          handle.db
            .insert(sessionTable)
            .values({
              id: sid,
              teamId: 'team-1',
              kind: 'worker',
              runtime: 'pi',
              status: 'active',
              epochCursors: {},
              createdAt: tStart,
              updatedAt: tStart,
            })
            .run();
        }
        for (let step = 0; step < 200; step += 1) {
          const sid = ['w1', 'w2', 'w3', 'w4'][Math.floor(rand() * 4)]!;
          const roll = rand();
          if (roll < 0.45) {
            const scopes = scopePool[Math.floor(rand() * scopePool.length)];
            handle.db
              .update(sessionTable)
              .set({ status: 'active', updatedAt: tStart + step })
              .where(eq(sessionTable.id, sid))
              .run();
            acquireWorkerScopeLease(handle.db, {
              sessionId: sid,
              teamId: 'team-1',
              repo: 'repo-restart',
              ...(scopes !== undefined ? { plannedScopes: scopes } : {}),
              now: tStart + step,
            });
          } else if (roll < 0.65) {
            // Transition to parked_offline or warm_idle — lease must remain held across restart!
            const nonEnded = roll < 0.55 ? 'parked_offline' : 'warm_idle';
            handle.db
              .update(sessionTable)
              .set({ status: nonEnded, updatedAt: tStart + step })
              .where(eq(sessionTable.id, sid))
              .run();
          } else if (roll < 0.85) {
            // End session & release lease.
            handle.db
              .update(sessionTable)
              .set({ status: 'completed', updatedAt: tStart + step })
              .where(eq(sessionTable.id, sid))
              .run();
            releaseWorkerScopeLease(handle.db, sid);
          } else {
            // Simulated server restart: close & reopen fresh SQLite connection on same DB file!
            handle.close();
            handle = reopenMigratedFile(dbPath);
            runBootReconcileIfPresent(handle.db, { now: tStart + step + 86_400_000 });
          }

          const active = listActiveWorkerScopeLeases(handle.db, 'team-1');
          for (let i = 0; i < active.length; i += 1) {
            for (let j = i + 1; j < active.length; j += 1) {
              const a = active[i]!;
              const b = active[j]!;
              const overlaps =
                a.plannedScopes.length === 0 ||
                b.plannedScopes.length === 0 ||
                a.plannedScopes.some((sa) => b.plannedScopes.some((sb) => scopesOverlap(sa, sb)));
              if (overlaps) safetyViolations += 1;
            }
          }
        }
      } finally {
        handle.close();
      }
    }
    expect(safetyViolations).toBe(0);
  });

  test('boundary: cross-team isolation and legacy active building todos without lease rows', () => {
    const db = openMemoryDb();
    const now = 1_700_000_000_000;
    expect(
      acquireWorkerScopeLease(db, {
        sessionId: 'team1-sess',
        teamId: 'team-1',
        repo: 'shared-repo-name',
        plannedScopes: ['src/auth'],
        now,
      }).acquired,
    ).toBe(true);

    // Different team cannot see or collide with team-1's lease.
    expect(listActiveWorkerScopeLeases(db, 'team-2')).toEqual([]);
    expect(
      findWorkerScopeCollision(db, 'team-2', {
        sessionId: 'team2-sess',
        repo: 'shared-repo-name',
        plannedScopes: ['src/auth/login.ts'],
      }),
    ).toBeNull();
    expect(
      acquireWorkerScopeLease(db, {
        sessionId: 'team2-sess',
        teamId: 'team-2',
        repo: 'shared-repo-name',
        plannedScopes: ['src/auth/login.ts'],
        now: now + 1,
      }).acquired,
    ).toBe(true);

    // Legacy DB upgrade: active building todo with non-ended worker session and NO lease row
    // must not crash or lock up startup reconciliation and must be observable.
    const { s, projectId } = setupRepoServer();
    s.db
      .insert(sessionTable)
      .values({
        id: 'legacy-unleased-sess',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        projectId,
        status: 'active',
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const legacyTodo = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Legacy active todo',
      spec: 'Pre-migration active build',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .update(todoTable)
      .set({ phase: 'building', latestBuildId: 'legacy-unleased-sess' })
      .where(and(eq(todoTable.id, legacyTodo.id), eq(todoTable.teamId, s.team.id)))
      .run();

    const boot = runBootReconcileIfPresent(s.db, { now: now + 1_000 });
    expect(boot.unleasedActiveSessionIds).toContain('legacy-unleased-sess');
    expect(resumeScopeUnblockedWorkers(oarWorkerDispatchOf(s.ctx), [])).toBe(0);
  });

  test('#7941 regression lock (green on parent and head): two distinct same-turn dispatches both create tasks', async () => {
    const { s, machineId, projectId, mcpDeps } = setupRepoServer();
    const runtime = createCoordinatorDispatchRuntime(mcpDeps);

    const first = (await handleDispatchTask(mcpDeps, runtime, {
      title: 'Fix billing export',
      prompt: 'Fix billing export and marketing copy',
      projectId,
      machineId,
      plannedScopes: ['src/billing'],
    })) as Record<string, unknown>;
    const second = (await handleDispatchTask(mcpDeps, runtime, {
      title: 'Update marketing banner',
      prompt: 'Fix billing export and marketing copy',
      projectId,
      machineId,
      plannedScopes: ['src/marketing'],
    })) as Record<string, unknown>;

    expect(first.todoId).toEqual(expect.any(String));
    expect(second.todoId).toEqual(expect.any(String));
    expect(second.todoId).not.toBe(first.todoId);
    expect(second.workerSessionId).not.toBe(first.workerSessionId);
    expect(second.deduplicated).toBe(false);
    expect(
      s.db
        .select()
        .from(todoTable)
        .where(eq(todoTable.id, String(second.todoId)))
        .get()?.title,
    ).toBe('Update marketing banner');
  });
});
