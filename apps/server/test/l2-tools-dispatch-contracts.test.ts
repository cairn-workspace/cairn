import { createHash } from 'node:crypto';
import { RUNNER_PROTOCOL_VERSION, THINKING_LEVELS } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { listCoordinatorTasks } from '../src/services/coordinator/coordinator-task-list.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
} from '../src/services/coordinator/oar-coordinator-mcp-dispatch.js';
import {
  type ConnectorBrokerDeps,
  type ConnectorCallContext,
  connectorToolDefsForTeam,
  type DnsLookupFn,
  executeConnectorToolCall,
} from '../src/services/integrations/connector-broker.js';
import { newMcpOAuthState } from '../src/services/integrations/mcp-servers.js';
import { writeTopModels } from '../src/services/providers/top-models.js';
import { buildDefaultShipPrompt, startOarSessionShip } from '../src/services/tasks/task-ship.js';
import { fakeMcp, insertConnector } from './fake-mcp-connector.js';
import { bootServer, insertMachine, postProject, type TestServer } from './helpers.js';
import { board, CLEAN_A } from './task-merge-harness.js';

const servers: TestServer[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

const publicDns: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

describe('#5 list_tasks model/accountId, totalCount, and explicit window', () => {
  test('exposes model and accountId per task, totalCount, explicit window metadata, and respects explicit sinceHours', async () => {
    const s = bootServer({ authToken: null });
    servers.push(s);
    const projectId = await postProject(s.app);
    const store = oarStreamStoreOf(s.ctx);
    const now = Date.now();

    s.db
      .insert(session)
      .values({
        id: 'sess-meta-1',
        teamId: s.team.id,
        projectId,
        kind: 'worker',
        runtime: 'claude',
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now - 10_000,
        updatedAt: now - 10_000,
      })
      .run();
    store.writeSessionMetadata('sess-meta-1', {
      model: 'claude-opus-4-6',
      accountId: 'acct-ultra-1',
      modelChoice: {
        provider: 'claude-code',
        modelId: 'claude-opus-4-6',
        thinkingLevel: 'high',
      },
    });

    s.db
      .insert(todo)
      .values([
        {
          id: 'todo-active-with-meta',
          teamId: s.team.id,
          projectId,
          seqNum: 1,
          title: 'Active task with model and account',
          spec: 'check model/account exposure',
          phase: 'building',
          phaseAt: now - 10_000,
          latestBuildId: 'sess-meta-1',
          v: 1,
        },
        {
          id: 'todo-upnext-override',
          teamId: s.team.id,
          projectId,
          seqNum: 2,
          title: 'Up next task with saved model',
          spec: 'pending task',
          phase: 'todo',
          phaseAt: now - 20_000,
          routeOverride: {
            model: { provider: 'codex', modelId: 'gpt-5', thinkingLevel: 'high' },
          },
          v: 1,
        },
        {
          id: 'todo-resolved-48h',
          teamId: s.team.id,
          projectId,
          seqNum: 3,
          title: 'Resolved 48 hours ago',
          spec: 'older done work',
          phase: 'done',
          phaseAt: now - 48 * 60 * 60_000,
          lastRunAt: now - 48 * 60 * 60_000,
          v: 1,
        },
        {
          id: 'todo-archived-1',
          teamId: s.team.id,
          projectId,
          seqNum: 4,
          title: 'Archived work',
          spec: 'archived',
          phase: 'done',
          phaseAt: now - 5 * 60_000,
          archivedAt: now - 1_000,
          v: 1,
        },
      ])
      .run();

    const defaultRes = await listCoordinatorTasks(
      { db: s.db, store },
      { teamId: s.team.id, limit: 30, now },
    );
    const activeItem = defaultRes.tasks.find((t) => t.todoId === 'todo-active-with-meta');
    const upNextItem = defaultRes.tasks.find((t) => t.todoId === 'todo-upnext-override');
    expect(activeItem?.model).toBe('claude-code/claude-opus-4-6');
    expect(activeItem?.accountId).toBe('acct-ultra-1');
    expect(upNextItem?.model).toBe('codex/gpt-5');
    expect(upNextItem?.accountId).toBeNull();

    // Default window hides >24h resolved from tasks, but discloses totalCount and explicit window
    expect(defaultRes.total).toBe(2);
    expect(defaultRes.totalCount).toBe(3);
    expect(defaultRes.window).toEqual({
      kind: 'default_recent_resolved',
      resolvedSinceHours: 24,
      sinceHours: null,
      omittedOlderResolved: 1,
      includeArchived: false,
      archivedCount: 1,
    });
    expect(defaultRes.summary).toMatch(/24h/i);
    expect(defaultRes.summary).toMatch(/1 older resolved/i);
    expect(defaultRes.summary).toMatch(/totalCount=3/i);

    // Explicit sinceHours: 72 must override the 24h resolved cutoff and include the 48h resolved task
    const since72 = await listCoordinatorTasks(
      { db: s.db, store },
      { teamId: s.team.id, sinceHours: 72, limit: 30, now },
    );
    expect(since72.tasks.map((t) => t.todoId)).toContain('todo-resolved-48h');
    expect(since72.total).toBe(3);
    expect(since72.totalCount).toBe(3);
    expect(since72.window.kind).toBe('since_hours');
    expect(since72.window.sinceHours).toBe(72);
    expect(since72.window.omittedOlderResolved).toBe(0);
  });

  test('discloses older resolved tasks in summary and totalCount even when default window has 0 visible tasks', async () => {
    const s = bootServer({ authToken: null });
    servers.push(s);
    const projectId = await postProject(s.app);
    const store = oarStreamStoreOf(s.ctx);
    const now = Date.now();

    s.db
      .insert(todo)
      .values({
        id: 'todo-only-old-done',
        teamId: s.team.id,
        projectId,
        seqNum: 10,
        title: 'Three days old done task',
        spec: 'old done',
        phase: 'done',
        phaseAt: now - 72 * 60 * 60_000,
        lastRunAt: now - 72 * 60 * 60_000,
        v: 1,
      })
      .run();

    const res = await listCoordinatorTasks({ db: s.db, store }, { teamId: s.team.id, now });
    expect(res.total).toBe(0);
    expect(res.totalCount).toBe(1);
    expect(res.window.omittedOlderResolved).toBe(1);
    expect(res.summary).toMatch(/24h/i);
    expect(res.summary).toMatch(/totalCount=1/i);
  });
});

describe('#6 dispatch_task effort/thinkingLevel and favorite default preservation', () => {
  function setupDispatchWorld() {
    const s = bootServer({ authToken: null });
    servers.push(s);
    const machineId = insertMachine(s, {
      name: 'effort-runner',
      capabilities: {
        runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
        mcpServers: [],
        skills: [],
        accounts: {
          claude: {
            activeAccountId: 'acct-claude-1',
            accounts: [
              { id: 'acct-claude-1', label: 'Primary', state: 'signed-in', paused: false },
            ],
          },
        },
      },
    });
    writeTopModels(s.db, s.team.id, [
      { provider: 'claude-code', modelId: 'claude-opus-4-6', thinkingLevel: 'high' },
      { provider: 'claude-code', modelId: 'claude-sonnet-4-6', thinkingLevel: 'medium' },
    ]);
    const events: Array<Record<string, unknown>> = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
      events.push(ev as Record<string, unknown>);
    });
    const deps = {
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      hub: s.hub,
      user: s.user,
      teamId: s.team.id,
      sessionId: 'coord-session-effort',
      attachmentsDir: s.attachmentsDir,
    };
    const runtime = createCoordinatorDispatchRuntime(deps);
    return { s, machineId, events, release, deps, runtime };
  }

  test('dispatch_task schema exposes effort and thinkingLevel enum', () => {
    const { deps, release } = setupDispatchWorld();
    try {
      const tools = buildCoordinatorMcpTools(deps);
      const dispatchTool = tools.find((t) => t.name === 'dispatch_task');
      const props = (
        dispatchTool?.inputSchema as { properties?: Record<string, { enum?: readonly string[] }> }
      )?.properties;
      expect(props?.effort?.enum).toEqual([...THINKING_LEVELS]);
      expect(props?.thinkingLevel?.enum).toEqual([...THINKING_LEVELS]);
    } finally {
      release();
    }
  });

  test('passing explicit model preserves favorite top-model thinkingLevel instead of clobbering it to null', async () => {
    const { s, machineId, events, release, deps, runtime } = setupDispatchWorld();
    try {
      const projectId = await postProject(s.app);
      const res = (await handleDispatchTask(deps, runtime, {
        title: 'Keep favorite thinking level',
        prompt: 'Analyze the parser bug',
        projectId,
        machineId,
        model: 'claude-code/claude-opus-4-6',
      })) as Record<string, unknown>;

      const workerEvent = events.find((e) => e.type === 'oar.worker');
      expect(workerEvent?.effort).toBe('high');
      expect(res.effort).toBe('high');
      expect(res.thinkingLevel).toBe('high');

      const todoRow = s.db
        .select()
        .from(todo)
        .where(eq(todo.id, String(res.todoId)))
        .get();
      expect(todoRow?.routeOverride?.model).toEqual({
        provider: 'claude-code',
        modelId: 'claude-opus-4-6',
        thinkingLevel: 'high',
      });
    } finally {
      release();
    }
  });

  test('explicit effort/thinkingLevel overrides favorite default and also works without explicit model', async () => {
    const { s, machineId, events, release, deps, runtime } = setupDispatchWorld();
    try {
      const projectId = await postProject(s.app);
      const withModel = (await handleDispatchTask(deps, runtime, {
        title: 'Override effort with model',
        prompt: 'Deep audit',
        projectId,
        machineId,
        model: 'claude-code/claude-opus-4-6',
        effort: 'max',
      })) as Record<string, unknown>;
      const firstWorker = events.find(
        (e) => e.type === 'oar.worker' && e.sessionId === withModel.workerSessionId,
      );
      expect(firstWorker?.effort).toBe('max');
      const firstTodo = s.db
        .select()
        .from(todo)
        .where(eq(todo.id, String(withModel.todoId)))
        .get();
      expect(firstTodo?.routeOverride?.model?.thinkingLevel).toBe('max');

      const withoutModel = (await handleDispatchTask(deps, runtime, {
        title: 'Override effort without model',
        prompt: 'Quick check with low effort',
        projectId,
        machineId,
        thinkingLevel: 'low',
      })) as Record<string, unknown>;
      const secondWorker = events.find(
        (e) => e.type === 'oar.worker' && e.sessionId === withoutModel.workerSessionId,
      );
      expect(secondWorker?.effort).toBe('low');
      expect(withoutModel.effort).toBe('low');

      await expect(
        handleDispatchTask(deps, runtime, {
          title: 'Conflicting effort',
          prompt: 'Conflict test',
          projectId,
          machineId,
          effort: 'low',
          thinkingLevel: 'max',
        }),
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        handleDispatchTask(deps, runtime, {
          title: 'Invalid effort',
          prompt: 'Invalid test',
          projectId,
          machineId,
          effort: 'turbo',
        }),
      ).rejects.toMatchObject({ status: 400 });

      // start: false preserves favorite thinkingLevel and subsequent dispatch_task({ todoId }) inherits it
      const recorded = (await handleDispatchTask(deps, runtime, {
        title: 'Recorded task with model',
        prompt: 'Deferred refactor',
        projectId,
        model: 'claude-code/claude-opus-4-6',
        start: false,
      })) as Record<string, unknown>;
      const recordedRow = s.db
        .select()
        .from(todo)
        .where(eq(todo.id, String(recorded.todoId)))
        .get();
      expect(recordedRow?.routeOverride?.model?.thinkingLevel).toBe('high');

      const startedLater = (await handleDispatchTask(deps, runtime, {
        todoId: String(recorded.todoId),
        machineId,
      })) as Record<string, unknown>;
      const resumedWorker = events.find(
        (e) => e.type === 'oar.worker' && e.sessionId === startedLater.workerSessionId,
      );
      expect(resumedWorker?.effort).toBe('high');
    } finally {
      release();
    }
  });
});

