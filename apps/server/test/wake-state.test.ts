import { join } from 'node:path';
import type { RawEvent, Runtime } from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { startCoordinator } from '../src/coordinator/index.js';
import {
  coordinatorInput,
  project as projectTable,
  provider as providerTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { settleWakePrompt } from '../src/services/chief/prompts.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/chief-store.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/oar-coordinator-runtime.js';
import { enqueueCoalescedWorkerWake } from '../src/services/oar-worker-wake-coalesce.js';
import { getTodo } from '../src/services/todo-read.js';
import { bootServer, seedRoute } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) {
    await dispose();
  }
});

describe('wake text is rendered from the todo as it is when the turn is claimed', () => {
  test('a settle wake built while done reads stopped after the todo is stopped before the claim', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const teamId = s.team.id;
    const now = nowMs();
    const chiefDeps = {
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      user: s.user,
    };
    const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, teamId)).id;
    seedRoute(s, 'coordinator', { provider: 'stub-gw', modelId: 'stub-model' });
    s.db
      .insert(providerTable)
      .values({
        id: `provider-${newRecordId()}`,
        teamId,
        kind: 'custom',
        providerId: 'stub-gw',
        label: 'Stub Gateway',
        baseUrl: 'http://127.0.0.1:9/v1',
        api: 'openai-completions',
        authHeader: false,
        compat: { supportsDeveloperRole: false },
        models: [{ id: 'stub-model', name: 'stub-model' }],
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db.insert(projectTable).values({ id: 'p-claim', teamId, name: 'Cairn' }).run();
    const sessionId = `sess-${newRecordId()}`;
    const todoId = `todo-${newRecordId()}`;
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId,
        kind: 'worker',
        runtime: 'pi',
        status: 'completed',
        epochCursors: {},
        parentChiefThreadId: threadId,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId,
        projectId: 'p-claim',
        title: '排查状态不一致',
        spec: '',
        phase: 'done',
        phaseAt: now,
        seqNum: 134,
        orderIndex: 1,
        latestBuildId: sessionId,
        hasChanges: true,
      })
      .run();

    const built = getTodo(chiefDeps, todoId);
    if (built === null) throw new Error('todo missing');
    const { stepId } = enqueueCoalescedWorkerWake(chiefDeps, threadId, {
      todoId,
      sessionId,
      status: 'completed',
      body: settleWakePrompt(s.db, built),
      scopeProjectId: 'p-claim',
    });
    expect(stepId).not.toBe('');

    s.db
      .update(todoTable)
      .set({ phase: 'stopped', phaseAt: now + 5 })
      .where(eq(todoTable.id, todoId))
      .run();
    s.db
      .update(sessionTable)
      .set({ ship: { state: 'shipping', target: 'main', at: now + 4 } })
      .where(eq(sessionTable.id, sessionId))
      .run();

    const prompts: string[] = [];
    const basePiRuntime = createCoordinatorRuntimeRegistry().get('pi');
    const fakeRuntime: Runtime = {
      ...basePiRuntime,
      async installation() {
        return { kind: 'available', via: 'bundled' } as const;
      },
      async session() {
        let nextSeq = 0;
        const observers = new Set<(record: RawEvent) => void>();
        const emit = (record: RawEvent) => {
          for (const observer of observers) observer(record);
        };
        const queryIdle = () => ({
          value: { kind: 'idle' as const },
          freshness: 'live' as const,
          seq: nextSeq,
        });
        const queryNull = () => ({ value: null, freshness: 'live' as const, seq: nextSeq });
        const acceptedOutcome = (seq: number) => ({
          kind: 'accepted' as const,
          inputId: `fake-input-${seq}`,
          seq,
          requestId: `fake-req-${seq}`,
          request: {
            kind: 'request' as const,
            id: `fake-req-${seq}`,
            seq,
            receivedAt: Date.now(),
            sessionId: 'fake-coord-sess-s229',
            agentPath: [],
            direction: 'toRuntime' as const,
            body: { kind: 'native' as const, type: 'control', native: {} },
          },
          response: {
            kind: 'response' as const,
            requestId: `fake-req-${seq}`,
            seq,
            receivedAt: Date.now(),
            sessionId: 'fake-coord-sess-s229',
            agentPath: [],
            body: { kind: 'answered' as const, native: {} },
          },
        });
        return {
          id: 'fake-coord-sess-s229',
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
          rawEvents(observer: (record: RawEvent) => void) {
            observers.add(observer);
            return () => {
              observers.delete(observer);
            };
          },
          events() {
            return () => {};
          },
          async prompt(input: string) {
            prompts.push(input);
            const text = '<noop/>';
            emit({
              kind: 'frame',
              seq: nextSeq++,
              receivedAt: Date.now(),
              sessionId: 'fake-coord-sess-s229',
              agentPath: [],
              body: {
                type: 'assistant',
                native: {},
                events: [
                  { kind: 'text_delta', text },
                  { kind: 'turn_ended', outcome: { kind: 'completed' } },
                ],
              },
            });
            return acceptedOutcome(nextSeq);
          },
          async queue() {
            return acceptedOutcome(nextSeq);
          },
          async abort() {
            return acceptedOutcome(nextSeq);
          },
          async deliver() {
            return {
              landed: 'steered' as const,
              inputId: 'fake-deliver-id',
              result: acceptedOutcome(nextSeq),
            };
          },
          async steerOrQueue() {
            return { landed: 'queued' as const, result: acceptedOutcome(nextSeq) };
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
            seq: nextSeq,
          }),
          contextUsage: queryNull,
          status: queryIdle,
          records: () => [],
          graph: () => ({ nodes: [], edges: [] }),
          async dispose() {},
        };
      },
    };

    const coordinator = startCoordinator({
      machine: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        box: s.secretBox,
        user: s.user,
        vapidKeys: s.vapidKeys,
        reposDir: s.reposDir,
        workspacesDir: s.workspacesDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        dataDir: s.dataDir,
        mcpConfigPath: s.ctx.mcpConfigPath,
        convHub: s.convHub,
        githubFetch: s.ctx.githubFetch,
      },
      storageDir: join(s.dataDir, 'coordinator'),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      oarRegistry: createCoordinatorRuntimeRegistry({ overrides: { pi: fakeRuntime } }),
      disableAutoSuggestions: true,
      tickMs: 60_000,
    });
    disposables.push(() => coordinator.close());

    coordinator.wake(threadId);
    await coordinator.idle();

    const wake = prompts.find((p) => p.includes(`watch:${todoId}`)) ?? '';
    expect(wake).toContain('当前状态是 stopped，不是 done，不能说完成');
    expect(wake).not.toContain('已完成（done）');
    expect(wake).toContain('正在合并到 main，尚未完成');
    expect(wake).not.toContain('⟦wake:');
    expect(s.db.select().from(coordinatorInput).all().length).toBeGreaterThan(0);
  });
});
