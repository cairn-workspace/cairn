import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  apiKey,
  autonomousMergeAdmission,
  build,
  buildFeedback,
  chiefThread,
  machine,
  project,
  session,
  todo,
} from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { newRecordId } from '../src/lib/ids.js';
import { sweepStepSessions } from '../src/services/conversations/attachment-gc.js';
import { upsertGithubConnection } from '../src/services/integrations/github-connection.js';
import { issueStepGitCredential, resolveGitAuth } from '../src/services/providers/credentials.js';
import { assertDeliveredBuild } from '../src/services/tasks/build-delivery.js';
import { recordBuildFeedback } from '../src/services/tasks/build-provenance.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
const tempDirs: string[] = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function server(): TestServer {
  const s = bootServer();
  disposables.push(() => s.dispose());
  return s;
}

function insertWorkerSession(
  s: TestServer,
  input: {
    id: string;
    status: 'opening' | 'active' | 'warm_idle' | 'disposed' | 'completed' | 'failed';
    todoId?: string;
    createdAt?: number;
  },
): void {
  s.db
    .insert(session)
    .values({
      id: input.id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'antigravity',
      machineId: 'runner',
      status: input.status,
      epochCursors: {},
      createdAt: input.createdAt ?? 1,
      updatedAt: input.createdAt ?? 1,
      ...(input.status === 'completed' || input.status === 'failed' ? { closedAt: 2 } : {}),
    })
    .run();
  if (input.todoId !== undefined) {
    s.db.update(todo).set({ latestBuildId: input.id }).where(eq(todo.id, input.todoId)).run();
  }
}

function insertTodo(s: TestServer, id = newRecordId()): { todoId: string; projectId: string } {
  const projectId = newRecordId();
  s.db.insert(project).values({ id: projectId, name: 'p', teamId: s.team.id }).run();
  s.db
    .insert(todo)
    .values({ id, teamId: s.team.id, projectId, title: 'worker task', phaseAt: 1, seqNum: 1 })
    .run();
  return { todoId: id, projectId };
}

