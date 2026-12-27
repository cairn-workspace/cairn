import { rm } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  build as buildTable,
  chiefMessage,
  chief as chiefTable,
  chiefThread,
  coordinatorInput,
  routingRule,
  todo as todoTable,
} from '../src/db/schema.js';
import type { FetchLike } from '../src/lib/github.js';
import { newUuidv7, nowMs } from '../src/lib/ids.js';
import { rewatchCreatingThread } from '../src/services/coordinator/service.js';
import { upsertGithubConnection } from '../src/services/integrations/github-connection.js';
import { createTodo, getTodo } from '../src/services/tasks/todos.js';
import {
  bootServer,
  insertMachine,
  postProject,
  req,
  seedRoute,
  type TestServer,
} from './helpers.js';

const AGENT_ID = 'agent-orch-1';
const REPO = 'octo/alpha';

let s: TestServer;
let teamId: string;
let userId: string;
let chiefId: string;
let threadId: string;
let projectId: string;
let ghFetch: FetchLike;
let throttleHome: string;

beforeAll(async () => {
  throttleHome = makeTestTempDir('orchestration-source-');
  vi.stubEnv('CAIRN_HOME', throttleHome);
  vi.stubEnv('CAIRN_GITHUB_CREATE_MIN_INTERVAL_MS', '0');
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(throttleHome, { recursive: true, force: true });
});

function seedCoordinator(): void {
  seedRoute(s, 'coordinator', { id: AGENT_ID, provider: 'stub-gw', modelId: 'stub-model' });
}

function seedChiefThread(): void {
  const now = nowMs();
  s.db
    .insert(chiefTable)
    .values({
      id: chiefId,
      userId,
      teamId,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId,
      teamId,
      title: '开始任务编排回合',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
}

interface TodoWire {
  id: string;
  sourceKind: string | null;
  sourceRef: string | null;
  createdBy: string | null;
  ownerId: string | null;
  sourceBuildId: string | null;
}

beforeEach(async () => {
  ghFetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const status = method === 'POST' ? 201 : 200;
    const body: unknown =
      method === 'POST' && url.includes('/issues')
        ? { number: 5, title: 'x', state: 'open', labels: [] }
        : {};
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  s = bootServer({ githubFetch: ghFetch });
  insertMachine(s);
  teamId = s.team.id;
  userId = s.user.id;
  chiefId = `chief-${userId}-${teamId}`;
  threadId = `chief-${newUuidv7()}`;
  projectId = await postProject(s.app, 'demo');
  seedCoordinator();
  seedChiefThread();
});

describe('A storage surface: create_todo orchestration source (#640 / r14 §5.3)', () => {
  test('A2c github-issue-self todos created by a Coordinator thread remain traceable for rewatchCreatingThread and thread_pull_requests', async () => {
    upsertGithubConnection(
      { db: s.db, box: s.secretBox },
      { teamId, login: 'octo', accessToken: 'ghp_orch_token', scope: 'repo' },
    );
    const res = await req(s.app, 'POST', '/api/projects', {
      name: 'gh-trace',
      kind: 'github',
      githubRepo: REPO,
    });
    expect(res.status).toBe(201);
    const ghProject = ((await res.json()) as { id: string }).id;
    const created = createTodo(s.svc, {
      teamId,
      projectId: ghProject,
      title: '修复自开发着陆',
      spec: '修复自开发着陆',
      createdBy: AGENT_ID,
      ownerId: userId,
      sourceKind: 'github-issue-self',
      sourceRef: `github:${REPO}#5`,
      request: {
        segments: [
          {
            source: { kind: 'chat', threadId, messageId: 'msg-legacy-self', span: 'whole' },
            author: 'owner',
            sourceRef: null,
            text: '修复自开发着陆',
          },
        ],
        siblings: [],
        difficulty: null,
        titleSource: 'owner',
        titleSourceRef: null,
      },
    });
    s.db.update(chiefTable).set({ watches: [] }).where(eq(chiefTable.id, chiefId)).run();
    const record = getTodo(s.svc, created.id);
    expect(record?.sourceRef).toBe(`github:${REPO}#5`);
    rewatchCreatingThread(
      { db: s.db, hub: s.hub, machineHub: s.machineHub, user: s.user },
      record!,
    );
    const watches = s.db.select().from(chiefTable).where(eq(chiefTable.id, chiefId)).get()?.watches;
    expect(watches?.map((w) => [w.todoId, w.threadId])).toEqual([[created.id, threadId]]);
  });

  test('A4 user REST POST todos -> no orchestration source stored', async () => {
    const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: '人手建卡',
      spec: 's',
    });
    expect(res.status).toBe(201);
    const record = (await res.json()) as TodoWire;
    expect(record.sourceKind).toBeNull();
    expect(record.sourceRef).toBeNull();
  });
});

describe('D entry surface: POST /todos/:id/orchestrate is the single start-task exit (r14 §5.7)', () => {
  async function makeTodo(spec = '把登录页改成邮箱登录'): Promise<string> {
    const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: '', spec });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  test('D1 todo phase -> 201: a new chief thread + synthetic orchestration request + the chief step queued', async () => {
    const todoId = await makeTodo();
    const res = await req(s.app, 'POST', `/api/todos/${todoId}/orchestrate`);
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      thread: { id: string };
      message: { id: string; content: string; origin?: string };
    };
    expect(body.thread.id.startsWith('chief-')).toBe(true);
    expect(body.message.origin).toBe('synthetic');
    expect(body.message.content).toContain('> 把登录页改成邮箱登录');
    expect(body.message.content).toContain(`(todo:${todoId})`);
    const storedMsg = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, body.message.id))
      .get();
    expect(storedMsg?.origin).toBe('synthetic');
    const steps = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, body.thread.id))
      .all();
    expect(steps).toHaveLength(1);
    expect(steps[0]!.kind).toBe('initial');
    expect(steps[0]!.state).toBe('pending');
    const builds = s.db.select().from(buildTable).all();
    expect(builds).toHaveLength(0);
    const row = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
    expect(row?.phase).toBe('todo');
  });

  test('D3 failed phase -> 201, the message carries re-orchestration context', async () => {
    const todoId = await makeTodo();
    s.db.update(todoTable).set({ phase: 'failed' }).where(eq(todoTable.id, todoId)).run();
    const res = await req(s.app, 'POST', `/api/todos/${todoId}/orchestrate`);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { message: { content: string } };
    expect(body.message.content).toContain('The last run failed');
  });

  test('D3 running / finished phases -> 409 (phase gate)', async () => {
    const todoId = await makeTodo();
    s.db.update(todoTable).set({ phase: 'building' }).where(eq(todoTable.id, todoId)).run();
    expect((await req(s.app, 'POST', `/api/todos/${todoId}/orchestrate`)).status).toBe(409);
    s.db.update(todoTable).set({ phase: 'done' }).where(eq(todoTable.id, todoId)).run();
    expect((await req(s.app, 'POST', `/api/todos/${todoId}/orchestrate`)).status).toBe(409);
  });

  test('D4 the team has no coordinator routing rule -> 409 (the gating entry is canon, not silent)', async () => {
    const todoId = await makeTodo();
    s.db.delete(routingRule).where(eq(routingRule.id, AGENT_ID)).run();
    const res = await req(s.app, 'POST', `/api/todos/${todoId}/orchestrate`);
    expect(res.status).toBe(409);
  });
});
