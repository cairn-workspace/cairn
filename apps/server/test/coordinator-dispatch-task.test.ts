import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function dispatchTool(s: TestServer) {
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-dispatch-task',
    attachmentsDir: s.attachmentsDir,
  });
  const tool = tools.find((entry) => entry.name === 'dispatch_task');
  if (tool === undefined) throw new Error('dispatch_task is not offered');
  return async (args: Record<string, unknown>) =>
    (await tool.invoke(args)) as Record<string, unknown>;
}

function machineEvents(s: TestServer, machineId: string) {
  const events: unknown[] = [];
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    events.push(event);
  });
  disposables.push(release);
  return events;
}

const todoRows = (s: TestServer) => s.db.select().from(todoTable).all();
const sessionRows = (s: TestServer) =>
  s.db.select().from(sessionTable).where(eq(sessionTable.teamId, s.team.id)).all();

describe('dispatch_task (live Coordinator MCP tool)', () => {
  test('creates the task In progress, links the worker session, and dispatches it to the runner', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-runner' });
    const events = machineEvents(s, machineId);

    const body = await dispatchTool(s)({
      title: 'Inspect host specs',
      prompt: 'Run uname -a and report the machine specs.',
      machineId,
      clientMessageId: 'dispatch-client-1',
    });

    expect(body).toMatchObject({
      title: 'Inspect host specs',
      asyncDispatch: true,
      workerSessionId: expect.any(String),
    });
    const row = todoRows(s).find((entry) => entry.id === body.todoId);
    expect(row).toMatchObject({
      title: 'Inspect host specs',
      phase: 'building',
      latestBuildId: body.workerSessionId,
    });
    expect(sessionRows(s)).toHaveLength(1);
    expect(sessionRows(s)[0]).toMatchObject({
      id: body.workerSessionId,
      kind: 'worker',
      machineId,
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: 'oar.worker',
        sessionId: body.workerSessionId,
        prompt: 'Run uname -a and report the machine specs.',
        runEpoch: 1,
        clientMessageId: 'dispatch-client-1',
      }),
    ]);
  });

  test('a direct call without projectId omits cwd and workspace so the runner uses scratch', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-default-runner' });
    const events = machineEvents(s, machineId);

    await dispatchTool(s)({
      title: 'Read the hostname',
      prompt: 'Run hostname and answer with it.',
      machineId,
    });

    expect('cwd' in ((events[0] ?? {}) as Record<string, unknown>)).toBe(false);
    expect('workspace' in ((events[0] ?? {}) as Record<string, unknown>)).toBe(false);
  });

  test('a local project provides a worktree workspace without a wire cwd', async () => {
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

    await dispatchTool(s)({
      title: 'Fix the typo',
      prompt: 'Fix the typo in README.md and commit it.',
      projectId: 'proj-dispatch-local',
      machineId,
    });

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
    const dispatch = dispatchTool(s);
    const params = {
      title: 'Inspect host specs',
      prompt: 'Run uname -a.',
      machineId,
      clientMessageId: 'dispatch-retry-1',
    };

    const first = await dispatch(params);
    const retry = await dispatch(params);

    expect(retry.workerSessionId).toBe(first.workerSessionId);
    expect(retry.todoId).toBe(first.todoId);
    expect(todoRows(s)).toHaveLength(1);
    expect(sessionRows(s)).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  test('an offline runner is refused and leaves no task or session behind', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-offline-runner' });

    await expect(
      dispatchTool(s)({
        title: 'Needs a runner',
        prompt: 'This cannot start without a connected Runner.',
        machineId,
      }),
    ).rejects.toMatchObject({ status: 409 });

    expect(todoRows(s)).toEqual([]);
    expect(sessionRows(s)).toEqual([]);
  });

  test('resolves projectId by project name (case-insensitive) when dispatching to a named project', async () => {
    const s = bootServer({ authToken: 'owner-token-dispatch-task' });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'dispatch-named-runner' });
    machineEvents(s, machineId);
    const now = new Date().toISOString();
    s.db
      .insert(projectTable)
      .values({
        id: 'proj-release-notes-1',
        teamId: s.team.id,
        name: 'release-notes',
        repoKind: 'local',
        localPath: '/tmp/fake-release-notes',
        localMachineId: machineId,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const body = await dispatchTool(s)({
      title: 'Normalize dates',
      prompt: 'Format dates in RELEASE-NOTES.md as YYYY-MM-DD.',
      projectId: 'Release-Notes',
    });

    expect(body.projectId).toBe('proj-release-notes-1');
    const row = todoRows(s).find((entry) => entry.id === body.todoId);
    expect(row?.projectId).toBe('proj-release-notes-1');
    expect(sessionRows(s)[0]?.projectId).toBe('proj-release-notes-1');
  });
});
