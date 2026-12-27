import { join } from 'node:path';
import type { AvailableInstallation, Runtime, SessionOptions } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

type PromptOutcome =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'rejected'; readonly code: string; readonly reason: string };

function createBusyRaceRuntime(
  onPrompt: (input: string, callIndex: number, emit: (events: unknown[]) => void) => PromptOutcome,
): { readonly runtime: Runtime; readonly promptCalls: () => number } {
  let calls = 0;
  const runtime = {
    id: 'claude',
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      const sessionId = options.resume ?? 'native-busy-race-1';
      const observers = new Set<(record: object) => void>();
      let seq = 0;
      const emit = (events: unknown[]) => {
        for (const observer of observers) {
          observer({
            kind: 'frame',
            seq: seq++,
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: { type: 'assistant', events },
          });
        }
      };
      return {
        id: sessionId,
        capabilities: {
          prompt: 'native',
          queue: 'none',
          steer: 'none',
          interrupt: 'none',
          abort: 'native',
          fork: 'none',
          compact: 'none',
          withdraw: 'none',
          answerQuestion: 'none',
          setModel: 'none',
          setEffort: 'none',
          inputImages: 'none',
        },
        async prompt(input: string) {
          const callIndex = calls;
          calls += 1;
          return onPrompt(input, callIndex, emit);
        },
        async deliver() {
          return { kind: 'rejected', code: 'unsupported', reason: 'no deliver' };
        },
        async abort() {
          return { kind: 'accepted' };
        },
        rawEvents(observer: (record: object) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        async dispose() {
          observers.clear();
        },
      };
    },
  } as unknown as Runtime;
  return { runtime, promptCalls: () => calls };
}

async function setupSupervisor(
  runtime: Runtime,
  overrides: {
    readonly busyPromptRetryBudgetMs?: number;
    readonly busyPromptRetryDelayMs?: number;
  } = {},
) {
  const s = await bootServer();
  disposables.push(() => s.dispose());
  const teamId = s.team.id;
  const threadId = `thread-busy-${nowMs()}`;
  const now = nowMs();
  s.db
    .insert(chief)
    .values({ id: 'chief-busy', userId: s.user.id, teamId, watches: [], wakes: [], createdAt: now })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: 'chief-busy',
      userId: s.user.id,
      teamId,
      projectId: null,
      title: 'Busy race test',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'claude',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
    })
    .run();
  const streamsDir = join(s.dataDir, 'streams');
  const supervisor = new OarCoordinatorSupervisor({
    box: s.secretBox,
    db: s.db,
    store: new OarStreamStore({ db: s.db, streamsDir }),
    streamsDir,
    attachmentsDir: s.attachmentsDir,
    machineHub: s.machineHub,
    registry: createCoordinatorRuntimeRegistry({ overrides: { claude: runtime } }),
    defaultRuntime: 'claude',
    loadAppendSystemPrompt: () => 'SYSTEM: Cairn Coordinator protocol',
    ...overrides,
  });
  disposables.push(() => supervisor.disposeAll());
  return { supervisor, teamId, threadId };
}

describe('OarCoordinatorSupervisor prompt busy retry (#7579)', () => {
  test('waits and retries when runtime returns busy while previous turn finishes teardown', async () => {
    let secondTurnBusyLeft = 2;
    const { runtime, promptCalls } = createBusyRaceRuntime((_input, callIndex, emit) => {
      if (callIndex === 0) {
        queueMicrotask(() =>
          emit([
            { kind: 'text_delta', text: 'First answer' },
            { kind: 'turn_ended', outcome: { kind: 'completed' } },
          ]),
        );
        return { kind: 'accepted' };
      }
      if (secondTurnBusyLeft > 0) {
        secondTurnBusyLeft -= 1;
        return { kind: 'rejected', code: 'busy', reason: 'busy' };
      }
      queueMicrotask(() =>
        emit([
          { kind: 'text_delta', text: 'Second answer' },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ]),
      );
      return { kind: 'accepted' };
    });
    const { supervisor, teamId, threadId } = await setupSupervisor(runtime, {
      busyPromptRetryBudgetMs: 1_000,
      busyPromptRetryDelayMs: 5,
    });

    const first = await supervisor.runTurn({
      teamId,
      threadId,
      kind: 'user',
      prompt: 'Turn 1',
      runtime: 'claude',
      model: 'claude-sonnet-4-6',
    });
    expect(first.status).toBe('completed');
    expect(first.assistantText).toBe('First answer');

    const second = await supervisor.runTurn({
      teamId,
      threadId,
      kind: 'user',
      prompt: 'Turn 2',
      runtime: 'claude',
      model: 'claude-sonnet-4-6',
    });
    expect(second.status).toBe('completed');
    expect(second.assistantText).toBe('Second answer');
    expect(second.error).toBeUndefined();
    expect(promptCalls()).toBe(4);
  });

  test('does not retry non-busy rejections', async () => {
    const { runtime, promptCalls } = createBusyRaceRuntime(() => ({
      kind: 'rejected',
      code: 'invalid_request',
      reason: 'bad input',
    }));
    const { supervisor, teamId, threadId } = await setupSupervisor(runtime, {
      busyPromptRetryBudgetMs: 1_000,
      busyPromptRetryDelayMs: 5,
    });
    const res = await supervisor.runTurn({
      teamId,
      threadId,
      kind: 'user',
      prompt: 'Turn 1',
      runtime: 'claude',
      model: 'claude-sonnet-4-6',
    });
    expect(res.status).toBe('failed');
    expect(res.error).toBe('invalid_request: bad input');
    expect(promptCalls()).toBe(1);
  });

  test('stops retrying and fails cleanly when runtime stays busy past budget', async () => {
    const { runtime, promptCalls } = createBusyRaceRuntime(() => ({
      kind: 'rejected',
      code: 'busy',
      reason: 'busy',
    }));
    const { supervisor, teamId, threadId } = await setupSupervisor(runtime, {
      busyPromptRetryBudgetMs: 40,
      busyPromptRetryDelayMs: 10,
    });
    const res = await supervisor.runTurn({
      teamId,
      threadId,
      kind: 'user',
      prompt: 'Turn 1',
      runtime: 'claude',
      model: 'claude-sonnet-4-6',
    });
    expect(res.status).toBe('failed');
    expect(res.error).toBe('busy: busy');
    expect(promptCalls()).toBeGreaterThan(1);
  });

  test('cancels busy wait immediately when the turn is aborted', async () => {
    const { runtime } = createBusyRaceRuntime(() => ({
      kind: 'rejected',
      code: 'busy',
      reason: 'busy',
    }));
    const { supervisor, teamId, threadId } = await setupSupervisor(runtime, {
      busyPromptRetryBudgetMs: 5_000,
      busyPromptRetryDelayMs: 250,
    });
    const startedAt = Date.now();
    const pending = supervisor.runTurn({
      teamId,
      threadId,
      kind: 'user',
      prompt: 'Turn 1',
      runtime: 'claude',
      model: 'claude-sonnet-4-6',
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    await supervisor.stopTurn(threadId);
    const res = await pending;
    expect(res.status).toBe('aborted');
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});
