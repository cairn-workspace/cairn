import { beforeEach, describe, expect, test } from 'vitest';
import {
  agentMemory,
  build as buildTable,
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  message as messageTable,
  project as projectTable,
  team as teamTable,
  todo as todoTable,
  tokenUsage,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { getChiefEnvelope } from '../src/services/chief.js';
import { executeWorkerMemoryTool } from '../src/services/chief-tools.js';
import {
  DEFAULT_CONTEXT_WINDOW,
  setCoordinatorInServer,
} from '../src/services/coordinator-context.js';
import { projectRepoRef, toProjectRecord } from '../src/services/git.js';
import { AGENT_ID, H, registerChiefHarness, relay } from './chief-harness.js';

registerChiefHarness();

const TEAM_B = 'team-b-1470';
const PROJ_B = 'proj-b-1470';
const TASK_B = 'todo-b-1470';
const BUILD_B = 'build-b-1470';
const THREAD_B = 'chief-b-1470';
const MISSING = 'missing-1470';
const CROSS = 'todo-cross-1470';
const OWN_TASK = 'todo-own-1470';
const OWN_BUILD = 'build-own-1470';

function insertTodo(id: string, teamId: string, projectId: string, seqNum: number): void {
  H.s.db
    .insert(todoTable)
    .values({ id, teamId, projectId, title: id, spec: '', phase: 'todo', phaseAt: nowMs(), seqNum })
    .run();
}

function insertBuild(id: string, todoId: string): void {
  H.s.db
    .insert(buildTable)
    .values({ id, todoId, withPlan: false, triggerSource: 'user', createdAt: nowMs() })
    .run();
}

function insertUsage(buildId: string, input: number): void {
  H.s.db.insert(tokenUsage).values({ buildId, model: 'stub/m', input }).run();
}

beforeEach(() => {
  const now = nowMs();
  H.s.db.insert(teamTable).values({ id: TEAM_B, name: 'B', createdAt: now }).run();
  H.s.db
    .insert(projectTable)
    .values({ id: PROJ_B, name: 'beta', teamId: TEAM_B, repoKind: 'github', githubRepo: 'b/beta' })
    .run();
  insertTodo(TASK_B, TEAM_B, PROJ_B, 1);
  insertTodo(CROSS, H.teamId, PROJ_B, 900);
  insertTodo(OWN_TASK, H.teamId, H.projectId, 901);
  insertBuild(BUILD_B, TASK_B);
  insertBuild(OWN_BUILD, OWN_TASK);
  H.s.db
    .insert(messageTable)
    .values({
      id: 'msg-b',
      conversationId: BUILD_B,
      role: 'user',
      content: '他队对话',
      createdAt: now,
    })
    .run();
  H.s.db
    .insert(messageTable)
    .values({
      id: 'msg-a',
      conversationId: OWN_BUILD,
      role: 'user',
      content: '本队对话',
      createdAt: now,
    })
    .run();
  H.s.db
    .insert(chiefThread)
    .values({
      id: THREAD_B,
      chiefId: `chief-u-${TEAM_B}`,
      userId: H.userId,
      teamId: TEAM_B,
      title: '他队 chief',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
  H.s.db
    .insert(chiefMessage)
    .values({
      id: 'cmsg-b',
      threadId: THREAD_B,
      role: 'user',
      content: '他队 chief 对话',
      createdAt: now,
    })
    .run();
  H.s.db
    .insert(chiefMessage)
    .values({
      id: 'cmsg-a',
      threadId: H.threadId,
      role: 'user',
      content: '本队 chief 对话',
      createdAt: now,
    })
    .run();
  insertUsage(OWN_BUILD, 1);
  insertUsage(H.threadId, 2);
  insertUsage(BUILD_B, 100);
  insertUsage(THREAD_B, 200);
});

async function rejection(p: Promise<unknown>): Promise<HttpError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpError);
  return err as HttpError;
}

function memoryCount(): number {
  return H.s.db.select().from(agentMemory).all().length;
}

describe('#1470 chief usage: only own-team builds and own-team chief turns are returned', () => {
  test('U4 full listing: no other-team builds / other-team chief turns', async () => {
    const body = (await relay('usage', {})) as { usage: { buildId: string }[]; routes: unknown[] };
    expect(body.usage.map((r) => r.buildId).sort()).toEqual([OWN_BUILD, H.threadId].sort());
    expect(Array.isArray(body.routes)).toBe(true);
  });

  test('U4 by buildId: another team build returns [], an own-team build returns as usual', async () => {
    expect(await relay('usage', { buildId: BUILD_B })).toEqual({ usage: [], routes: [] });
    expect(await relay('usage', { buildId: THREAD_B })).toEqual({ usage: [], routes: [] });
    const own = (await relay('usage', { buildId: OWN_BUILD })) as {
      usage: { input: number }[];
      routes: unknown[];
    };
    expect(own.usage.map((r) => r.input)).toEqual([1]);
    expect(own.routes).toEqual([]);
  });
});

describe('#1470 the chief envelope context.tokens: only this chief own threads are counted', () => {
  test('U9 another team chief turns do not enter the reading', () => {
    setCoordinatorInServer(true);
    H.s.db
      .insert(chiefTurnUsage)
      .values({
        stepId: 'step-own-1470',
        threadId: H.threadId,
        model: 'stub/m',
        input: 1,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        contextTokens: 2,
        createdAt: 1,
      })
      .run();
    H.s.db
      .insert(chiefTurnUsage)
      .values({
        stepId: 'step-other-1470',
        threadId: THREAD_B,
        model: 'stub/m',
        input: 1,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        contextTokens: 200,
        createdAt: 999,
      })
      .run();
    const svc = { db: H.s.db, hub: H.s.hub, machineHub: H.s.machineHub, user: H.s.user };
    expect(getChiefEnvelope(svc, H.teamId, H.threadId).context).toMatchObject({
      tokens: 2,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
    });
    setCoordinatorInServer(false);
  });
});

describe('memory document scopes are team checked and provenance cannot be overridden', () => {
  test.each([PROJ_B, MISSING])(
    'foreign or missing scope %s returns 404 with no write',
    async (scope) => {
      const before = memoryCount();
      const err = await rejection(relay('save_memory', { scope, file: 't', content: 'c' }));
      expect(err.status).toBe(404);
      expect(memoryCount()).toBe(before);
    },
  );
  test('worker cannot inject arbitrary provenance', async () => {
    const err = await rejection(
      executeWorkerMemoryTool(
        H.s.db,
        {
          teamId: H.teamId,
          agentId: AGENT_ID,
          sourceName: null,
          todoId: OWN_TASK,
          projectId: H.projectId,
          buildId: OWN_BUILD,
          attachmentsDir: H.s.attachmentsDir,
        },
        'save_memory',
        { scope: H.projectId, file: 't', content: 'c', sourceTodoId: TASK_B },
      ),
    );
    expect(err.status).toBe(400);
  });
});

describe('#1470 clone URL: legacy githubRepo goes through the same githubRepoOfProject gate', () => {
  function githubRow(githubRepo: string) {
    return {
      id: `proj-${newUuidv7()}`,
      name: 'g',
      teamId: H.teamId,
      description: null,
      repoKind: 'github' as const,
      repoName: null,
      githubRepo,
      localPath: null,
    };
  }

  test.each(['../user', 'a/..', 'no-slash'])('U6 %s: no clone URL, no repo binding', (value) => {
    const row = githubRow(value) as Parameters<typeof projectRepoRef>[0] & object;
    expect(projectRepoRef(row, 'http://h')).toBeNull();
    expect(toProjectRecord(row, 'http://h').cloneUrl).toBeUndefined();
    expect(toProjectRecord(row, 'http://h').githubRepo).toBe(value);
  });

  test('U7 a legal owner/repo: the clone URL', () => {
    const row = githubRow('octo/alpha') as Parameters<typeof projectRepoRef>[0] & object;
    expect(projectRepoRef(row, 'http://h')).toEqual({
      kind: 'github',
      cloneUrl: 'https://github.com/octo/alpha.git',
    });
    expect(toProjectRecord(row, 'http://h').cloneUrl).toBe('https://github.com/octo/alpha.git');
  });
});
