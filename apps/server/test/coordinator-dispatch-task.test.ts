import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import type { ChiefToolCtx, ChiefToolDeps } from '../src/services/chief-tools.js';
import { executeChiefTool } from '../src/services/chief-tools.js';
import { coordinatorToolDefs } from '../src/services/coordinator-tool-defs.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function toolDeps(s: TestServer): ChiefToolDeps {
  return {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    box: s.secretBox,
    user: s.user,
    reposDir: s.reposDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
    convHub: s.convHub,
    oarWorkers: () => oarWorkerDispatchOf(s.ctx),
  };
}

function toolCtx(s: TestServer, threadId = 'chief-thread-dispatch-task'): ChiefToolCtx {
  return {
    teamId: s.team.id,
    userId: s.user.id,
    chiefId: 'chief-dispatch-task',
    threadId,
    chiefAgentId: null,
    conversationId: threadId,
  };
}

async function dispatch(s: TestServer, params: Record<string, unknown>) {
  const text = await executeChiefTool(toolDeps(s), toolCtx(s), 'dispatch_task', params);
  return JSON.parse(text) as Record<string, unknown>;
}

function todoRows(s: TestServer) {
  return s.db.select().from(todoTable).all();
}

function sessionRows(s: TestServer) {
  return s.db.select().from(sessionTable).where(eq(sessionTable.teamId, s.team.id)).all();
}

function machineEvents(s: TestServer, machineId: string) {
  const events: unknown[] = [];
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    events.push(event);
  });
  disposables.push(release);
  return events;
}

