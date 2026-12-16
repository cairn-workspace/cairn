import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  classifyTodoSwarmTier,
  extractBoardMentions,
  type MachineOarWorkerEvent,
  postTodoBoardMessageResponseSchema,
  todoBoardResponseSchema,
  todoBoardStreamEventSchema,
  VERIFIER_DISALLOWED_TOOLS,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  attachment as attachmentTable,
  coordinatorInput as coordinatorInputTable,
  machine as machineTable,
  project as projectTable,
  routingRule as routingRuleTable,
  session as sessionTable,
  teamTopModels as teamTopModelsTable,
  todoSwarmState,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function bindMachineToken(s: TestServer, machineId: string, token: string): void {
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token), devicePublicKey: null })
    .where(eq(machineTable.id, machineId))
    .run();
}

function subscribeMachineEvents(s: TestServer, machineId: string): MachineOarWorkerEvent[] {
  const events: MachineOarWorkerEvent[] = [];
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
    if (
      typeof event === 'object' &&
      event !== null &&
      (event as { type?: unknown }).type === 'oar.worker'
    ) {
      events.push(event as MachineOarWorkerEvent);
    }
  });
  disposables.push(release);
  return events;
}

function subscribeTeamEvents(s: TestServer): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  const release = s.hub.subscribe(
    s.team.id,
    {
      send: async (payload) => {
        frames.push(payload as Record<string, unknown>);
      },
    },
    s.user.id,
  );
  disposables.push(release);
  return frames;
}

function dispatchTool(s: TestServer) {
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-native-peer-swarm',
    attachmentsDir: s.attachmentsDir,
  });
  const tool = tools.find((entry) => entry.name === 'dispatch_task');
  if (tool === undefined) throw new Error('dispatch_task is not offered');
  return async (args: Record<string, unknown>) =>
    (await tool.invoke(args)) as Record<string, unknown>;
}

async function reportMachineSessionStatus(
  s: TestServer,
  token: string,
  sessionId: string,
  status: string,
  runEpoch: number,
): Promise<Response> {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ sessionId, status, runEpoch }),
  });
}

async function appendGitReceipt(
  s: TestServer,
  sessionId: string,
  runEpoch: number,
  files: string[],
  headSha = 'a'.repeat(40),
): Promise<void> {
  const store = oarStreamStoreOf(s.ctx);
  await store.append({
    sessionId,
    runEpoch,
    records: [
      {
        oarSeq: 0,
        at: nowMs(),
        kind: 'assistant',
        payload: { text: `Completed epoch ${runEpoch} changes: ${files.join(', ')}` },
      },
      {
        oarSeq: 1,
        at: nowMs() + 1,
        kind: 'tool',
        payload: {
          type: 'git_receipt',
          name: 'git_receipt',
          stage: 'ended',
          result: 'ok',
          output: {
            branch: `cairn/task-${sessionId}`,
            headSha,
            ahead: files.length > 0 ? 1 : 0,
            files,
            pushed: true,
            reason: files.length > 0 ? null : 'no_changes',
          },
        },
      },
    ],
  });
}