describe('OAR session safety guards', () => {
  test('step-session logs for live OAR sessions are not garbage collected, while terminal sessions age out', () => {
    const s = server();
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const liveId = newRecordId();
    const deadId = newRecordId();
    insertWorkerSession(s, { id: liveId, status: 'active' });
    insertWorkerSession(s, { id: deadId, status: 'completed' });
    const dir = join(s.attachmentsDir, 'step-sessions');
    mkdirSync(dir, { recursive: true });
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
    for (const id of [liveId, deadId]) {
      const file = join(dir, `${id}.jsonl`);
      writeFileSync(file, '{}\n');
      const past = new Date(old);
      utimesSync(file, past, past);
    }
    const stats = sweepStepSessions(
      {
        db: s.db,
        attachmentsDir: s.attachmentsDir,
        logger: { info: () => {}, debug: () => {} },
      },
      Date.now(),
    );
    expect(stats.orphan).toBe(1);
    expect(existsSync(join(dir, `${liveId}.jsonl`))).toBe(true);
    expect(existsSync(join(dir, `${deadId}.jsonl`))).toBe(false);
  });

  test('a step-scoped git credential resolves only while its linked OAR worker session is live', () => {
    const s = server();
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const { todoId, projectId } = insertTodo(s);
    const sessionId = newRecordId();
    insertWorkerSession(s, { id: sessionId, status: 'active', todoId });
    const issued = issueStepGitCredential(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, stepId: sessionId, claimedAt: null, runEpoch: 1 },
    );
    const resolved = resolveGitAuth(s.db, Buffer.from(hashCredential(issued.password)));
    expect(resolved?.stepScope).toEqual({ projectId, buildId: sessionId });
    s.db.update(session).set({ runEpoch: 2 }).where(eq(session.id, sessionId)).run();
    expect(resolveGitAuth(s.db, Buffer.from(hashCredential(issued.password)))).toBeNull();
    s.db
      .update(session)
      .set({ runEpoch: 1, status: 'completed', closedAt: Date.now() })
      .where(eq(session.id, sessionId))
      .run();
    expect(resolveGitAuth(s.db, Buffer.from(hashCredential(issued.password)))).toBeNull();
    expect(s.db.select().from(apiKey).all()).toHaveLength(1);
  });

  test('delivery requires a completed OAR session plus an artifact, and feedback points at that session', () => {
    const s = server();
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const { todoId } = insertTodo(s);
    const sessionId = newRecordId();
    insertWorkerSession(s, { id: sessionId, status: 'active', todoId });
    s.db
      .insert(build)
      .values({
        id: sessionId,
        todoId,
        withPlan: false,
        triggerSource: 'user',
        prUrl: 'https://github.com/octo/conv/pull/1',
        prNumber: 1,
        createdAt: 1,
      })
      .run();
    const row = s.db.select().from(build).where(eq(build.id, sessionId)).get();
    expect(row).toBeDefined();
    expect(() => assertDeliveredBuild({ db: s.db } as never, row as never)).toThrow(
      /did not finish/,
    );
    s.db
      .update(session)
      .set({ status: 'completed', closedAt: Date.now() })
      .where(eq(session.id, sessionId))
      .run();
    expect(() => assertDeliveredBuild({ db: s.db } as never, row as never)).not.toThrow();

    recordBuildFeedback(s.db, sessionId, 'revision', 'build', 'please change it', 'Owner');
    expect(s.db.select().from(buildFeedback).get()?.stepId).toBe(sessionId);
  });

  test.each(['chief-thread', 'autonomous-merge'] as const)(
    'github to local conversion is blocked by %s work and allowed after it finishes',
    async (kind) => {
      const s = bootServer();
      disposables.push(() => s.dispose());
      s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
      const { todoId, projectId } = insertTodo(s);
      s.db
        .update(project)
        .set({ repoKind: 'github', githubRepo: 'octo/conv', localPath: null })
        .where(eq(project.id, projectId))
        .run();

      if (kind === 'chief-thread') {
        s.db
          .insert(chiefThread)
          .values({
            id: `thread-${kind}`,
            chiefId: `chief-${kind}`,
            userId: s.user.id,
            teamId: s.team.id,
            projectId,
            title: 'project thread',
            createdAt: 1,
            updatedAt: 1,
            sessionId: `coordinator-${kind}`,
            sessionOpenedAt: 1,
            activeRun: { phase: 'chief' },
          })
          .run();
      } else {
        s.db
          .insert(build)
          .values({
            id: `build-${kind}`,
            todoId,
            withPlan: false,
            triggerSource: 'user',
            createdAt: 1,
          })
          .run();
        s.db
          .insert(autonomousMergeAdmission)
          .values({ buildId: `build-${kind}`, teamId: s.team.id, state: 'pending', createdAt: 1 })
          .run();
      }

      const patch = () =>
        req(s.app, 'PATCH', `/api/projects/${projectId}`, {
          repoKind: 'local',
          localPath: '/tmp/project',
          localMachineId: 'runner',
        });
      const blocked = await patch();
      expect(blocked.status).toBe(409);
      expect(await blocked.text()).toContain(
        kind === 'chief-thread' ? 'chief-thread' : 'autonomous-merge',
      );

      if (kind === 'chief-thread') {
        s.db
          .update(chiefThread)
          .set({ activeRun: null })
          .where(eq(chiefThread.id, `thread-${kind}`))
          .run();
      } else {
        s.db
          .update(autonomousMergeAdmission)
          .set({ state: 'merged' })
          .where(eq(autonomousMergeAdmission.buildId, `build-${kind}`))
          .run();
      }
      expect((await patch()).status).toBe(200);
    },
  );

  test('github to local conversion is blocked by a direct project worker before any todo link exists', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const runnerId = insertMachine(s, { name: 'runner' });
    const unsubscribe = s.machineHub.subscribeMachine(s.team.id, runnerId, () => {});
    disposables.push(unsubscribe);
    const { projectId } = insertTodo(s);
    s.db
      .update(project)
      .set({ repoKind: 'github', githubRepo: 'octo/conv', localPath: null })
      .where(eq(project.id, projectId))
      .run();

    const dispatch = await req(s.app, 'POST', '/api/oar/worker-sessions', {
      projectId,
      prompt: 'inspect the project',
      clientMessageId: 'direct-project-worker-before-todo-link',
    });
    expect(dispatch.status).toBe(200);
    const dispatched = (await dispatch.json()) as { workerSessionId: string };
    expect(
      s.db.select().from(todo).where(eq(todo.latestBuildId, dispatched.workerSessionId)).all(),
    ).toHaveLength(0);

    const patch = () =>
      req(s.app, 'PATCH', `/api/projects/${projectId}`, {
        repoKind: 'local',
        localPath: '/tmp/project',
        localMachineId: runnerId,
      });
    const blocked = await patch();
    expect(blocked.status).toBe(409);
    expect(await blocked.text()).toMatch(/running work/);

    s.db
      .update(session)
      .set({ status: 'completed', closedAt: Date.now() })
      .where(eq(session.id, dispatched.workerSessionId))
      .run();
    expect((await patch()).status).toBe(200);
  });

  test('deleting a project clears project ownership on terminal worker sessions', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const runnerId = insertMachine(s, { name: 'runner-delete-terminal' });
    const unsubscribe = s.machineHub.subscribeMachine(s.team.id, runnerId, () => {});
    disposables.push(unsubscribe);
    const { projectId } = insertTodo(s);
    s.db
      .update(project)
      .set({ repoKind: 'github', githubRepo: 'octo/conv', localPath: null })
      .where(eq(project.id, projectId))
      .run();
    const dispatch = await req(s.app, 'POST', '/api/oar/worker-sessions', {
      projectId,
      prompt: 'inspect the project',
      clientMessageId: 'terminal-project-worker-delete',
    });
    expect(dispatch.status).toBe(200);
    const dispatched = (await dispatch.json()) as { workerSessionId: string };
    s.db
      .update(session)
      .set({ status: 'completed', closedAt: Date.now() })
      .where(eq(session.id, dispatched.workerSessionId))
      .run();

    const removed = await req(s.app, 'DELETE', `/api/projects/${projectId}`);
    expect(removed.status).toBe(204);
    expect(
      s.db.select().from(session).where(eq(session.id, dispatched.workerSessionId)).get()
        ?.projectId,
    ).toBeNull();
  });

  test('github to local conversion is blocked by active OAR worker sessions and allowed after they finish', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const { todoId, projectId } = insertTodo(s);
    s.db
      .update(project)
      .set({ repoKind: 'github', githubRepo: 'octo/conv', localPath: null })
      .where(eq(project.id, projectId))
      .run();
    const sessionId = newRecordId();
    insertWorkerSession(s, { id: sessionId, status: 'active', todoId });

    const blocked = await req(s.app, 'PATCH', `/api/projects/${projectId}`, {
      repoKind: 'local',
      localPath: '/tmp/project',
      localMachineId: 'runner',
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.text()).toMatch(/running work/);

    s.db
      .update(session)
      .set({ status: 'completed', closedAt: Date.now() })
      .where(eq(session.id, sessionId))
      .run();
    const allowed = await req(s.app, 'PATCH', `/api/projects/${projectId}`, {
      repoKind: 'local',
      localPath: '/tmp/project',
      localMachineId: 'runner',
    });
    expect(allowed.status).toBe(200);
  });

  // Regression probe for the conversion check-then-act race: the in-flight
  // worker is inserted through `queueMicrotask` while the real `updateProject`
  // is suspended mid-conversion. The microtask lands ahead of the conversion's
  // commit continuation deterministically because every continuation of the
  // conversion is queued behind it. Post-fix the check runs inside the
  // conversion's immediate write transaction, so the worker is visible and the
  // conversion must be refused with the row unchanged.
  //
  // Direction note: only local→github has a fail-on-parent probe (below). Its
  // reachability probe suspends the conversion for a network round-trip AFTER
  // the pre-fix out-of-transaction check, so an insertion in that window is
  // missed pre-fix but caught post-fix. github→local has no such suspension:
  // post-fix the whole post-validation conversion is one synchronous atom, so
  // no interleaving can land between check and commit at all — the race class
  // is structurally closed, and any worker inserted before the commit atom is
  // caught. This test proves that atomicity contract directly: the insertion
  // interleaves inside the conversion (during the server-local validation
  // await) and must still be refused.
  test('github to local conversion is refused when a worker session appears mid-conversion', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const { todoId, projectId } = insertTodo(s);
    s.db
      .update(project)
      .set({ repoKind: 'github', githubRepo: 'octo/conv', localPath: null })
      .where(eq(project.id, projectId))
      .run();
    // A server-local path that exists on disk takes the `validateLocalRepoPath`
    // branch, so target validation suspends for a microtask tick inside
    // `validateLocalProjectTarget`. The queued insertion is then guaranteed to
    // run after validation started but before the conversion's commit
    // continuation — inside the conversion, before the commit atom.
    const localTarget = makeTestTempDir('cairn-s141-conversion-target-');
    tempDirs.push(localTarget);

    const { updateProject } = await import('../src/services/projects/projects.js');
    const promise = updateProject({ db: s.db, box: s.secretBox }, projectId, {
      repoKind: 'local',
      localPath: localTarget,
      localMachineId: 'runner',
    });
    queueMicrotask(() => {
      insertWorkerSession(s, { id: newRecordId(), status: 'active', todoId });
    });
    await expect(promise).rejects.toThrow(/running work/);
    const row = s.db.select().from(project).where(eq(project.id, projectId)).get();
    expect(row?.repoKind).toBe('github');
    expect(row?.githubRepo).toBe('octo/conv');
    expect(row?.localPath).toBeNull();
    expect(row?.localMachineId).toBeNull();
  });

  test('local to github conversion is refused when a worker session appears between check and commit', async () => {
    const githubFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ id: 1, full_name: 'octo/conv' }),
      text: async () => '{"id":1}',
    });
    const s = bootServer({ githubFetch });
    disposables.push(() => s.dispose());
    upsertGithubConnection(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, login: 'octo', accessToken: 'ghp_test', scope: 'repo' },
    );
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const { todoId, projectId } = insertTodo(s);
    s.db
      .update(project)
      .set({ repoKind: 'local', localPath: '/tmp/project' })
      .where(eq(project.id, projectId))
      .run();

    const { updateProject } = await import('../src/services/projects/projects.js');
    const promise = updateProject({ db: s.db, box: s.secretBox, githubFetch }, projectId, {
      repoKind: 'github',
      githubRepo: 'octo/conv',
    });
    queueMicrotask(() => {
      insertWorkerSession(s, { id: newRecordId(), status: 'active', todoId });
    });
    await expect(promise).rejects.toThrow(/running work/);
    const row = s.db.select().from(project).where(eq(project.id, projectId)).get();
    expect(row?.repoKind).toBe('local');
    expect(row?.githubRepo).toBeNull();
    expect(row?.localPath).toBe('/tmp/project');
  });

  test('project kind conversion is blocked by active OAR worker sessions and allowed after they finish', async () => {
    const githubFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ id: 1, full_name: 'octo/conv' }),
      text: async () => '{"id":1}',
    });
    const s = bootServer({ githubFetch });
    disposables.push(() => s.dispose());
    upsertGithubConnection(
      { db: s.db, box: s.secretBox },
      { teamId: s.team.id, login: 'octo', accessToken: 'ghp_test', scope: 'repo' },
    );
    s.db.insert(machine).values({ id: 'runner', teamId: s.team.id, name: 'runner' }).run();
    const { todoId, projectId } = insertTodo(s);
    s.db
      .update(project)
      .set({ repoKind: 'local', localPath: '/tmp/project' })
      .where(eq(project.id, projectId))
      .run();
    const sessionId = newRecordId();
    insertWorkerSession(s, { id: sessionId, status: 'active', todoId });

    const blocked = await req(s.app, 'PATCH', `/api/projects/${projectId}`, {
      repoKind: 'github',
      githubRepo: 'octo/conv',
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.text()).toMatch(/running work/);

    s.db
      .update(session)
      .set({ status: 'completed', closedAt: Date.now() })
      .where(eq(session.id, sessionId))
      .run();
    const allowed = await req(s.app, 'PATCH', `/api/projects/${projectId}`, {
      repoKind: 'github',
      githubRepo: 'octo/conv',
    });
    expect(allowed.status).toBe(200);
  });
});
