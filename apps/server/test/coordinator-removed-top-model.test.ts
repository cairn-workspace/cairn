import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AvailableInstallation, RawEvent, Runtime, SessionOptions } from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { writeTopModels } from '../src/accounts/providers/top-models.js';
import {
  chief as chiefTable,
  chiefMessage as chiefMessageTable,
  chiefThread as chiefThreadTable,
  coordinatorInput as coordinatorInputTable,
  machine as machineTable,
  project as projectTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { writeMemoryDocumentAtomic } from '../src/memory/memory-files.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

function seedThread(server: TestServer, threadId: string, chiefId: string, projectId?: string) {
  const ts = nowMs();
  server.db
    .insert(chiefTable)
    .values({
      id: chiefId,
      teamId: server.team.id,
      userId: server.user.id,
      createdAt: ts,
    })
    .onConflictDoNothing()
    .run();
  server.db
    .insert(chiefThreadTable)
    .values({
      id: threadId,
      chiefId,
      teamId: server.team.id,
      userId: server.user.id,
      projectId: projectId ?? null,
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: ts,
      title: threadId,
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
}

function seedOwnerMessage(
  server: TestServer,
  input: {
    readonly threadId: string;
    readonly msgId: string;
    readonly inputId: string;
    readonly stepId: string;
    readonly text: string;
    readonly projectId?: string;
  },
) {
  const now = nowMs();
  server.db
    .insert(chiefMessageTable)
    .values({
      id: input.msgId,
      threadId: input.threadId,
      projectId: input.projectId ?? null,
      role: 'user',
      content: { kind: 'text', text: input.text },
      createdAt: now,
    })
    .run();
  server.db
    .insert(coordinatorInputTable)
    .values({
      id: input.inputId,
      threadId: input.threadId,
      stepId: input.stepId,
      kind: 'initial',
      state: 'pending',
      content: input.text,
      ownerMessageIds: [input.msgId],
      createdAt: now,
    })
    .run();
}

function seedRunnerWithModels(server: TestServer, name: string): string {
  const machineId = insertMachine(server, { name });
  const existing = server.db
    .select({ capabilities: machineTable.capabilities })
    .from(machineTable)
    .where(eq(machineTable.id, machineId))
    .get();
  server.db
    .update(machineTable)
    .set({
      capabilities: {
        ...(existing?.capabilities ?? {}),
        runtimes: [
          {
            runtime: 'antigravity',
            installState: 'available',
            authState: 'logged_in',
            models: [{ id: 'gemini-pro', name: 'Gemini Pro' }],
          },
          {
            runtime: 'codebuddy',
            installState: 'available',
            authState: 'logged_in',
            models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }],
          },
        ],
      } as NonNullable<typeof machineTable.$inferSelect.capabilities>,
    })
    .where(eq(machineTable.id, machineId))
    .run();
  const events: unknown[] = [];
  const release = server.machineHub.subscribeMachine(server.team.id, machineId, (event) => {
    events.push(event);
  });
  disposables.push(release);
  return machineId;
}

function createFakeCoordinatorRuntime() {
  const openedSessions: Array<{
    sessionId: string;
    resumed: boolean;
    appendSystemPrompt?: string;
  }> = [];
  const prompts: Array<{ sessionId: string; text: string }> = [];
  let sessionCounter = 0;

  const baseRuntime = createCoordinatorRuntimeRegistry().get('pi');
  const runtime: Runtime = {
    ...baseRuntime,
    id: 'pi',
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_inst: AvailableInstallation, options: SessionOptions) {
      sessionCounter += 1;
      const resumed = typeof options.resume === 'string' && options.resume.trim() !== '';
      const sessionId = resumed ? options.resume!.trim() : `top-model-sess-${sessionCounter}`;
      openedSessions.push({
        sessionId,
        resumed,
        ...(options.appendSystemPrompt !== undefined
          ? { appendSystemPrompt: options.appendSystemPrompt }
          : {}),
      });
      const observers = new Set<(record: RawEvent) => void>();
      let seq = 0;
      const queryIdle = () => ({ value: { kind: 'idle' as const }, freshness: 'live' as const, seq });
      const queryNull = () => ({ value: null, freshness: 'live' as const, seq });
      const acceptedOutcome = (s: number) => ({
        kind: 'accepted' as const,
        inputId: `in-${s}`,
        seq: s,
        requestId: `req-${s}`,
        request: {
          kind: 'request' as const,
          id: `req-${s}`,
          seq: s,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          direction: 'toRuntime' as const,
          body: { kind: 'native' as const, type: 'control', native: {} },
        },
        response: {
          kind: 'response' as const,
          requestId: `req-${s}`,
          seq: s,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: { kind: 'answered' as const, native: {} },
        },
      });
      const emit = (events: Extract<RawEvent, { kind: 'frame' }>['body']['events']) => {
        for (const observer of observers) {
          observer({
            kind: 'frame',
            seq: seq++,
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: { type: 'assistant', native: {}, events },
          });
        }
      };

      return {
        id: sessionId,
        placement: null,
        capabilities: {
          steer: false,
          queue: { durable: false },
          withdraw: false,
          stopTask: false,
          compact: false,
          askUser: false,
          goal: false,
          attribution: 'none' as const,
          images: false,
        },
        rawEvents(fn: (record: RawEvent) => void) {
          observers.add(fn);
          return () => {
            observers.delete(fn);
          };
        },
        events() {
          return () => {};
        },
        async queue() {
          return acceptedOutcome(seq);
        },
        async deliver() {
          return { landed: 'queued' as const, inputId: 'in-1', result: acceptedOutcome(seq) };
        },
        async prompt(text: string) {
          prompts.push({ sessionId, text });
          queueMicrotask(() => {
            emit([
              { kind: 'text_delta', text: 'ok' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          });
          return acceptedOutcome(seq);
        },
        async steerOrQueue() {
          return { landed: 'queued' as const, result: acceptedOutcome(seq) };
        },
        async abort() {
          return acceptedOutcome(seq);
        },
        model: queryNull,
        effort: queryNull,
        serviceTier: queryNull,
        usage: () => ({
          value: {
            total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            byAgent: [],
            unattributed: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          },
          freshness: 'live' as const,
          seq,
        }),
        contextUsage: queryNull,
        status: queryIdle,
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        async dispose() {},
      };
    },
  };

  return { runtime, openedSessions, prompts };
}

function makeDispatchTool(
  server: TestServer,
  opts: {
    readonly threadId: string;
    readonly ownerMessageIds?: readonly string[];
    readonly turnPrompt?: string;
    readonly projectId?: string | null;
  },
) {
  const tools = buildCoordinatorMcpTools({
    db: server.db,
    store: oarStreamStoreOf(server.ctx),
    machineHub: server.machineHub,
    secretBox: server.secretBox,
    hub: server.hub,
    convHub: server.convHub,
    user: server.user,
    dataDir: server.dataDir,
    teamId: server.team.id,
    sessionId: 'coord-session-top-models-guard',
    threadId: opts.threadId,
    projectId: opts.projectId ?? null,
    attachmentsDir: server.attachmentsDir,
    ...(opts.ownerMessageIds !== undefined ? { turnOwnerMessageIds: () => opts.ownerMessageIds! } : {}),
    ...(opts.turnPrompt !== undefined ? { turnPrompt: () => opts.turnPrompt! } : {}),
  });
  const tool = tools.find((entry) => entry.name === 'dispatch_task');
  if (tool === undefined) throw new Error('dispatch_task is not offered');
  return async (args: Record<string, unknown>) =>
    (await tool.invoke(args)) as Record<string, unknown>;
}

describe('removed 常用模型 (team_top_models) sync & dispatch guard (#9480)', () => {
  test('warm Coordinator session receives turn-tail update when a model is removed or cleared, preserving appendSystemPrompt prefix', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const threadId = 'thread-warm-top-models';
    seedThread(server, threadId, 'chief-warm-top-models');

    writeTopModels(server.db, server.team.id, [
      { provider: 'antigravity', modelId: 'gemini-pro', thinkingLevel: null },
      {
        provider: 'codebuddy',
        modelId: 'deepseek-v4.1-flash',
        thinkingLevel: null,
        roleNote: '适合快速编码任务',
      },
    ]);

    const fake = createFakeCoordinatorRuntime();
    const streamsDir = join(server.dataDir, 'streams');
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir }),
      streamsDir,
      attachmentsDir: server.attachmentsDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1',
      messageId: 'tm-1',
    });
    expect(fake.openedSessions).toHaveLength(1);
    expect(fake.openedSessions[0]?.appendSystemPrompt).toContain('antigravity/gemini-pro');
    expect(fake.openedSessions[0]?.appendSystemPrompt).toContain('codebuddy/deepseek-v4.1-flash');
    expect(fake.prompts[0]?.text).not.toContain('[Team Top Models');

    writeTopModels(server.db, server.team.id, [
      { provider: 'antigravity', modelId: 'gemini-pro', thinkingLevel: null },
    ]);

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 2',
      messageId: 'tm-2',
    });
    expect(fake.openedSessions).toHaveLength(1);
    expect(fake.prompts[1]?.text).toContain('[Team Top Models (常用模型) updated');
    expect(fake.prompts[1]?.text).toContain('codebuddy/deepseek-v4.1-flash');
    expect(fake.prompts[1]?.text).toContain('antigravity/gemini-pro');

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 3',
      messageId: 'tm-3',
    });
    expect(fake.prompts[2]?.text).not.toContain('[Team Top Models');

    writeTopModels(server.db, server.team.id, []);

    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 4',
      messageId: 'tm-4',
    });
    expect(fake.openedSessions).toHaveLength(1);
    expect(fake.prompts[3]?.text).toContain('[Team Top Models (常用模型) updated');
    expect(fake.prompts[3]?.text).toContain('empty');
    expect(fake.prompts[3]?.text).toContain('omit `model`');
    expect(fake.prompts[3]?.text).toContain('antigravity/gemini-pro');
  });

  test('resumed legacy Coordinator session without .top-models.json still detects removed 常用模型 from saved system prompt', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const threadId = 'thread-resume-top-models';
    seedThread(server, threadId, 'chief-resume-top-models');

    writeTopModels(server.db, server.team.id, [
      { provider: 'codebuddy', modelId: 'deepseek-v4.1-flash', thinkingLevel: null },
    ]);

    const fake1 = createFakeCoordinatorRuntime();
    const streamsDir = join(server.dataDir, 'streams');
    const store1 = new OarStreamStore({ db: server.db, streamsDir });
    const supervisor1 = new OarCoordinatorSupervisor({
      db: server.db,
      store: store1,
      streamsDir,
      attachmentsDir: server.attachmentsDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake1.runtime } }),
      defaultRuntime: 'pi',
    });

    await supervisor1.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 1 before restart',
      messageId: 'tr-1',
    });
    const sessionId = supervisor1.getThreadSessionId(threadId);
    expect(sessionId).toBeTruthy();
    const initialSystemPrompt = fake1.openedSessions[0]?.appendSystemPrompt;
    expect(initialSystemPrompt).toContain('codebuddy/deepseek-v4.1-flash');

    await supervisor1.disposeAll();

    // Simulate pre-fix live session: remove the model and delete any .top-models.json sidecar.
    writeTopModels(server.db, server.team.id, []);
    const sidecarPath = join(streamsDir, `${sessionId}.top-models.json`);
    if (existsSync(sidecarPath)) rmSync(sidecarPath);

    const fake2 = createFakeCoordinatorRuntime();
    const store2 = new OarStreamStore({ db: server.db, streamsDir });
    const supervisor2 = new OarCoordinatorSupervisor({
      db: server.db,
      store: store2,
      streamsDir,
      attachmentsDir: server.attachmentsDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: fake2.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor2.disposeAll());

    await supervisor2.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'turn 2 after restart',
      messageId: 'tr-2',
    });

    expect(fake2.openedSessions).toHaveLength(1);
    expect(fake2.openedSessions[0]?.resumed).toBe(true);
    expect(fake2.openedSessions[0]?.appendSystemPrompt).toBe(initialSystemPrompt);
    expect(fake2.prompts[0]?.text).toContain('[Team Top Models (常用模型) updated');
    expect(fake2.prompts[0]?.text).toContain('codebuddy/deepseek-v4.1-flash');
    expect(fake2.prompts[0]?.text).toContain('empty');
  });

  test('dispatch_task rejects cancelled 常用模型 unless authorized by owner chat, mention, or exact active memory/project instruction', async () => {
    const server = bootServer({ authToken: 'owner-token-top-model-guard' });
    disposables.push(() => server.dispose());
    const machineId = seedRunnerWithModels(server, 'guard-runner');
    const threadId = 'chief-model-guard';
    const projectId = 'proj-model-guard';
    server.db
      .insert(projectTable)
      .values({
        id: projectId,
        name: 'Guard Project',
        teamId: server.team.id,
        repoKind: 'local',
        localPath: '/srv/guard-project',
      })
      .run();
    seedThread(server, threadId, 'chief-guard-1', projectId);

    const ownerText = '新增 D12 评测用例：点名机器必须指定';
    seedOwnerMessage(server, {
      threadId,
      msgId: 'msg-plain',
      inputId: 'in-plain',
      stepId: 'step-plain',
      text: ownerText,
      projectId,
    });

    // Unrelated MEMORY.md mention of bare provider word must NOT authorize a removed model.
    writeMemoryDocumentAtomic(
      { dataDir: server.dataDir, db: server.db },
      {
        scope: { teamId: server.team.id, projectId: null },
        relPath: 'MEMORY.md',
        content: '- codebuddy usage tracking bug already investigated',
        actor: 'owner',
      },
    );

    writeTopModels(server.db, server.team.id, [
      { provider: 'antigravity', modelId: 'gemini-pro', thinkingLevel: null },
    ]);

    const dispatchPlain = makeDispatchTool(server, {
      threadId,
      projectId,
      ownerMessageIds: ['msg-plain'],
      turnPrompt: ownerText,
    });

    await expect(
      dispatchPlain({
        title: 'D12 eval case',
        model: 'codebuddy/deepseek-v4.1-flash',
        machineId,
      }),
    ).rejects.toThrow(/常用模型.*antigravity\/gemini-pro/i);

    await expect(
      dispatchPlain({
        title: 'D12 eval case',
        model: 'codebuddy/deepseek-v4.1-flash',
        machineId,
        start: false,
      }),
    ).rejects.toThrow(/常用模型.*antigravity\/gemini-pro/i);

    // Clear all 常用模型 -> rejection notes list is empty and advises omitting model.
    writeTopModels(server.db, server.team.id, []);
    await expect(
      dispatchPlain({
        title: 'D12 eval case',
        model: 'codebuddy/deepseek-v4.1-flash',
        machineId,
      }),
    ).rejects.toThrow(/empty|no 常用模型/i);

    // Omitting model works.
    const omitted = await dispatchPlain({
      title: 'D12 eval omitted',
      machineId,
    });
    expect(omitted.workerSessionId).toBeTruthy();

    // Model still in 常用模型 works.
    writeTopModels(server.db, server.team.id, [
      { provider: 'antigravity', modelId: 'gemini-pro', thinkingLevel: null },
    ]);
    const inTop = await dispatchPlain({
      title: 'D12 eval top',
      prompt: 'Run check with current favorite.',
      model: 'antigravity/gemini-pro',
      machineId,
    });
    expect(inTop.model).toBe('antigravity/gemini-pro');

    // Plain-text owner mention allows the removed model.
    const namedThread = 'chief-model-guard-named';
    seedThread(server, namedThread, 'chief-guard-named', projectId);
    const namedText = '用 deepseek 跑一下这个检查';
    seedOwnerMessage(server, {
      threadId: namedThread,
      msgId: 'msg-named',
      inputId: 'in-named',
      stepId: 'step-named',
      text: namedText,
      projectId,
    });
    const dispatchNamed = makeDispatchTool(server, {
      threadId: namedThread,
      projectId,
      ownerMessageIds: ['msg-named'],
      turnPrompt: namedText,
    });
    const namedRes = await dispatchNamed({
      title: 'Named plain text',
      model: 'codebuddy/deepseek-v4.1-flash',
      machineId,
    });
    expect(namedRes.model).toBe('codebuddy/deepseek-v4.1-flash');

    // @-mention allows the removed model.
    const mentionThread = 'chief-model-guard-mention';
    seedThread(server, mentionThread, 'chief-guard-mention', projectId);
    const mentionText = '用 [DeepSeek](model:codebuddy/deepseek-v4.1-flash) 跑一下';
    seedOwnerMessage(server, {
      threadId: mentionThread,
      msgId: 'msg-mention',
      inputId: 'in-mention',
      stepId: 'step-mention',
      text: mentionText,
      projectId,
    });
    const dispatchMention = makeDispatchTool(server, {
      threadId: mentionThread,
      projectId,
      ownerMessageIds: ['msg-mention'],
      turnPrompt: mentionText,
    });
    const mentionRes = await dispatchMention({
      title: 'Named mention',
      model: 'codebuddy/deepseek-v4.1-flash',
      machineId,
    });
    expect(mentionRes.model).toBe('codebuddy/deepseek-v4.1-flash');

    // Exact active MEMORY.md line authorizes it.
    writeMemoryDocumentAtomic(
      { dataDir: server.dataDir, db: server.db },
      {
        scope: { teamId: server.team.id, projectId: null },
        relPath: 'MEMORY.md',
        content: '- Eval tasks use codebuddy/deepseek-v4.1-flash',
        actor: 'owner',
      },
    );
    const memRes = await dispatchPlain({
      title: 'Memory authorized',
      prompt: 'Run check authorized by memory.',
      model: 'codebuddy/deepseek-v4.1-flash',
      machineId,
    });
    expect(memRes.model).toBe('codebuddy/deepseek-v4.1-flash');

    // Exact project.instructions line authorizes it even after clearing MEMORY.md.
    writeMemoryDocumentAtomic(
      { dataDir: server.dataDir, db: server.db },
      {
        scope: { teamId: server.team.id, projectId: null },
        relPath: 'MEMORY.md',
        content: '- [已废弃] old rule codebuddy/deepseek-v4.1-flash',
        actor: 'owner',
      },
    );
    await expect(
      dispatchPlain({
        title: 'Stale memory denied',
        prompt: 'Run check with stale memory.',
        model: 'codebuddy/deepseek-v4.1-flash',
        machineId,
      }),
    ).rejects.toThrow(/常用模型/);

    server.db
      .update(projectTable)
      .set({ instructions: 'Default eval model: codebuddy/deepseek-v4.1-flash' })
      .where(eq(projectTable.id, projectId))
      .run();
    const projRes = await dispatchPlain({
      title: 'Project instruction authorized',
      prompt: 'Run check authorized by project instruction.',
      model: 'codebuddy/deepseek-v4.1-flash',
      machineId,
    });
    expect(projRes.model).toBe('codebuddy/deepseek-v4.1-flash');
  });
});