describe('Native Peer Swarm v1: todo_board_message, bounce loop, and read-only verifier confinement', () => {
  test('extractBoardMentions and classifyTodoSwarmTier parse handles and size L1/L2/L3 tasks accurately', () => {
    expect(
      extractBoardMentions('Hey @verifier and @Author, ignore user@example.com and ping @chief!', [
        '@Monitor',
      ]),
    ).toEqual(['monitor', 'verifier', 'author', 'chief']);

    expect(
      classifyTodoSwarmTier({
        output: 'info',
        hasRepoWorkspace: false,
        title: 'Quick question',
        spec: 'What time is it?',
      }),
    ).toBeNull();

    expect(
      classifyTodoSwarmTier({
        output: 'code',
        hasRepoWorkspace: true,
        title: 'Fix typo in util',
        spec: 'Change teh to the in format.ts',
      }),
    ).toBe('L1');

    expect(
      classifyTodoSwarmTier({
        output: 'code',
        hasRepoWorkspace: true,
        title: 'Add drawer component',
        spec: 'Implement slide-over UI drawer with light/dark mode and 390px mobile layout',
      }),
    ).toBe('L2');

    expect(
      classifyTodoSwarmTier({
        output: 'code',
        hasRepoWorkspace: true,
        title: 'Drizzle schema migration and UI drawer architecture',
        spec: 'Add SQLite migration, OAR scheduler protocol, and responsive UI drawer with dark mode screenshots',
      }),
    ).toBe('L3');
  });

  test('GET/POST /api/todos/:id/board appends monotonic seq, hydrates attachments & TodoRecord.swarm, and broadcasts todo.board SSE events', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const teamEvents = subscribeTeamEvents(s);
    const now = nowMs();

    s.db
      .insert(projectTable)
      .values({
        id: 'proj-board-api',
        name: 'Board API Project',
        teamId: s.team.id,
        repoKind: 'local',
        localPath: '/tmp/proj-board-api',
      })
      .run();

    s.db
      .insert(todoTable)
      .values({
        id: 'todo-board-1',
        teamId: s.team.id,
        projectId: 'proj-board-api',
        title: 'Build peer board endpoint',
        spec: 'Add board routes',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        v: 1,
      })
      .run();

    const attId = 'att_board_shot_01';
    const storageKey = `${s.team.id}/${attId}.png`;
    s.db
      .insert(attachmentTable)
      .values({
        id: attId,
        todoId: 'todo-board-1',
        teamId: s.team.id,
        createdBy: s.user.id,
        fileName: 'board-proof.png',
        mimeType: 'image/png',
        sizeBytes: 128,
        storageKey,
        grantId: 'grant-board-1',
        scope: 'deliverable',
        status: 'ready',
        createdAt: now,
      })
      .run();

    const emptyRes = await req(s.app, 'GET', '/api/todos/todo-board-1/board');
    expect(emptyRes.status).toBe(200);
    const emptyBoard = todoBoardResponseSchema.parse(await emptyRes.json());
    expect(emptyBoard.head).toBe(0);
    expect(emptyBoard.messages).toEqual([]);

    const post1Res = await req(s.app, 'POST', '/api/todos/todo-board-1/board', {
      body: '@author Please verify mobile 390px layout as well',
      attachmentIds: [attId],
      clientMessageId: 'cm-owner-board-1',
    });
    expect(post1Res.status).toBe(201);
    const posted1 = postTodoBoardMessageResponseSchema.parse(await post1Res.json());
    expect(posted1.head).toBe(1);
    expect(posted1.message).toMatchObject({
      seq: 1,
      todoId: 'todo-board-1',
      senderKind: 'owner',
      mentions: ['author'],
      statusTag: 'note',
      attachmentIds: [attId],
      attachments: [
        expect.objectContaining({
          id: attId,
          fileName: 'board-proof.png',
          mimeType: 'image/png',
          storageKey,
        }),
      ],
    });

    const dupRes = await req(s.app, 'POST', '/api/todos/todo-board-1/board', {
      body: '@author Please verify mobile 390px layout as well',
      attachmentIds: [attId],
      clientMessageId: 'cm-owner-board-1',
    });
    expect(dupRes.status).toBe(201);
    const dupPosted = postTodoBoardMessageResponseSchema.parse(await dupRes.json());
    expect(dupPosted.message.id).toBe(posted1.message.id);
    expect(dupPosted.head).toBe(1);

    const post2Res = await req(s.app, 'POST', '/api/todos/todo-board-1/board', {
      body: '@verifier Check dark theme tokens',
      statusTag: 'note',
    });
    expect(post2Res.status).toBe(201);
    const posted2 = postTodoBoardMessageResponseSchema.parse(await post2Res.json());
    expect(posted2.head).toBe(2);
    expect(posted2.message.seq).toBe(2);

    const deltaRes = await req(s.app, 'GET', '/api/todos/todo-board-1/board?since=1&limit=10');
    expect(deltaRes.status).toBe(200);
    const deltaBoard = todoBoardResponseSchema.parse(await deltaRes.json());
    expect(deltaBoard.head).toBe(2);
    expect(deltaBoard.messages.map((m) => m.seq)).toEqual([2]);

    const todoRes = await req(s.app, 'GET', '/api/todos/todo-board-1');
    expect(todoRes.status).toBe(200);
    const hydratedTodo = (await todoRes.json()) as {
      swarm?: { messageCount: number; lastSeq: number };
    };
    expect(hydratedTodo.swarm).toMatchObject({
      messageCount: 2,
      lastSeq: 2,
    });

    const boardEvents = teamEvents.filter((ev) => ev.type === 'todo.board');
    expect(boardEvents.length).toBe(2);
    expect(todoBoardStreamEventSchema.safeParse(boardEvents[0]).success).toBe(true);
  });

  test('closed-loop L1/L2 peer bounce: author [ready] wakes read-only verifier, [bounce] resumes author without waking Chief, and [done] settles todo and wakes Chief once', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'swarm-runner' });
    const machineToken = 'tok-swarm-runner';
    bindMachineToken(s, machineId, machineToken);
    const dispatchedEvents = subscribeMachineEvents(s, machineId);

    s.db
      .insert(projectTable)
      .values({
        id: 'proj-swarm-loop',
        name: 'Swarm Loop Repo',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'acme/swarm-loop',
        baseBranch: 'main',
      })
      .run();

    const dispatched = await dispatchTool(s)({
      title: 'Implement board pagination endpoint',
      prompt: 'Implement GET /api/todos/:id/board pagination and unit tests.',
      projectId: 'proj-swarm-loop',
      machineId,
      clientMessageId: 'cm-swarm-dispatch-1',
    });
    const todoId = String(dispatched.todoId);
    const authorSessionId = String(dispatched.workerSessionId);
    expect(dispatchedEvents).toHaveLength(1);

    const shotId = 'att_author_shot_1';
    writeFileSync(join(s.attachmentsDir, `${s.team.id}-${shotId}.png`), Buffer.from('fakepng'));
    s.db
      .insert(attachmentTable)
      .values({
        id: shotId,
        todoId,
        teamId: s.team.id,
        createdBy: `oar-session:${authorSessionId}`,
        fileName: 'author-check.png',
        mimeType: 'image/png',
        sizeBytes: 7,
        storageKey: `${s.team.id}-${shotId}.png`,
        grantId: 'grant-shot-1',
        scope: 'deliverable',
        status: 'ready',
        createdAt: nowMs(),
      })
      .run();

    await reportMachineSessionStatus(s, machineToken, authorSessionId, 'active', 1);

    const authorReadyRes = await s.app.request('/api/machine/oar/board/post', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: authorSessionId,
        runEpoch: 1,
        mentions: ['verifier'],
        statusTag: 'ready',
        body: '@verifier Implemented board pagination and verified unit tests.',
        attachmentIds: [shotId],
      }),
    });
    expect(authorReadyRes.status).toBe(200);

    await appendGitReceipt(s, authorSessionId, 1, ['src/board.ts']);
    const authorCompleteRes = await reportMachineSessionStatus(
      s,
      machineToken,
      authorSessionId,
      'completed',
      1,
    );
    expect(authorCompleteRes.status).toBe(200);

    const todoDuringVerify = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
    expect(todoDuringVerify?.phase).toBe('building');
    expect(todoDuringVerify?.hasChanges).toBe(true);
    expect(s.db.select().from(coordinatorInputTable).all()).toHaveLength(0);

    expect(dispatchedEvents).toHaveLength(2);
    const verifierStart = dispatchedEvents[1]!;
    const verifierSessionId = verifierStart.sessionId;
    expect(verifierSessionId).not.toBe(authorSessionId);
    expect(verifierStart.role).toBe('verifier');
    expect(verifierStart.disallowedTools).toEqual([...VERIFIER_DISALLOWED_TOOLS]);
    expect(verifierStart.workspace).toMatchObject({
      readOnly: true,
      sourceBranch: `cairn/task-${authorSessionId}`,
    });

    const verifierRow = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, verifierSessionId))
      .get();
    expect(verifierRow?.kind).toBe('verifier');

    const reclaimDuringVerify = await s.app.request(
      `/api/machines/${machineId}/workspaces/reclaimable?ids=${authorSessionId},${verifierSessionId}`,
      { headers: { authorization: `Bearer ${machineToken}` } },
    );
    expect(reclaimDuringVerify.status).toBe(200);
    expect(
      ((await reclaimDuringVerify.json()) as { conversationIds: string[] }).conversationIds,
    ).toEqual([]);

    await reportMachineSessionStatus(s, machineToken, verifierSessionId, 'active', 1);

    const readAttRes = await s.app.request('/api/machine/oar/attachments/read', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: verifierSessionId,
        runEpoch: 1,
        attachmentId: shotId,
      }),
    });
    expect(readAttRes.status).toBe(200);

    const shipVerifierRes = await req(
      s.app,
      'POST',
      `/api/oar/sessions/${verifierSessionId}/ship`,
      {},
    );
    expect(shipVerifierRes.status).toBeGreaterThanOrEqual(400);

    const bounceRes = await s.app.request('/api/machine/oar/board/post', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: verifierSessionId,
        runEpoch: 1,
        mentions: ['author'],
        statusTag: 'bounce',
        body: '@author Off-by-one when limit=500; clamp limit and add boundary assertion.',
      }),
    });
    expect(bounceRes.status).toBe(200);

    await reportMachineSessionStatus(s, machineToken, verifierSessionId, 'completed', 1);

    expect(s.db.select().from(coordinatorInputTable).all()).toHaveLength(0);
    expect(dispatchedEvents).toHaveLength(3);
    const authorResumeEvent = dispatchedEvents[2]!;
    expect(authorResumeEvent.sessionId).toBe(authorSessionId);
    expect(authorResumeEvent.runEpoch).toBe(2);
    expect(authorResumeEvent.prompt).toContain('Off-by-one when limit=500');

    const bouncedBoard = todoBoardResponseSchema.parse(
      await (await req(s.app, 'GET', `/api/todos/${todoId}/board`)).json(),
    );
    expect(bouncedBoard.summary).toMatchObject({
      stage: 'bounced',
      bounceRound: 1,
    });
    expect(bouncedBoard.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'author', sessionId: authorSessionId, state: 'working' }),
        expect.objectContaining({
          role: 'verifier',
          sessionId: verifierSessionId,
          state: 'sleeping',
          readOnly: true,
        }),
      ]),
    );

    await reportMachineSessionStatus(s, machineToken, authorSessionId, 'active', 2);
    await s.app.request('/api/machine/oar/board/post', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: authorSessionId,
        runEpoch: 2,
        mentions: ['verifier'],
        statusTag: 'ready',
        body: '@verifier Fixed limit=500 boundary and added unit test.',
      }),
    });
    await appendGitReceipt(
      s,
      authorSessionId,
      2,
      ['src/board.ts', 'test/board.test.ts'],
      'b'.repeat(40),
    );
    await reportMachineSessionStatus(s, machineToken, authorSessionId, 'completed', 2);

    expect(dispatchedEvents).toHaveLength(4);
    const verifierResumeEvent = dispatchedEvents[3]!;
    expect(verifierResumeEvent.sessionId).toBe(verifierSessionId);
    expect(verifierResumeEvent.runEpoch).toBe(2);
    expect(verifierResumeEvent.role).toBe('verifier');
    expect(verifierResumeEvent.disallowedTools).toEqual([...VERIFIER_DISALLOWED_TOOLS]);
    expect(verifierResumeEvent.workspace).toMatchObject({
      readOnly: true,
      sourceBranch: `cairn/task-${authorSessionId}`,
    });

    await reportMachineSessionStatus(s, machineToken, verifierSessionId, 'active', 2);
    const approveRes = await s.app.request('/api/machine/oar/board/post', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: verifierSessionId,
        runEpoch: 2,
        mentions: ['chief'],
        statusTag: 'done',
        body: '@chief Verified diff and tests pass cleanly across boundary cases.',
        attachmentIds: [shotId],
      }),
    });
    expect(approveRes.status).toBe(200);
    await reportMachineSessionStatus(s, machineToken, verifierSessionId, 'completed', 2);

    const settledTodo = await (await req(s.app, 'GET', `/api/todos/${todoId}`)).json();
    expect(settledTodo).toMatchObject({
      id: todoId,
      phase: 'done',
      verified: true,
      swarm: expect.objectContaining({
        stage: 'approved',
        bounceRound: 1,
      }),
    });

    const wakes = s.db.select().from(coordinatorInputTable).all();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.content).toContain('Verified diff and tests pass cleanly');
  });

  test('escalates to Chief when verifier bounces exceed maxBounceRounds (3) and routes UI verifier via team review rule', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, {
      name: 'ui-swarm-runner',
    });
    const currentMachine = s.db
      .select()
      .from(machineTable)
      .where(eq(machineTable.id, machineId))
      .get();
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          ...currentMachine!.capabilities!,
          accounts: {
            ...currentMachine!.capabilities?.accounts,
            claude: {
              activeAccountId: 'claude-author',
              accounts: [
                { id: 'claude-author', label: 'Author', state: 'signed-in', paused: false },
              ],
            },
            antigravity: {
              activeAccountId: 'agy-ui-reviewer',
              accounts: [
                { id: 'agy-ui-reviewer', label: 'UI Reviewer', state: 'signed-in', paused: false },
              ],
            },
          },
          antigravity: { installed: true, version: '1.0.0', authenticated: true },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();
    const machineToken = 'tok-ui-swarm-runner';
    bindMachineToken(s, machineId, machineToken);
    const dispatchedEvents = subscribeMachineEvents(s, machineId);

    s.db
      .insert(teamTopModelsTable)
      .values({
        teamId: s.team.id,
        models: JSON.stringify([
          { provider: 'claude-code', modelId: 'claude-sonnet-4-6' },
          { provider: 'antigravity', modelId: 'gemini-3-pro' },
        ]),
        updatedAt: nowMs(),
      })
      .onConflictDoUpdate({
        target: teamTopModelsTable.teamId,
        set: {
          models: JSON.stringify([
            { provider: 'claude-code', modelId: 'claude-sonnet-4-6' },
            { provider: 'antigravity', modelId: 'gemini-3-pro' },
          ]),
          updatedAt: nowMs(),
        },
      })
      .run();

    s.db
      .insert(routingRuleTable)
      .values({
        id: 'rule-ui-review',
        teamId: s.team.id,
        use: 'review',
        provider: 'antigravity',
        modelId: 'gemini-3-pro',
        thinkingLevel: null,
        machineId,
        requiredCapabilities: null,
        seededFromAgentId: null,
        createdAt: nowMs(),
        updatedAt: nowMs(),
      })
      .run();

    s.db
      .insert(projectTable)
      .values({
        id: 'proj-ui-swarm',
        name: 'UI Swarm Repo',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'acme/ui-swarm',
        baseBranch: 'main',
      })
      .run();

    const dispatched = await dispatchTool(s)({
      title: 'Redesign mobile 390px drawer layout',
      prompt: 'Update UI drawer CSS tokens and dark mode layout.',
      projectId: 'proj-ui-swarm',
      machineId,
    });
    const todoId = String(dispatched.todoId);
    const authorSessionId = String(dispatched.workerSessionId);

    for (let round = 1; round <= 4; round += 1) {
      await reportMachineSessionStatus(s, machineToken, authorSessionId, 'active', round);
      await appendGitReceipt(s, authorSessionId, round, ['apps/web/src/drawer.tsx']);
      await reportMachineSessionStatus(s, machineToken, authorSessionId, 'completed', round);

      const verifierEvent = [...dispatchedEvents]
        .reverse()
        .find((ev) => ev.role === 'verifier' && ev.runEpoch === round);
      expect(verifierEvent).toBeDefined();
      if (round === 1) {
        expect(verifierEvent?.runtime).toBe('antigravity');
      }
      const verifierSessionId = verifierEvent!.sessionId;

      await reportMachineSessionStatus(s, machineToken, verifierSessionId, 'active', round);
      await s.app.request('/api/machine/oar/board/post', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${machineToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          sessionId: verifierSessionId,
          runEpoch: round,
          mentions: ['author'],
          statusTag: 'bounce',
          body: `@author Bounce #${round}: 390px horizontal overflow remains.`,
        }),
      });
      await reportMachineSessionStatus(s, machineToken, verifierSessionId, 'completed', round);

      if (round <= 3) {
        expect(s.db.select().from(coordinatorInputTable).all()).toHaveLength(0);
      }
    }

    const wakes = s.db.select().from(coordinatorInputTable).all();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.content).toContain('Bounce #4');
    const board = todoBoardResponseSchema.parse(
      await (await req(s.app, 'GET', `/api/todos/${todoId}/board`)).json(),
    );
    expect(board.summary?.stage).toBe('escalated');
    expect(board.summary?.bounceRound).toBe(4);
  });

  test('owner POST /api/todos/:id/board steers @author/@verifier mid-run, serves /api/machine/oar/board/read deltas, and blocks archived projects', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'owner-steer-runner' });
    const machineToken = 'tok-owner-steer-runner';
    bindMachineToken(s, machineId, machineToken);
    const dispatchedEvents = subscribeMachineEvents(s, machineId);

    s.db
      .insert(projectTable)
      .values({
        id: 'proj-owner-steer',
        name: 'Owner Steer Repo',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'acme/owner-steer',
        baseBranch: 'main',
      })
      .run();

    const dispatched = await dispatchTool(s)({
      title: 'Add board composer steering',
      prompt: 'Implement owner mid-run board steering.',
      projectId: 'proj-owner-steer',
      machineId,
    });
    const todoId = String(dispatched.todoId);
    const authorSessionId = String(dispatched.workerSessionId);

    await reportMachineSessionStatus(s, machineToken, authorSessionId, 'active', 1);
    await appendGitReceipt(s, authorSessionId, 1, ['src/composer.ts']);
    await reportMachineSessionStatus(s, machineToken, authorSessionId, 'completed', 1);

    const verifierEvent = dispatchedEvents.find((ev) => ev.role === 'verifier');
    expect(verifierEvent).toBeDefined();
    const verifierSessionId = verifierEvent!.sessionId;
    await reportMachineSessionStatus(s, machineToken, verifierSessionId, 'active', 1);

    const machineReadRes = await s.app.request('/api/machine/oar/board/read', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${machineToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: verifierSessionId,
        runEpoch: 1,
        since: 0,
      }),
    });
    expect(machineReadRes.status).toBe(200);
    const machineBoard = todoBoardResponseSchema.parse(await machineReadRes.json());
    expect(machineBoard.head).toBe(1);
    expect(machineBoard.messages[0]?.statusTag).toBe('ready');

    const ownerSteerRes = await req(s.app, 'POST', `/api/todos/${todoId}/board`, {
      body: '@author Also handle Escape key to close the drawer',
    });
    expect(ownerSteerRes.status).toBe(201);
    const resumedAuthor = dispatchedEvents.find(
      (ev) => ev.sessionId === authorSessionId && ev.runEpoch === 2,
    );
    expect(resumedAuthor?.prompt).toContain('Escape key');

    s.db
      .update(projectTable)
      .set({ archivedAt: nowMs() })
      .where(eq(projectTable.id, 'proj-owner-steer'))
      .run();
    const archivedPostRes = await req(s.app, 'POST', `/api/todos/${todoId}/board`, {
      body: '@verifier blocked on archived project',
    });
    expect(archivedPostRes.status).toBeGreaterThanOrEqual(400);

    const missingTodoRes = await req(s.app, 'GET', '/api/todos/nonexistent-todo-id/board');
    expect(missingTodoRes.status).toBe(404);
  });

  test('omits stale authoring swarm summary when a dispatched repo task settles to done with zero repo changes and zero board messages', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'zero-diff-runner' });
    const machineToken = 'tok-zero-diff-runner';
    bindMachineToken(s, machineId, machineToken);
    subscribeMachineEvents(s, machineId);

    s.db
      .insert(projectTable)
      .values({
        id: 'proj-zero-diff',
        name: 'Zero Diff Repo',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'acme/zero-diff',
        baseBranch: 'main',
      })
      .run();

    const dispatched = await dispatchTool(s)({
      title: 'Check README formatting',
      prompt: 'Inspect README and answer if anything needs changing.',
      projectId: 'proj-zero-diff',
      machineId,
    });
    const todoId = String(dispatched.todoId);
    const authorSessionId = String(dispatched.workerSessionId);

    await reportMachineSessionStatus(s, machineToken, authorSessionId, 'active', 1);
    await appendGitReceipt(s, authorSessionId, 1, []);
    await reportMachineSessionStatus(s, machineToken, authorSessionId, 'completed', 1);

    const settledRes = await req(s.app, 'GET', `/api/todos/${todoId}`);
    expect(settledRes.status).toBe(200);
    const settledTodo = (await settledRes.json()) as {
      phase: string;
      hasChanges: boolean;
      swarm?: unknown;
    };
    expect(settledTodo.phase).toBe('done');
    expect(settledTodo.hasChanges).toBe(false);
    expect(settledTodo.swarm).toBeUndefined();
  });

  test('sets todo.hasChanges=true when a single-worker OAR task settles with committed branch changes', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'single-diff-runner' });
    const machineToken = 'tok-single-diff-runner';
    bindMachineToken(s, machineId, machineToken);
    subscribeMachineEvents(s, machineId);

    s.db
      .insert(projectTable)
      .values({
        id: 'proj-single-diff',
        name: 'Single Diff Repo',
        teamId: s.team.id,
        repoKind: 'github',
        githubRepo: 'acme/single-diff',
        baseBranch: 'main',
      })
      .run();

    const dispatched = await dispatchTool(s)({
      title: 'Fix typo in README',
      prompt: 'Fix typo in README.',
      projectId: 'proj-single-diff',
      machineId,
    });
    const todoId = String(dispatched.todoId);
    const authorSessionId = String(dispatched.workerSessionId);
    s.db.delete(todoSwarmState).where(eq(todoSwarmState.todoId, todoId)).run();

    await reportMachineSessionStatus(s, machineToken, authorSessionId, 'active', 1);
    await appendGitReceipt(s, authorSessionId, 1, ['README.md']);
    await reportMachineSessionStatus(s, machineToken, authorSessionId, 'completed', 1);

    const settledRes = await req(s.app, 'GET', `/api/todos/${todoId}`);
    expect(settledRes.status).toBe(200);
    const settledTodo = (await settledRes.json()) as { phase: string; hasChanges: boolean };
    expect(settledTodo.phase).toBe('done');
    expect(settledTodo.hasChanges).toBe(true);
  });
});
