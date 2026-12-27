import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { MEMORY_INDEX_TITLE, todoRecordSchema } from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, test } from 'vitest';
import { openDbWithHandle, registerStepWriterGeneration } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import {
  agentMemory,
  build as buildTable,
  chief,
  chiefThread,
  mcpConnector,
  memoryEdit,
  memoryEditReceipt,
  memoryFtsMeta,
  plan as planTable,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { repoDirFor } from '../src/services/projects/git.js';
import { deleteProject } from '../src/services/projects/projects.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

async function expectErrorShape(res: Response, status: number): Promise<void> {
  expect(res.status).toBe(status);
  const body = (await res.json()) as Record<string, unknown>;
  expect(Object.keys(body)).toEqual(['error']);
}

describe('DELETE /api/projects/{id} (#189)', () => {
  test('unknown id -> 404 {error}; deleting again after deletion -> 404', async () => {
    const s = bootServer();
    await expectErrorShape(await req(s.app, 'DELETE', '/api/projects/nope'), 404);
    const projectId = await postProject(s.app);
    expect((await req(s.app, 'DELETE', `/api/projects/${projectId}`)).status).toBe(204);
    await expectErrorShape(await req(s.app, 'DELETE', `/api/projects/${projectId}`), 404);
    s.dispose();
  });

  test('an empty project (no repo bound) -> 204, gone from the list immediately', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app);
    expect((await req(s.app, 'DELETE', `/api/projects/${projectId}`)).status).toBe(204);
    const list = (await (
      await req(s.app, 'GET', `/api/projects?teamId=${s.team.id}`)
    ).json()) as unknown[];
    expect(list).toHaveLength(0);
    await expectErrorShape(await req(s.app, 'GET', `/api/projects/${projectId}/todos`), 404);
    s.dispose();
  });

  test('cascade: todo/build/plan/schedule rows cleared; watch detached; memories kept with project set to null', async () => {
    const s = bootServer();
    insertMachine(s);
    const projectId = await postProject(s.app);
    const todoDoc = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: 'a', spec: '' })
      ).json(),
    );
    const buildId = 'build-del-1';
    s.db
      .insert(buildTable)
      .values({
        id: buildId,
        todoId: todoDoc.id,
        withPlan: true,
        triggerSource: 'user',
        createdAt: Date.now(),
      })
      .run();
    s.db
      .update(todoTable)
      .set({ latestBuildId: buildId })
      .where(eq(todoTable.id, todoDoc.id))
      .run();
    s.db
      .insert(planTable)
      .values({
        id: 'plan-del-1',
        buildId: buildId,
        version: 1,
        content: '# p',
        createdAt: Date.now(),
      })
      .run();
    const sched = await req(s.app, 'POST', '/api/schedules', {
      todoId: todoDoc.id,
      kind: 'daily',
      at: Date.now(),
      tz: 'UTC',
    });
    expect(sched.status).toBe(201);
    s.db
      .insert(chief)
      .values({
        id: `chief-${s.user.id}-${s.team.id}`,
        userId: s.user.id,
        teamId: s.team.id,
        createdAt: Date.now(),
        watches: [
          {
            todoId: todoDoc.id,
            projectId,
            seqNum: todoDoc.seqNum,
            title: todoDoc.title,
            projectName: 'demo',
            phase: 'queued',
            reason: 'Dispatched by the chief: report back when it parks at a gate or settles.',
            createdAt: Date.now(),
            threadId: 'chief-00000000-0000-7000-8000-000000000000',
            threadTitle: 't',
          },
        ],
      })
      .run();
    s.db
      .insert(agentMemory)
      .values({
        id: 'mem-del-1',
        agentId: 'agent-x',
        teamId: s.team.id,
        title: 'm',
        content: 'c',
        projectId,
        sourceTodoId: todoDoc.id,
        sourceBuildId: buildId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();

    expect((await req(s.app, 'DELETE', `/api/projects/${projectId}`)).status).toBe(204);

    expect(
      (await (await req(s.app, 'GET', `/api/todos?teamId=${s.team.id}`)).json()) as unknown[],
    ).toHaveLength(0);
    await expectErrorShape(await req(s.app, 'GET', `/api/todos/${todoDoc.id}`), 404);
    await expectErrorShape(await req(s.app, 'GET', `/api/builds/${buildId}`), 404);
    await expectErrorShape(await req(s.app, 'GET', `/api/builds/${buildId}/steps`), 404);
    expect(
      (await (await req(s.app, 'GET', `/api/schedules?team=${s.team.id}`)).json()) as unknown[],
    ).toHaveLength(0);
    expect(s.db.select().from(todoTable).all()).toHaveLength(0);
    expect(s.db.select().from(buildTable).all()).toHaveLength(0);
    expect(s.db.select().from(planTable).all()).toHaveLength(0);
    expect(s.db.select().from(projectTable).all()).toHaveLength(0);
    const chiefRow = s.db.select().from(chief).all()[0];
    expect(chiefRow?.watches).toHaveLength(0);
    const mem = s.db
      .select()
      .from(agentMemory)
      .all()
      .filter((row) => row.invalidAt === null);
    expect(mem).toHaveLength(1);
    expect(mem[0]?.projectId).toBeNull();
    expect(mem[0]?.title).toBe(MEMORY_INDEX_TITLE);
    s.dispose();
  });

  test('hosted shape: deleting a legacy project clears its bare repo directory', async () => {
    const s = bootServer();
    s.db
      .insert(projectTable)
      .values({
        id: 'legacy-hosted',
        name: 'Hosted Repo',
        teamId: s.team.id,
        repoKind: 'hosted',
        repoName: 'hosted-repo',
      })
      .run();
    const dir = repoDirFor(s.reposDir, s.team.id, 'hosted-repo');
    mkdirSync(dir, { recursive: true });
    expect(existsSync(dir)).toBe(true);

    expect((await req(s.app, 'DELETE', '/api/projects/legacy-hosted')).status).toBe(204);
    expect(existsSync(dir)).toBe(false);
    s.dispose();
  });

  test('a project of another team -> 404 {error}, still present with its tasks', async () => {
    const s = bootServer();
    s.db.insert(teamTable).values({ id: 'team-other', name: 'Other', createdAt: 0 }).run();
    s.db
      .insert(projectTable)
      .values({ id: 'project-other', teamId: 'team-other', name: 'Elsewhere' })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-other',
        teamId: 'team-other',
        projectId: 'project-other',
        title: 'Keep me',
        spec: 'spec',
        phase: 'todo',
        phaseAt: Date.now(),
        seqNum: 1,
      })
      .run();

    await expectErrorShape(await req(s.app, 'DELETE', '/api/projects/project-other'), 404);
    expect(
      s.db.select().from(projectTable).where(eq(projectTable.id, 'project-other')).all(),
    ).toHaveLength(1);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, 'todo-other')).all()).toHaveLength(
      1,
    );
    s.dispose();
  });

  test('a project of the caller team is deleted even when another team exists', async () => {
    const s = bootServer();
    s.db.insert(teamTable).values({ id: 'team-other', name: 'Other', createdAt: 0 }).run();
    s.db
      .insert(projectTable)
      .values({ id: 'project-other', teamId: 'team-other', name: 'Elsewhere' })
      .run();
    const projectId = await postProject(s.app);

    expect((await req(s.app, 'DELETE', `/api/projects/${projectId}`)).status).toBe(204);
    expect(
      s.db
        .select()
        .from(projectTable)
        .all()
        .map((row) => row.id),
    ).toEqual(['project-other']);
    s.dispose();
  });

  test('isolation: deleting A does not hurt B (the neighboring project todos in the same team survive)', async () => {
    const s = bootServer();
    const a = await postProject(s.app, 'a');
    const b = await postProject(s.app, 'b');
    const todoB = todoRecordSchema.parse(
      await (
        await req(s.app, 'POST', `/api/projects/${b}/todos`, { title: 'b-todo', spec: '' })
      ).json(),
    );
    await req(s.app, 'POST', `/api/projects/${a}/todos`, { title: 'a-todo', spec: '' });

    expect((await req(s.app, 'DELETE', `/api/projects/${a}`)).status).toBe(204);

    const projects = (await (
      await req(s.app, 'GET', `/api/projects?teamId=${s.team.id}`)
    ).json()) as { id: string }[];
    expect(projects.map((p) => p.id)).toEqual([b]);
    const todos = (await (await req(s.app, 'GET', `/api/todos?teamId=${s.team.id}`)).json()) as {
      id: string;
    }[];
    expect(todos.map((t) => t.id)).toEqual([todoB.id]);
    s.dispose();
  });
});

