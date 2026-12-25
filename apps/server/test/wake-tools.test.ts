import { MACHINE_API_ROUTES, TOOL_NAMES } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread, project, schedule, session as sessionTable, todo } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import {
  bootServer,
  insertMachine,
  machineToken,
  postProject,
  req,
  type TestServer,
} from './helpers.js';

const servers: TestServer[] = [];

function boot() {
  const s = bootServer({});
  const machineId = insertMachine(s, { name: 'wake-runner' });
  const token = machineToken(s, machineId);
  servers.push(s);
  return { s, machineId, token };
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

async function setupProjectTodoAndWorker(
  s: TestServer,
  machineId: string,
  opts: { githubRepo?: string } = {},
) {
  const projectId = await postProject(s.app, 'wake-proj');
  if (opts.githubRepo !== undefined) {
    s.db
      .update(project)
      .set({ githubRepo: opts.githubRepo })
      .where(eq(project.id, projectId))
      .run();
  }
  const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'PR follow-up task',
    spec: 'Wait for PR merge or follow-up reminder',
  });
  const { id: todoId } = (await todoRes.json()) as { id: string };
  const workerId = `ws_${todoId}`;
  const now = Date.now();
  s.db
    .insert(sessionTable)
    .values({
      id: workerId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      machineId,
      projectId,
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db.update(todo).set({ latestBuildId: workerId }).where(eq(todo.id, todoId)).run();
  return { projectId, todoId, workerId };
}

function insertCoordinatorThread(s: TestServer, projectId: string, id = 'coord-thread-wake') {
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId: `chief-${id}`,
      userId: s.user.id,
      teamId: s.team.id,
      projectId,
      title: 'Coordinator Wake Thread',
      createdAt: now,
      updatedAt: now,
      sessionId: `sess-${id}`,
      sessionOpenedAt: now,
      archivedAt: null,
    })
    .run();
  return id;
}

function buildCoordTools(s: TestServer, projectId: string, threadId: string) {
  return buildCoordinatorMcpTools({
    db: s.db,
    teamId: s.team.id,
    user: s.user,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    store: oarWorkerDispatchOf(s.ctx).store,
    sessionId: `sess-${threadId}`,
    threadId,
    projectId,
    dataDir: s.dataDir,
    attachmentsDir: s.dataDir,
  });
}

function postMachine(s: TestServer, token: string, path: string, body: unknown) {
  return s.app.request(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function postGithubPrWebhook(
  s: TestServer,
  deliveryId: string,
  payload: Record<string, unknown>,
) {
  return s.app.request('/api/webhook/events/github', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': deliveryId,
    },
    body: JSON.stringify(payload),
  });
}