describe('#10 Connector Schema single source of truth & field-level validation errors', () => {
  function setupConnectorWorld() {
    const mcp = fakeMcp();
    const s = bootServer({ mcpFetch: mcp.fetch, mcpDnsLookupFn: publicDns });
    servers.push(s);
    const deps: ConnectorBrokerDeps = {
      db: s.db,
      mcp: {
        db: s.db,
        box: s.secretBox,
        fetch: mcp.fetch,
        oauthFetch: mcp.fetch,
        oauthState: newMcpOAuthState(),
        dnsLookupFn: publicDns,
      },
      reposDir: s.reposDir,
      hub: s.hub,
      convHub: s.convHub,
      user: s.user,
    };
    const ctx: ConnectorCallContext = {
      teamId: s.team.id,
      threadId: 'thread-schema',
      scopeProjectId: null,
      mcpGrant: ['gmail'],
    };
    return { s, mcp, deps, ctx };
  }

  test('exposed schema preserves enum/additionalProperties/bounds/resolved $ref and errors report exact field path and constraint', async () => {
    const { s, deps, ctx } = setupConnectorWorld();
    insertConnector(s, {
      toolsJson: [
        {
          name: 'SEARCH_MAIL',
          description: 'Search messages',
          inputSchema: {
            type: 'object',
            required: ['label'],
            additionalProperties: false,
            $defs: {
              folderEnum: { type: 'string', enum: ['INBOX', 'SENT', 'DRAFTS'] },
            },
            properties: {
              label: { $ref: '#/$defs/folderEnum', description: 'Mail folder' },
              cfg: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  max: { type: 'integer', minimum: 1, maximum: 50 },
                },
              },
            },
          },
          annotations: { readOnlyHint: true },
        },
      ],
    });

    const defs = connectorToolDefsForTeam(s.db, s.team.id);
    const params = defs[0]?.parameters as Record<string, unknown>;
    expect(params).toEqual({
      type: 'object',
      required: ['label'],
      additionalProperties: false,
      properties: {
        label: { type: 'string', enum: ['INBOX', 'SENT', 'DRAFTS'], description: 'Mail folder' },
        cfg: {
          type: 'object',
          additionalProperties: false,
          properties: {
            max: { type: 'integer', minimum: 1, maximum: 50 },
          },
        },
      },
    });

    await expect(
      executeConnectorToolCall(deps, ctx, 'connector_gmail__SEARCH_MAIL', { label: 'SPAM' }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/label.*INBOX.*SENT.*DRAFTS/i),
    });

    await expect(
      executeConnectorToolCall(deps, ctx, 'connector_gmail__SEARCH_MAIL', {
        label: 'INBOX',
        cfg: { max: 0 },
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/cfg\.max.*1/i),
    });
  });
});