const runningCases = [
  [
    'chief-thread',
    'update chief_thread set activeRun = \'{"phase":"chief"}\' where id = \'thread\'',
  ],
  [
    'autonomous-merge',
    "insert into autonomous_merge_admission (buildId, teamId, state, createdAt) values ('build', :team, 'pending', 1)",
  ],
] as const;

async function runningWorld() {
  const s = bootServer();
  const projectId = await postProject(s.app, 'running');
  insertMachine(s, { name: 'guard' });
  s.db.run(sql`update machine set id = 'machine'`);
  s.db
    .insert(todoTable)
    .values({ id: 'todo', teamId: s.team.id, projectId, title: 'task', phaseAt: 1, seqNum: 1 })
    .run();
  s.db
    .insert(buildTable)
    .values({ id: 'build', todoId: 'todo', withPlan: false, triggerSource: 'user', createdAt: 1 })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: 'thread',
      chiefId: 'chief',
      userId: s.user.id,
      teamId: s.team.id,
      projectId,
      title: 'thread',
      createdAt: 1,
      updatedAt: 1,
      sessionId: 'session',
      sessionOpenedAt: 1,
    })
    .run();
  return { s, projectId };
}

describe('project deletion running guard', () => {
  test.each(runningCases)(
    '%s independently blocks deletion without stopping work',
    async (kind, statement) => {
      const { s, projectId } = await runningWorld();
      s.db.run(sql.raw(statement.replaceAll(':team', `'${s.team.id}'`)));
      const res = await req(s.app, 'DELETE', `/api/projects/${projectId}`);
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string; reason: string };
      expect(body.reason).toBe('project-running');
      s.db.run(sql`update project set archivedAt = 1 where id = ${projectId}`);
      expect((await req(s.app, 'DELETE', `/api/projects/${projectId}`)).status).toBe(409);
      expect(body.error).toContain(kind.split(' ')[0]);
      expect(body.error).toContain(kind.split(' ')[1] ?? '');
      expect(s.db.select().from(projectTable).all()).toHaveLength(1);
      const other = await postProject(s.app, 'unrelated');
      expect((await req(s.app, 'DELETE', `/api/projects/${other}`)).status).toBe(204);
      const terminal =
        kind === 'chief-thread'
          ? 'update chief_thread set activeRun = null'
          : "update autonomous_merge_admission set state = 'merged'";
      s.db.run(sql.raw(terminal));
      expect((await req(s.app, 'DELETE', `/api/projects/${projectId}`)).status).toBe(204);
      s.dispose();
    },
  );

  test('settled work allows deletion; response lists multiple blockers', async () => {
    const { s, projectId } = await runningWorld();
    for (const [, statement] of runningCases) {
      s.db.run(sql.raw(statement.replaceAll(':team', `'${s.team.id}'`)));
    }
    const res = await req(s.app, 'DELETE', `/api/projects/${projectId}`);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('chief-thread thread');
    expect(body.error).toContain('autonomous-merge build pending');
    s.db.update(chiefThread).set({ activeRun: null }).run();
    s.db.run(sql`update autonomous_merge_admission set state = 'merged'`);
    expect(deleteProject(s, projectId)).toBe(true);
    s.dispose();
  });

  test('allows deleting a project with disposed worker sessions on an online machine while blocking active siblings (#7517)', async () => {
    const s = bootServer();
    try {
      const machineId = insertMachine(s, { name: 'online-worker-host' });
      s.db.run(sql`update machine set online = 1 where id = ${machineId}`);
      const disposedProjectId = await postProject(s.app, 'disposed-project');
      const activeProjectId = await postProject(s.app, 'active-project');
      const now = Date.now();

      s.db
        .insert(todoTable)
        .values([
          {
            id: 'todo-disposed',
            teamId: s.team.id,
            projectId: disposedProjectId,
            title: 'finished task',
            phase: 'done',
            phaseAt: now,
            seqNum: 1,
            latestBuildId: 'ses-disposed-via-todo',
          },
          {
            id: 'todo-active',
            teamId: s.team.id,
            projectId: activeProjectId,
            title: 'running task',
            phase: 'building',
            phaseAt: now,
            seqNum: 1,
            latestBuildId: 'ses-active-via-todo',
          },
        ])
        .run();

      s.db
        .insert(sessionTable)
        .values([
          {
            id: 'ses-disposed-via-todo',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            machineId,
            projectId: null,
            status: 'disposed',
            epochCursors: {},
            createdAt: now,
            updatedAt: now,
            closedAt: now,
          },
          {
            id: 'ses-disposed-direct',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            machineId,
            projectId: disposedProjectId,
            status: 'disposed',
            epochCursors: {},
            createdAt: now,
            updatedAt: now,
            closedAt: now,
          },
          {
            id: 'ses-active-via-todo',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            machineId,
            projectId: null,
            status: 'active',
            epochCursors: {},
            createdAt: now,
            updatedAt: now,
          },
        ])
        .run();

      const delDisposed = await req(s.app, 'DELETE', `/api/projects/${disposedProjectId}`);
      expect(delDisposed.status).toBe(204);

      const delActive = await req(s.app, 'DELETE', `/api/projects/${activeProjectId}`);
      expect(delActive.status).toBe(409);
      const body = (await delActive.json()) as { error: string; reason: string };
      expect(body.reason).toBe('project-running');
      expect(body.error).toContain('oar-session ses-active-via-todo active');
      expect(
        s.db.select().from(projectTable).where(eq(projectTable.id, activeProjectId)).all(),
      ).toHaveLength(1);
    } finally {
      s.dispose();
    }
  });

  test('holds a write lock from the first project read through deletion', async () => {
    const scratch = bootServer();
    const file = join(scratch.reposDir, 'guard.db');
    const opened = openDbWithHandle(file);
    const writer = new Database(file, { timeout: 0 });
    const reader = new Database(file);
    registerStepWriterGeneration(reader);
    let attempts = 0;
    let checking = false;
    const db = drizzle(reader, {
      schema,
      logger: {
        logQuery(query) {
          if (!checking || !/^(select|delete)/.test(query) || !query.includes('from "project"'))
            return;
          attempts++;
          expect(() => writer.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
        },
      },
    });
    const s = bootServer({ db });
    const projectId = 'lock-project';
    db.insert(projectTable).values({ id: projectId, teamId: s.team.id, name: 'lock' }).run();
    attempts = 0;
    checking = true;
    try {
      expect(deleteProject(s, projectId)).toBe(true);
      expect(attempts).toBe(2);
      writer.exec('BEGIN IMMEDIATE; ROLLBACK');
    } finally {
      if (writer.inTransaction) writer.exec('ROLLBACK');
      reader.close();
      writer.close();
      opened.close();
      s.dispose();
      scratch.dispose();
    }
  });

  test('cascade removes memory_edit and memory_fts_meta without touching team/sibling rows, and keeps every MCP server (#5502)', async () => {
    const s = bootServer();
    try {
      const doomedId = await postProject(s.app, 'Doomed Project');
      const siblingId = await postProject(s.app, 'Sibling Project');

      for (const slug of ['global-slug', 'sibling-slug']) {
        const created = await req(s.app, 'POST', `/api/teams/${s.team.id}/mcp-connectors`, {
          kind: 'stdio',
          slug,
          label: slug,
          command: 'npx',
          args: ['-y', 'demo'],
        });
        expect(created.status).toBe(201);
      }

      const now = Date.now();
      s.db
        .insert(memoryEdit)
        .values([
          {
            id: 'medit-doomed',
            teamId: s.team.id,
            userId: s.user.id,
            chiefId: 'chief-1',
            threadId: 'thread-1',
            instruction: 'update doomed',
            projectId: doomedId,
            status: 'done',
            createdAt: now,
            updatedAt: now,
          },
          {
            id: 'medit-team',
            teamId: s.team.id,
            userId: s.user.id,
            chiefId: 'chief-1',
            threadId: 'thread-1',
            instruction: 'update team',
            projectId: null,
            status: 'done',
            createdAt: now,
            updatedAt: now,
          },
          {
            id: 'medit-sibling',
            teamId: s.team.id,
            userId: s.user.id,
            chiefId: 'chief-1',
            threadId: 'thread-1',
            instruction: 'update sibling',
            projectId: siblingId,
            status: 'done',
            createdAt: now,
            updatedAt: now,
          },
        ])
        .run();

      s.db
        .insert(memoryEditReceipt)
        .values({
          id: 'mrec-doomed',
          editId: 'medit-doomed',
          callId: 'call-1',
          tool: 'memory_write',
          summary: 'wrote',
          result: 'ok',
          createdAt: now,
        })
        .run();

      s.db
        .insert(memoryFtsMeta)
        .values([
          {
            docKey: `project:${doomedId}:MEMORY.md`,
            teamId: s.team.id,
            projectId: doomedId,
            scope: 'project',
            relPath: 'MEMORY.md',
            sha256: 'abc',
            mtimeMs: now,
            size: 10,
            updatedAt: now,
          },
          {
            docKey: `team:${s.team.id}:MEMORY.md`,
            teamId: s.team.id,
            projectId: null,
            scope: 'team',
            relPath: 'MEMORY.md',
            sha256: 'def',
            mtimeMs: now,
            size: 10,
            updatedAt: now,
          },
          {
            docKey: `project:${siblingId}:MEMORY.md`,
            teamId: s.team.id,
            projectId: siblingId,
            scope: 'project',
            relPath: 'MEMORY.md',
            sha256: 'ghi',
            mtimeMs: now,
            size: 10,
            updatedAt: now,
          },
        ])
        .run();

      expect((await req(s.app, 'DELETE', `/api/projects/${doomedId}`)).status).toBe(204);

      const remainingConnectors = s.db.select({ slug: mcpConnector.slug }).from(mcpConnector).all();
      expect(remainingConnectors.map((c) => c.slug).sort()).toEqual([
        'global-slug',
        'sibling-slug',
      ]);

      const remainingEdits = s.db.select({ id: memoryEdit.id }).from(memoryEdit).all();
      expect(remainingEdits.map((e) => e.id).sort()).toEqual(['medit-sibling', 'medit-team']);
      expect(
        s.db
          .select({ id: memoryEditReceipt.id })
          .from(memoryEditReceipt)
          .where(eq(memoryEditReceipt.editId, 'medit-doomed'))
          .all(),
      ).toHaveLength(0);

      const remainingFtsMeta = s.db
        .select({ docKey: memoryFtsMeta.docKey })
        .from(memoryFtsMeta)
        .all();
      expect(remainingFtsMeta.map((m) => m.docKey).sort()).toEqual([
        `project:${siblingId}:MEMORY.md`,
        `team:${s.team.id}:MEMORY.md`,
      ]);
    } finally {
      s.dispose();
    }
  });
});