describe('send_later and subscribe_pr tools', () => {
  test('registers canonical tool names in TOOL_NAMES', () => {
    expect(TOOL_NAMES.sendLater).toBe('send_later');
    expect(TOOL_NAMES.subscribePr).toBe('subscribe_pr');
  });

  test('coordinator send_later persists a one-shot automation, wakes the thread when due, and disables itself', async () => {
    const { s, machineId } = boot();
    const { projectId } = await setupProjectTodoAndWorker(s, machineId);
    const threadId = insertCoordinatorThread(s, projectId);
    const tools = buildCoordTools(s, projectId, threadId);
    const sendLater = tools.find((t) => t.name === 'send_later');
    expect(sendLater).toBeDefined();
    expect(sendLater?.alwaysLoad).toBe(false);

    const runAt = Date.now() + 120_000;
    const created = (await sendLater?.invoke({
      runAt,
      note: 'Check deploy status',
    })) as {
      id: string;
      kind: string;
      enabled: boolean;
      chiefThreadId: string;
      nextRunAt: number;
      prompt: string;
    };
    expect(created.kind).toBe('once');
    expect(created.enabled).toBe(true);
    expect(created.chiefThreadId).toBe(threadId);
    expect(created.nextRunAt).toBe(runAt);
    expect(created.prompt).toBe('Check deploy status');

    const listed = (await (await req(s.app, 'GET', '/api/schedules')).json()) as Array<{
      id: string;
    }>;
    expect(listed.map((r) => r.id)).toContain(created.id);

    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    await scheduler.tick(runAt + 1_000);

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.lastRunStatus).toBe('started');
    expect(after?.nextRunAt).toBeNull();
    expect(after?.enabled).toBe(false);
  });

  test('worker send_later persists a one-shot todo automation via machine API and disables itself after firing', async () => {
    const { s, machineId, token } = boot();
    const { todoId, workerId } = await setupProjectTodoAndWorker(s, machineId);
    s.machineHub.isConnected = () => true;
    const sent: unknown[] = [];
    s.machineHub.sendToMachine = (_id, ev) => {
      sent.push(ev);
      return true;
    };

    const route = MACHINE_API_ROUTES.oarSendLater;
    expect(route).toBe('/api/machine/oar/send-later');
    const res = await postMachine(s, token, route, {
      sessionId: workerId,
      runEpoch: 1,
      delaySeconds: 120,
      note: 'Re-check CI job',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      id: string;
      kind: string;
      todoId: string;
      enabled: boolean;
      nextRunAt: number;
      prompt: string;
    };
    expect(body.kind).toBe('once');
    expect(body.todoId).toBe(todoId);
    expect(body.enabled).toBe(true);
    expect(body.prompt).toBe('Re-check CI job');

    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    await scheduler.tick(body.nextRunAt + 1_000);

    expect(sent).toHaveLength(1);
    const after = s.db.select().from(schedule).where(eq(schedule.id, body.id)).get();
    expect(after?.enabled).toBe(false);
    expect(after?.nextRunAt).toBeNull();
    expect(after?.lastRunStatus).toBe('started');
  });

  test('worker subscribe_pr wraps event-triggers.ts to match only merged PR webhook with exact filter', async () => {
    const { s, machineId, token } = boot();
    const { todoId, workerId } = await setupProjectTodoAndWorker(s, machineId, {
      githubRepo: 'acme/cairn',
    });

    const route = MACHINE_API_ROUTES.oarSubscribePr;
    expect(route).toBe('/api/machine/oar/subscribe-pr');
    const res = await postMachine(s, token, route, {
      sessionId: workerId,
      runEpoch: 1,
      prNumber: 42,
      repo: 'acme/cairn',
      note: 'PR 42 merged; run post-merge verification',
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as {
      id: string;
      kind: string;
      todoId: string;
      triggerSpec: unknown;
    };
    expect(created.kind).toBe('event');
    expect(created.todoId).toBe(todoId);
    expect(created.triggerSpec).toEqual({
      source: 'github',
      topic: 'github.pull_request',
      filter: {
        all: [
          { path: 'action', equals: 'closed' },
          { path: 'pull_request.merged', equals: true },
          { path: 'pull_request.number', equals: 42 },
          { path: 'repository.full_name', equals: 'acme/cairn' },
        ],
      },
    });

    // Unmerged close must not match.
    const unmerged = await postGithubPrWebhook(s, 'pr-unmerged-1', {
      action: 'closed',
      repository: { full_name: 'acme/cairn' },
      pull_request: { number: 42, merged: false, title: 'PR 42' },
    });
    expect(((await unmerged.json()) as { status: string }).status).toBe('unrouted');

    // Different PR number must not match.
    const wrongPr = await postGithubPrWebhook(s, 'pr-wrong-num-1', {
      action: 'closed',
      repository: { full_name: 'acme/cairn' },
      pull_request: { number: 99, merged: true, title: 'PR 99' },
    });
    expect(((await wrongPr.json()) as { status: string }).status).toBe('unrouted');

    // Matching merged PR routes cleanly!
    const merged = await postGithubPrWebhook(s, 'pr-merged-42', {
      action: 'closed',
      repository: { full_name: 'acme/cairn' },
      pull_request: { number: 42, merged: true, title: 'PR 42' },
    });
    const mergedBody = (await merged.json()) as { status: string; routedScheduleIds: string[] };
    expect(mergedBody.status).toBe('routed');
    expect(mergedBody.routedScheduleIds).toEqual([created.id]);
  });

  test('worker subscribe_pr delivers wake when scheduler ticks after merged PR webhook', async () => {
    const { s, machineId, token } = boot();
    const { workerId } = await setupProjectTodoAndWorker(s, machineId, {
      githubRepo: 'acme/cairn',
    });
    s.machineHub.isConnected = () => true;
    const sent: Array<Record<string, unknown>> = [];
    s.machineHub.sendToMachine = (_id, ev) => {
      sent.push(ev as Record<string, unknown>);
      return true;
    };

    const res = await postMachine(s, token, MACHINE_API_ROUTES.oarSubscribePr, {
      sessionId: workerId,
      runEpoch: 1,
      prNumber: 42,
      repo: 'acme/cairn',
      note: 'PR 42 merged; run post-merge verification',
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { id: string; kind: string };
    expect(created.kind).toBe('event');

    const merged = await postGithubPrWebhook(s, 'pr-merged-42-fire', {
      action: 'closed',
      repository: { full_name: 'acme/cairn' },
      pull_request: { number: 42, merged: true, title: 'PR 42' },
    });
    expect(((await merged.json()) as { routedScheduleIds: string[] }).routedScheduleIds).toEqual([
      created.id,
    ]);

    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    await scheduler.tick(Date.now() + 1_000);

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.pausedReason).toBeNull();
    expect(after?.lastRunStatus).toBe('started');
    expect(after?.enabled).toBe(false);
    expect(after?.nextRunAt).toBeNull();
    expect(sent).toHaveLength(1);
    expect(String(sent[0]?.text ?? '')).toContain('PR 42 merged; run post-merge verification');
    expect(sent[0]?.sessionId).toBe(workerId);
  });

  test('coordinator subscribe_pr omits repository clause when repo is omitted and disables after firing once', async () => {
    const { s, machineId } = boot();
    const { projectId } = await setupProjectTodoAndWorker(s, machineId, {
      githubRepo: 'acme/cairn',
    });
    const threadId = insertCoordinatorThread(s, projectId, 'coord-sub-pr');
    const tools = buildCoordTools(s, projectId, threadId);
    const subscribePr = tools.find((t) => t.name === 'subscribe_pr');
    expect(subscribePr).toBeDefined();
    expect(subscribePr?.alwaysLoad).toBe(false);

    const created = (await subscribePr?.invoke({
      prNumber: 77,
      note: 'Continue after PR 77 lands',
    })) as {
      id: string;
      kind: string;
      chiefThreadId: string;
      triggerSpec: unknown;
    };
    expect(created.kind).toBe('event');
    expect(created.chiefThreadId).toBe(threadId);
    expect(created.triggerSpec).toEqual({
      source: 'github',
      topic: 'github.pull_request',
      filter: {
        all: [
          { path: 'action', equals: 'closed' },
          { path: 'pull_request.merged', equals: true },
          { path: 'pull_request.number', equals: 77 },
        ],
      },
    });

    const merged = await postGithubPrWebhook(s, 'pr-merged-77', {
      action: 'closed',
      repository: { full_name: 'acme/cairn' },
      pull_request: { number: 77, merged: true, title: 'PR 77' },
    });
    expect(((await merged.json()) as { routedScheduleIds: string[] }).routedScheduleIds).toEqual([
      created.id,
    ]);

    const scheduler = createScheduler(
      { ...s.svc, oarWorkers: () => oarWorkerDispatchOf(s.ctx) },
      { tickMs: 60_000 },
    );
    await scheduler.tick(Date.now() + 1_000);

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.enabled).toBe(false);
    expect(after?.nextRunAt).toBeNull();
  });
});