describe('#28 server opening preparing heartbeat keeps sessions alive without active->opening regression', () => {
  test('preparing heartbeat refreshes session.updatedAt, prevents 60s opening_timeout, avoids SSE todo churn, and never regresses active -> opening', async () => {
    const s = bootServer({ authToken: null });
    servers.push(s);
    const token = 'tok_heartbeat_runner_123456';
    const machineId = insertMachine(s, { name: 'slow-net-runner' });
    s.db
      .update(machine)
      .set({ tokenHash: createHash('sha256').update(token).digest('hex') })
      .where(eq(machine.id, machineId))
      .run();
    const projectId = await postProject(s.app);
    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      machineId,
    });
    s.db
      .insert(todo)
      .values({
        id: 'todo-hb-1',
        teamId: s.team.id,
        projectId,
        seqNum: 99,
        title: 'Slow fetch task',
        spec: 'clone large repo',
        phase: 'building',
        phaseAt: nowMs(),
        latestBuildId: created.id,
        v: 1,
      })
      .run();

    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const startedAt = nowMs() - 55_000;

    // Initial preparing report sets preparing metadata and bumps todo.v
    const r1 = await s.app.request(`/api/machine/oar/sessions/${created.id}/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: created.id,
        runEpoch: 1,
        status: 'opening',
        preparing: { step: 'fetching', since: startedAt },
      }),
    });
    expect(r1.status).toBe(200);
    const vAfterFirst = s.db.select().from(todo).where(eq(todo.id, 'todo-hb-1')).get()?.v ?? 0;

    // Simulate 50s elapsed without durable records
    s.db
      .update(session)
      .set({ updatedAt: nowMs() - 50_000 })
      .where(eq(session.id, created.id))
      .run();

    // Heartbeat with same step + same since refreshes updatedAt WITHOUT churning todo.v
    const r2 = await s.app.request(`/api/machine/oar/sessions/${created.id}/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: created.id,
        runEpoch: 1,
        status: 'opening',
        preparing: { step: 'fetching', since: startedAt },
      }),
    });
    expect(r2.status).toBe(200);
    expect(s.db.select().from(todo).where(eq(todo.id, 'todo-hb-1')).get()?.v).toBe(vAfterFirst);

    const reconciledAlive = store.reconcileOpeningSessions({
      kind: 'worker',
      teamId: s.team.id,
      isMachineConnected: () => true,
    });
    expect(reconciledAlive).toEqual([]);

    // Transition to active, then send a stale/late opening heartbeat -> must NOT regress to opening
    const rActive = await s.app.request(`/api/machine/oar/sessions/${created.id}/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: created.id, runEpoch: 1, status: 'active' }),
    });
    expect(rActive.status).toBe(200);

    const rLateOpening = await s.app.request(`/api/machine/oar/sessions/${created.id}/status`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sessionId: created.id,
        runEpoch: 1,
        status: 'opening',
        preparing: { step: 'fetching', since: startedAt },
      }),
    });
    expect(rLateOpening.status).toBe(200);
    const rowAfterLate = s.db.select().from(session).where(eq(session.id, created.id)).get();
    expect(rowAfterLate?.status).toBe('active');
  });
});

describe('#27 ship_task GitHub Merge Queue prompt and non-blocking parallel GitHub ships', () => {
  test('GitHub project ships multiple tasks concurrently without per-project serial lock, while local project still serializes', async () => {
    const gh = await board({ repoKind: 'github' });
    await gh.seedTask('note', 2);

    const from = gh.sent.length;
    const first = startOarSessionShip(oarWorkerDispatchOf(gh.srv.ctx), 'sess_box');
    const second = startOarSessionShip(oarWorkerDispatchOf(gh.srv.ctx), 'sess_note');

    expect(first).toMatchObject({ queued: false, ahead: 0 });
    expect(second).toMatchObject({ queued: false, ahead: 0 });
    expect(gh.sessionRow('box')?.ship?.state).toBe('shipping');
    expect(gh.sessionRow('note')?.ship?.state).toBe('shipping');

    await gh.answerTestMerge(CLEAN_A, from, 'box');
    await gh.answerTestMerge(CLEAN_A, from, 'note');
    await expect.poll(() => gh.frameAt(2, 'box')?.clientMessageId).toMatch(/^ship-/);
    await expect.poll(() => gh.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);

    // Local repository MUST keep serializing merges into the single local checkout
    const loc = await board({ repoKind: 'local' });
    await loc.seedTask('note', 2);
    const locFirst = startOarSessionShip(oarWorkerDispatchOf(loc.srv.ctx), 'sess_box');
    const locSecond = startOarSessionShip(oarWorkerDispatchOf(loc.srv.ctx), 'sess_note');
    expect(locFirst).toMatchObject({ queued: false, ahead: 0 });
    expect(locSecond).toMatchObject({ queued: true, ahead: 1 });
  });

  test('buildDefaultShipPrompt for GitHub checks Merge Queue / branch protection before direct push instead of forbidding merge queues', () => {
    const prompt = buildDefaultShipPrompt({
      repoKind: 'github',
      taskBranch: 'cairn/task-42',
      baseBranch: 'main',
    });
    expect(prompt).not.toMatch(/do not divert to a separate push-queue or CI-queue script/i);
    expect(prompt).toMatch(/merge queue/i);
    expect(prompt).toMatch(/gh pr merge --auto/i);
    // Checking Merge Queue / protection comes BEFORE attempting direct push to baseBranch
    const mqIdx = prompt.search(/merge queue/i);
    const directPushIdx = prompt.indexOf('git push --no-force origin HEAD:refs/heads/main');
    expect(mqIdx).toBeGreaterThan(-1);
    expect(directPushIdx).toBeGreaterThan(mqIdx);
  });
});
