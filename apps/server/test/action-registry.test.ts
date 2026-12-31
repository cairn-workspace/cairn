import { type ActionEntry, todoDeleteAction } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import {
  actionJournal,
  actionProposal,
  chief,
  chiefMessage,
  chiefThread,
  project as projectTable,
  team as teamTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { executeAction, oarMeteredDispatchAction } from '../src/runtime/actions/action-registry.js';
import { bootServer, req } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const ownerOnly: ActionEntry = {
  id: 'test.owner-only',
  toolName: 'test_owner_only',
  inputSchema: z.object({ projectId: z.string().min(1) }).strict(),
  outputSchema: z.object({ projectId: z.string() }).strict(),
  scope: 'project',
  class: 'owner-only',
  standingGrant: false,
  inverse: null,
  surfaces: ['app'],
  targetOf: (input) => (input as { projectId: string }).projectId,
};

function world() {
  const s = bootServer();
  s.db.insert(projectTable).values({ id: 'project-a', teamId: s.team.id, name: 'Alpha' }).run();
  return s;
}

function journals(s: ReturnType<typeof world>) {
  return s.db.select().from(actionJournal).all();
}

async function chiefAction(
  s: ReturnType<typeof world>,
  name: string,
  projectId: string,
  more: Record<string, unknown> = {},
) {
  return (await testCoordinatorMcpTool(s, name, {
    projectId,
    sessionId: 'coord-session-action-registry',
  }).invoke({ projectId, ...more })) as { status: string; journalId?: string; output?: unknown };
}

function expectStatus(run: () => void, status: number): void {
  try {
    run();
    expect.fail('expected execute to throw');
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(status);
  }
}

describe('action registry execute', () => {
  test('unknown id or bad input writes nothing', () => {
    const s = world();
    const deps = { db: s.db, reposDir: s.reposDir };
    expectStatus(
      () =>
        executeAction(deps, {
          id: 'project.missing',
          input: { projectId: 'project-a' },
          actor: 'user',
          surface: 'app',
          teamId: s.team.id,
        }),
      400,
    );
    expectStatus(
      () =>
        executeAction(deps, {
          id: 'project.archive',
          input: { projectId: '' },
          actor: 'user',
          surface: 'app',
          teamId: s.team.id,
        }),
      400,
    );
    expect(journals(s)).toEqual([]);
    expect(s.db.select().from(projectTable).get()?.archivedAt ?? null).toBeNull();
    s.dispose();
  });

  test('owner-only id writes nothing', () => {
    const s = world();
    expectStatus(
      () =>
        executeAction(
          { db: s.db, reposDir: s.reposDir },
          {
            id: ownerOnly.id,
            input: { projectId: 'project-a' },
            actor: 'user',
            surface: 'app',
            teamId: s.team.id,
            registry: [ownerOnly],
          },
        ),
      403,
    );
    expect(journals(s)).toEqual([]);
    s.dispose();
  });

  test('missing target or another team writes nothing', () => {
    const s = world();
    s.db.insert(teamTable).values({ id: 'team-other', name: 'Other', createdAt: 0 }).run();
    s.db
      .insert(projectTable)
      .values({ id: 'project-other', teamId: 'team-other', name: 'Elsewhere' })
      .run();
    const deps = { db: s.db, reposDir: s.reposDir };
    for (const projectId of ['missing', 'project-other']) {
      expectStatus(
        () =>
          executeAction(deps, {
            id: 'project.archive',
            input: { projectId },
            actor: 'user',
            surface: 'app',
            teamId: s.team.id,
          }),
        404,
      );
      expectStatus(
        () =>
          executeAction(deps, {
            id: 'project.delete',
            input: { projectId },
            actor: 'user',
            surface: 'app',
            teamId: s.team.id,
          }),
        404,
      );
    }
    expect(journals(s)).toEqual([]);
    expect(
      s.db.select().from(projectTable).where(eq(projectTable.id, 'project-other')).get()?.id,
    ).toBe('project-other');
    s.dispose();
  });

  test('a surface that is not listed writes nothing', () => {
    const s = world();
    expectStatus(
      () =>
        executeAction(
          { db: s.db, reposDir: s.reposDir },
          {
            id: 'project.delete',
            input: { projectId: 'project-a' },
            actor: 'user',
            surface: 'mcp',
            teamId: s.team.id,
          },
        ),
      403,
    );
    expect(journals(s)).toEqual([]);
    expect(s.db.select().from(projectTable).get()?.id).toBe('project-a');
    s.dispose();
  });

  test('user archive, unarchive, and delete journal one row in the same transaction', async () => {
    const s = world();
    const archived = await req(s.app, 'POST', '/api/projects/project-a/archive');
    expect(archived.status).toBe(200);
    expect(((await archived.json()) as { archivedAt: number | null }).archivedAt).toEqual(
      expect.any(Number),
    );
    expect(journals(s)).toHaveLength(1);
    const restored = await req(s.app, 'POST', '/api/projects/project-a/unarchive');
    expect(restored.status).toBe(200);
    expect(((await restored.json()) as { archivedAt: number | null }).archivedAt).toBeNull();
    expect(journals(s).map((row) => row.actionId)).toEqual([
      'project.archive',
      'project.unarchive',
    ]);
    expect((await req(s.app, 'DELETE', '/api/projects/project-a')).status).toBe(204);
    expect(s.db.select().from(projectTable).all()).toEqual([]);
    expect(journals(s).map((row) => row.kind)).toEqual(['run', 'run', 'run']);
    s.dispose();
  });

  test('a journal row has no value, token, secret, or password field', () => {
    const names = getTableConfig(actionJournal).columns.map((column) => column.name);
    for (const forbidden of ['value', 'token', 'secret', 'password']) {
      expect(names).not.toContain(forbidden);
    }
  });

  test('the Coordinator names a project the way the owner does', async () => {
    const s = world();
    const tool = testCoordinatorMcpTool(s, 'archive_project', { sessionId: 'by-name' });
    expect(await tool.invoke({ projectId: 'alpha' })).toMatchObject({
      status: 'executed',
      output: { projectId: 'project-a' },
    });
    await tool.invoke({ projectId: 'Alpha', restore: true });
    expect(s.db.select().from(projectTable).get()?.archivedAt).toBeNull();
    s.db.insert(projectTable).values({ id: 'project-b', teamId: s.team.id, name: 'Alpha' }).run();
    await expect(tool.invoke({ projectId: 'Alpha' })).rejects.toThrow(/project-a, project-b/);
    expect(await tool.invoke({ projectId: 'project-b' })).toMatchObject({ status: 'executed' });
    s.dispose();
  });

  test('coordinator archive and unarchive run through execute and journal the actor', async () => {
    const s = world();
    await expect(chiefAction(s, 'archive_project', 'missing')).rejects.toMatchObject({
      status: 404,
    });
    expect(journals(s)).toEqual([]);
    const archived = await chiefAction(s, 'archive_project', 'project-a');
    expect(archived).toMatchObject({
      status: 'executed',
      output: { projectId: 'project-a' },
    });
    expect(s.db.select().from(projectTable).get()?.archivedAt).toEqual(expect.any(Number));
    const unarchived = await chiefAction(s, 'archive_project', 'project-a', { restore: true });
    expect(unarchived).toMatchObject({
      status: 'executed',
      output: { projectId: 'project-a', archivedAt: null },
    });
    expect(s.db.select().from(projectTable).get()?.archivedAt).toBeNull();
    expect(journals(s).map((row) => [row.actionId, row.actor, row.surface, row.kind])).toEqual([
      ['project.archive', 'coordinator', 'coordinator', 'run'],
      ['project.unarchive', 'coordinator', 'coordinator', 'run'],
    ]);
    s.dispose();
  });
});

describe('proposal binding and approval cards', () => {
  function seedThread(s: ReturnType<typeof world>, threadId = 'thread-bind') {
    s.db
      .insert(chief)
      .values({ id: 'chief-bind', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: 'chief-bind',
        userId: s.user.id,
        teamId: s.team.id,
        title: threadId,
        createdAt: 1,
        updatedAt: 1,
        sessionId: threadId,
        sessionOpenedAt: 1,
      })
      .run();
    return threadId;
  }

  function cardQuestions(s: ReturnType<typeof world>, threadId: string): string[] {
    return s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .flatMap((row) => {
        const parsed = (
          typeof row.content === 'string' ? JSON.parse(row.content) : row.content
        ) as { questions?: { question?: string }[] };
        return (parsed.questions ?? []).map((q) => q.question ?? '');
      });
  }

  test('oarMeteredDispatchAction never allows standing grants', () => {
    expect(oarMeteredDispatchAction.class).toBe('confirm-once');
    expect(oarMeteredDispatchAction.standingGrant).toBe(false);
    expect(
      oarMeteredDispatchAction.targetOf({
        sessionId: 'sess-1',
        runtime: 'claude',
        provider: 'anthropic',
        modelId: 'claude-sonnet',
        prompt: 'continue',
      }),
    ).toBe('sess-1');
  });

  test('todo.delete binds existing todo versions into a proposal card and 404s when any todo is missing', () => {
    const s = world();
    const threadId = seedThread(s);
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-1',
        teamId: s.team.id,
        projectId: 'project-a',
        seqNum: 1,
        title: 'Ship release',
        phase: 'todo',
        phaseAt: 1,
        v: 3,
      })
      .run();
    const todoDeleteTestRegistry: readonly ActionEntry[] = [
      { ...todoDeleteAction, surfaces: ['coordinator'] },
    ];
    expectStatus(
      () =>
        executeAction(
          { db: s.db, reposDir: s.reposDir, locale: 'en' },
          {
            id: 'todo.delete',
            input: { todoIds: ['todo-1'] },
            actor: 'coordinator',
            surface: 'coordinator',
            teamId: s.team.id,
            threadId,
          },
        ),
      403,
    );
    const proposed = executeAction(
      { db: s.db, reposDir: s.reposDir, locale: 'en' },
      {
        id: 'todo.delete',
        input: { todoIds: ['todo-1'] },
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId,
        registry: todoDeleteTestRegistry,
      },
    );
    expect(proposed.status).toBe('pending');
    if (proposed.status !== 'pending') throw new Error('expected pending');
    const row = s.db
      .select()
      .from(actionProposal)
      .where(eq(actionProposal.id, proposed.proposalId))
      .get();
    expect(JSON.parse(row?.inputJson ?? '{}')).toMatchObject({
      todoIds: ['todo-1'],
      versions: { 'todo-1': 3 },
    });
    expect(cardQuestions(s, threadId).join('\n')).toContain('Ship release');
    expectStatus(
      () =>
        executeAction(
          { db: s.db, reposDir: s.reposDir, locale: 'en' },
          {
            id: 'todo.delete',
            input: { todoIds: ['todo-1', 'todo-missing'] },
            actor: 'coordinator',
            surface: 'coordinator',
            teamId: s.team.id,
            threadId,
            registry: todoDeleteTestRegistry,
          },
        ),
      404,
    );
    s.dispose();
  });

  test('project.delete renders a project-specific approval card naming the project', () => {
    const s = world();
    const threadId = seedThread(s);
    const proposed = executeAction(
      { db: s.db, reposDir: s.reposDir, locale: 'en' },
      {
        id: 'project.delete',
        input: { projectId: 'project-a' },
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId,
      },
    );
    expect(proposed.status).toBe('pending');
    const questions = cardQuestions(s, threadId).join('\n');
    expect(questions).toContain('Alpha');
    expect(questions).not.toContain('project.delete');
    s.dispose();
  });

  test('outbound connector actions order, format, filter, and scope-check proposal cards', () => {
    const s = world();
    const threadId = seedThread(s);
    const teamConnector: ActionEntry = {
      id: 'connector.gmail.send',
      inputSchema: z.unknown(),
      outputSchema: z.object({ authorized: z.literal(true) }).strict(),
      scope: 'team',
      class: 'submit',
      standingGrant: false,
      inverse: null,
      surfaces: ['coordinator'],
      targetOf: () => 'gmail:outbound',
    };
    const projectExternal: ActionEntry = {
      id: 'external.deploy',
      inputSchema: z.object({ projectId: z.string().min(1) }).strict(),
      outputSchema: z.object({ authorized: z.literal(true) }).strict(),
      scope: 'project',
      class: 'submit',
      standingGrant: false,
      inverse: null,
      surfaces: ['coordinator'],
      targetOf: (input) => (input as { projectId: string }).projectId,
    };
    const longSubject = 'S'.repeat(85);
    const proposed = executeAction(
      { db: s.db, reposDir: s.reposDir, locale: 'en' },
      {
        id: teamConnector.id,
        input: {
          custom_count: 42,
          empty_str: '',
          null_val: null,
          undef_val: undefined,
          body: 'line 1\u0007ok\nline 2',
          subject: longSubject,
          to: 'alice@example.com',
        },
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId,
        registry: [teamConnector, projectExternal],
      },
    );
    expect(proposed.status).toBe('pending');
    const question = cardQuestions(s, threadId).join('\n');
    expect(question).toContain('To: alice@example.com');
    expect(question).not.toContain('"alice@example.com"');
    expect(question).toContain(`  ${longSubject}`);
    expect(question).toContain('  line 1 ok\n  line 2');
    expect(question).not.toContain('> ');
    expect(question).toContain('custom_count: 42');
    expect(question).not.toContain('empty_str');
    expect(question).not.toContain('null_val');
    expect(question).not.toContain('undef_val');
    expect(question.indexOf('alice@example.com')).toBeLessThan(question.indexOf(longSubject));
    expect(question.indexOf(longSubject)).toBeLessThan(question.indexOf('line 1 ok'));
    expect(question.indexOf('line 1 ok')).toBeLessThan(question.indexOf('custom_count'));
    expectStatus(
      () =>
        executeAction(
          { db: s.db, reposDir: s.reposDir, locale: 'en' },
          {
            id: projectExternal.id,
            input: { projectId: 'missing-project' },
            actor: 'coordinator',
            surface: 'coordinator',
            teamId: s.team.id,
            threadId,
            registry: [teamConnector, projectExternal],
          },
        ),
      404,
    );
    s.dispose();
  });
});

describe('removed unused action routes', () => {
  test('GET/POST /api/actions/* routes return 404', async () => {
    const s = world();
    expect((await req(s.app, 'GET', '/api/actions/journal')).status).toBe(404);
    expect((await req(s.app, 'GET', '/api/actions/proposals')).status).toBe(404);
    expect((await req(s.app, 'POST', '/api/actions/journal/j1/undo')).status).toBe(404);
    expect(
      (await req(s.app, 'POST', '/api/actions/proposals/p1/answer', { decision: 'refuse' })).status,
    ).toBe(404);
    s.dispose();
  });
});