describe('dispatch_task', () => {
  test('status "todo" creates the task In progress, links the OAR worker session, and dispatches it', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-runner' });
    const events = machineEvents(s, machineId);

    const body = await dispatch(s, {
      title: 'Inspect host specs',
      prompt: 'Run uname -a and report the machine specs.',
      machineId,
      clientMessageId: 'dispatch-client-1',
    });

    expect(body).toMatchObject({
      title: 'Inspect host specs',
      phase: 'running',
      machineId,
      oarSessionId: expect.any(String),
      workerSessionId: expect.any(String),
      latestBuildId: expect.any(String),
    });
    expect(body.id).toEqual(expect.any(String));
    expect(body.link).toContain(`todo:${String(body.id)}`);

    const row = todoRows(s).find((entry) => entry.id === body.id);
    expect(row).toMatchObject({
      title: 'Inspect host specs',
      spec: 'Run uname -a and report the machine specs.',
      phase: 'building',
      output: 'info',
      sourceBuildId: 'chief-dispatch-task',
      sourceKind: 'orchestration',
      latestBuildId: body.workerSessionId,
      lastRunAt: expect.any(Number),
    });
    expect(sessionRows(s)).toHaveLength(1);
    expect(sessionRows(s)[0]).toMatchObject({
      id: body.workerSessionId,
      kind: 'worker',
      machineId,
    });
    expect(events).toEqual([
      {
        type: 'oar.worker',
        sessionId: body.workerSessionId,
        runtime: 'antigravity',
        prompt: 'Run uname -a and report the machine specs.',
        runEpoch: 1,
        clientMessageId: 'dispatch-client-1',
        secretNames: [],
      },
    ]);
    const watches = s.db
      .select()
      .from(chief)
      .all()
      .flatMap((entry) => entry.watches);
    expect(watches.map((watch) => watch.todoId)).toEqual([body.id]);
  });

  test('status "backlog" parks the task Up next, watches it, and dispatches nothing', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-idle-runner' });
    const events = machineEvents(s, machineId);

    const body = await dispatch(s, {
      title: 'Write the launch notes',
      prompt: 'Draft the launch notes and attach them.',
      status: 'backlog',
      machineId,
    });

    expect(body).toMatchObject({ phase: 'todo', title: 'Write the launch notes' });
    expect(todoRows(s)).toEqual([
      expect.objectContaining({ id: body.id, phase: 'todo', latestBuildId: null }),
    ]);
    expect(sessionRows(s)).toEqual([]);
    expect(events).toEqual([]);
    const watches = s.db
      .select()
      .from(chief)
      .all()
      .flatMap((entry) => entry.watches);
    expect(watches.map((watch) => watch.todoId)).toEqual([body.id]);
  });

  test('an offline Runner rolls the new task and its watch back so no orphan stays Up next', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-offline-runner' });

    await expect(
      dispatch(s, {
        title: 'Needs a runner',
        prompt: 'This cannot start without a connected Runner.',
        machineId,
      }),
    ).rejects.toMatchObject({ status: 409 });

    expect(todoRows(s)).toEqual([]);
    expect(sessionRows(s)).toEqual([]);
    const watches = s.db
      .select()
      .from(chief)
      .all()
      .flatMap((entry) => entry.watches);
    expect(watches).toEqual([]);
  });

  test('a direct call defaults to the research project, runner scratch, and the info deliverable', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-default-runner' });
    const events = machineEvents(s, machineId);

    const body = await dispatch(s, {
      title: 'Read the hostname',
      prompt: 'Run hostname and answer with it.',
      machineId,
    });

    expect(body.projectId).toBe(`research-${s.team.id}`);
    expect(todoRows(s)[0]).toMatchObject({ projectId: `research-${s.team.id}`, output: 'info' });
    expect('cwd' in ((events[0] ?? {}) as Record<string, unknown>)).toBe(false);
    expect('workspace' in ((events[0] ?? {}) as Record<string, unknown>)).toBe(false);
  });

  test('a local project provides a worktree workspace and a code deliverable', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-local-runner' });
    const events = machineEvents(s, machineId);
    s.db
      .insert(projectTable)
      .values({
        id: 'proj-dispatch-local',
        name: 'Local checkout',
        teamId: s.team.id,
        repoKind: 'local',
        localPath: '/srv/local-checkout',
      })
      .run();

    const body = await dispatch(s, {
      title: 'Fix the typo',
      prompt: 'Fix the typo in README.md and commit it.',
      projectId: 'proj-dispatch-local',
      machineId,
    });

    expect(body.projectId).toBe('proj-dispatch-local');
    expect(todoRows(s)[0]).toMatchObject({ projectId: 'proj-dispatch-local', output: 'code' });
    expect((events[0] as Record<string, unknown>).workspace).toEqual({
      repoKind: 'local',
      projectId: 'proj-dispatch-local',
      localPath: '/srv/local-checkout',
      baseBranch: null,
    });
    expect('cwd' in ((events[0] ?? {}) as Record<string, unknown>)).toBe(false);
  });

  test('retrying with the same clientMessageId reuses the task and the worker session', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-retry-runner' });
    const events = machineEvents(s, machineId);
    const params = {
      title: 'Inspect host specs',
      prompt: 'Run uname -a.',
      machineId,
      clientMessageId: 'dispatch-retry-1',
    };

    const first = await dispatch(s, params);
    const retry = await dispatch(s, params);

    expect(retry.id).toBe(first.id);
    expect(retry.workerSessionId).toBe(first.workerSessionId);
    expect(todoRows(s)).toHaveLength(1);
    expect(sessionRows(s)).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  test('message_todo relays a follow-up straight to the linked OAR worker session', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-followup-runner' });
    const events = machineEvents(s, machineId);
    const body = await dispatch(s, {
      title: 'Inspect host specs',
      prompt: 'Run uname -a.',
      machineId,
    });

    const relayed = JSON.parse(
      await executeChiefTool(toolDeps(s), toolCtx(s), 'message_todo', {
        todoId: body.id,
        text: 'Also report the kernel version.',
        clientMessageId: 'dispatch-followup-1',
      }),
    ) as Record<string, unknown>;

    expect(relayed).toEqual({ ok: true });
    expect(events[1]).toEqual({
      type: 'oar.worker.input',
      sessionId: body.workerSessionId,
      runEpoch: 1,
      text: 'Also report the kernel version.',
      clientMessageId: 'dispatch-followup-1',
    });
    expect(sessionRows(s)).toHaveLength(1);
  });

  test('is the only task-creation and dispatch tool offered to the Coordinator', () => {
    const names = coordinatorToolDefs().map((def) => def.name);
    expect(names).toContain('dispatch_task');
    for (const retired of ['create_todo', 'dispatch_oar_worker', 'send_oar_worker_input']) {
      expect(names).not.toContain(retired);
    }
  });
});
