import { join } from 'node:path';
import {
  type AvailableInstallation,
  type Runtime,
  type SessionOptions,
  UnsupportedOptionError,
} from '@cairn/oar-runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { chief, chiefMessage, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { buildCoordinatorDiagnostics } from '../src/services/coordinator/coordinator-diagnostics.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

type Reply = { text: string; contextTokens?: number } | { fail: string };

interface ScriptedRuntime {
  readonly runtime: Runtime;
  readonly opened: SessionOptions[];
  readonly prompts: string[];
  readonly compactCalls: () => number;
}

function scriptedRuntime(opts: {
  readonly id?: string;
  readonly manualCompaction?: Runtime['manualCompaction'];
  readonly refuseAppend?: boolean;
  readonly withCompact?: boolean;
  readonly reply: (input: string, index: number) => Reply;
}): ScriptedRuntime {
  const opened: SessionOptions[] = [];
  const prompts: string[] = [];
  let compacts = 0;
  let sessions = 0;
  const runtime = {
    id: opts.id ?? 'pi',
    ...(opts.manualCompaction !== undefined ? { manualCompaction: opts.manualCompaction } : {}),
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      if (opts.refuseAppend === true && options.appendSystemPrompt !== undefined) {
        throw new UnsupportedOptionError('appendSystemPrompt', 'no append support');
      }
      opened.push(options);
      sessions += 1;
      const sessionId = options.resume ?? `native-s250-${sessions}`;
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
        rawEvents(observer: (record: object) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async prompt(input: string) {
          prompts.push(input);
          const reply = opts.reply(input, prompts.length - 1);
          queueMicrotask(() => {
            if ('text' in reply) {
              emit([
                { kind: 'text_delta', text: reply.text },
                ...(reply.contextTokens !== undefined
                  ? [
                      {
                        kind: 'usage',
                        usage: {
                          tokens: { input: reply.contextTokens, output: 10 },
                          context: { tokens: reply.contextTokens, contextWindow: 200_000 },
                        },
                      },
                    ]
                  : []),
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ]);
            } else {
              emit([
                {
                  kind: 'turn_ended',
                  outcome: { kind: 'failed', failure: 'provider', reason: reply.fail },
                },
              ]);
            }
          });
          return { kind: 'accepted' };
        },
        async deliver() {
          return { landed: 'queued', inputId: 'x', result: { kind: 'accepted' } };
        },
        ...(opts.withCompact === true
          ? {
              async compact() {
                compacts += 1;
                return { kind: 'completed' };
              },
            }
          : {}),
        async abort() {
          return { kind: 'accepted' };
        },
        async dispose() {},
      };
    },
  } as unknown as Runtime;
  return { runtime, opened, prompts, compactCalls: () => compacts };
}

function seedThread(s: TestServer, threadId: string): string {
  const now = nowMs();
  s.db
    .insert(chief)
    .values({
      id: 'chief-s250',
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: 'chief-s250',
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
    })
    .run();
  s.db
    .insert(chiefMessage)
    .values([
      {
        id: `${threadId}-u1`,
        threadId,
        role: 'user',
        content: 'Earlier: ship the billing fix',
        createdAt: now - 2,
      },
      {
        id: `${threadId}-a1`,
        threadId,
        role: 'assistant',
        content: 'Dispatched the billing fix',
        createdAt: now - 1,
      },
    ])
    .run();
  return threadId;
}

function supervisorFor(s: TestServer, runtime: Runtime, runtimeId: 'pi' | 'devin' = 'pi') {
  const streamsDir = join(s.dataDir, 'streams');
  const supervisor = new OarCoordinatorSupervisor({
    box: s.secretBox,
    db: s.db,
    store: new OarStreamStore({ db: s.db, streamsDir }),
    streamsDir,
    attachmentsDir: s.attachmentsDir,
    machineHub: s.machineHub,
    registry: createCoordinatorRuntimeRegistry({ overrides: { [runtimeId]: runtime } }),
    defaultRuntime: runtimeId,
    loadAppendSystemPrompt: () => 'SYSTEM: Cairn Coordinator protocol',
  });
  disposables.push(() => supervisor.disposeAll());
  return supervisor;
}

describe('s250 ① a refused appendSystemPrompt degrades to the first turn', () => {
  test('the Coordinator protocol still reaches the model once, and the drop is reported', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const fake = scriptedRuntime({ refuseAppend: true, reply: () => ({ text: 'ok' }) });
    const supervisor = supervisorFor(s, fake.runtime);
    const threadId = seedThread(s, 'thread-s250-append');

    const first = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'hello',
    });
    await supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt: 'again' });

    expect(first.status).toBe('completed');
    expect(fake.opened[0]?.appendSystemPrompt).toBeUndefined();
    expect(fake.prompts[0]).toContain('SYSTEM: Cairn Coordinator protocol');
    expect(fake.prompts[0]).toContain('hello');
    expect(fake.prompts[1]).not.toContain('SYSTEM: Cairn Coordinator protocol');
    const report = supervisor.harnessReport(threadId);
    expect(report?.droppedOptions).toEqual(['appendSystemPrompt']);
    expect(report?.degradations).toContainEqual(
      expect.objectContaining({ control: 'system_prompt', mode: 'inline_first_turn' }),
    );
  });
});

describe('s250 ② context overflow routes by manualCompaction.kind', () => {
  test('a harness without native compaction cold-starts a fresh session with the state handoff', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const fake = scriptedRuntime({
      id: 'devin',
      manualCompaction: { kind: 'unsupported', reason: 'devin has no /compact' },
      reply: (_input, index) =>
        index === 0 ? { fail: 'prompt is too long: 210000 tokens' } : { text: 'continued' },
    });
    const supervisor = supervisorFor(s, fake.runtime, 'devin');
    const threadId = seedThread(s, 'thread-s250-overflow');

    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'next step please',
    });

    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('continued');
    expect(fake.opened).toHaveLength(2);
    expect(fake.opened[1]?.resume).toBeUndefined();
    const retry = fake.prompts[1] ?? '';
    expect(retry).toContain('[Conversation handoff summary');
    expect(retry).toContain('Earlier: ship the billing fix');
    expect(retry).toContain('next step please');
    expect(retry).not.toContain('[Coordinator state at handoff]');
    expect(supervisor.harnessReport(threadId)?.compactions).toEqual([
      { route: 'handoff', trigger: 'context_overflow', flush: 'skipped_overflow' },
    ]);
  });

  test('a harness that exposes session.compact still cold-starts a fresh session with state handoff on overflow', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const fake = scriptedRuntime({
      manualCompaction: { kind: 'supported', activeTurn: 'reject' },
      withCompact: true,
      reply: (_input, index) =>
        index === 0 ? { fail: 'context_length_exceeded' } : { text: 'after compact' },
    });
    const supervisor = supervisorFor(s, fake.runtime);
    const threadId = seedThread(s, 'thread-s250-native');

    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'go on',
    });

    expect(result.assistantText).toBe('after compact');
    expect(fake.compactCalls()).toBe(0);
    expect(fake.opened).toHaveLength(2);
    expect(fake.prompts[1]).toContain('go on');
    expect(supervisor.harnessReport(threadId)?.compactions).toEqual([
      { route: 'handoff', trigger: 'context_overflow', flush: 'skipped_overflow' },
    ]);
  });

  test('a threshold compaction on a handoff harness flushes MEMORY.md first, then cold-starts', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const fake = scriptedRuntime({
      id: 'devin',
      manualCompaction: { kind: 'unsupported', reason: 'none' },
      reply: () => ({ text: '<noop/>' }),
    });
    const supervisor = supervisorFor(s, fake.runtime, 'devin');
    const threadId = seedThread(s, 'thread-s250-flush');
    await supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt: 'warm up' });

    const outcome = await supervisor.compactThread(threadId, 'context_threshold');
    await supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt: 'after reset' });

    expect(outcome).toEqual({ route: 'handoff', trigger: 'context_threshold', flush: 'done' });
    expect(fake.prompts.some((p) => p.includes('MEMORY.md'))).toBe(true);
    expect(fake.opened.length).toBeGreaterThanOrEqual(2);
    const afterReset = fake.prompts.find((p) => p.includes('after reset'));
    expect(afterReset).toContain('[Conversation handoff summary');
  });
});

describe('s250 ② a nearly full context compacts before the next turn', () => {
  test('crossing the context threshold flushes, cold-starts once, and does not loop', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const fake = scriptedRuntime({
      id: 'devin',
      manualCompaction: { kind: 'unsupported', reason: 'none' },
      reply: (input) =>
        input.includes('[memory_flush]')
          ? { text: '<noop/>', contextTokens: 190_000 }
          : input.endsWith('first')
            ? { text: 'big', contextTokens: 180_000 }
            : { text: 'small', contextTokens: 20_000 },
    });
    const supervisor = supervisorFor(s, fake.runtime, 'devin');
    const threadId = seedThread(s, 'thread-s250-threshold');

    await supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt: 'first' });
    await supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt: 'second' });
    await vi.waitFor(() => {
      expect(supervisor.shadowCompactionState(threadId)?.state).toBe('idle');
      expect(supervisor.harnessReport(threadId)?.compactions).toHaveLength(1);
    });
    await supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt: 'third' });

    expect(fake.prompts.filter((p) => p.includes('[memory_flush]'))).toHaveLength(1);
    expect(fake.opened.length).toBeGreaterThanOrEqual(2);
    expect(fake.prompts.some((p) => p.includes('[Conversation handoff summary'))).toBe(true);
    expect(supervisor.harnessReport(threadId)?.compactions).toEqual([
      { route: 'handoff', trigger: 'context_threshold', flush: 'done' },
    ]);
  });
});

describe('s250 ③ the harness report names every degraded control', () => {
  test('devin without side questions, steer or compaction is labelled, not hidden', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const fake = scriptedRuntime({
      id: 'devin',
      manualCompaction: { kind: 'unsupported', reason: 'none' },
      reply: () => ({ text: 'ok' }),
    });
    const supervisor = supervisorFor(s, fake.runtime, 'devin');
    const threadId = seedThread(s, 'thread-s250-report');
    await supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt: 'hi' });

    const report = supervisor.harnessReport(threadId);
    expect(report?.runtime).toBe('devin');
    const modes = Object.fromEntries(
      (report?.degradations ?? []).map((entry) => [entry.control, entry.mode]),
    );
    expect(modes).toMatchObject({
      side_question: 'isolated_read_only',
      steer: 'queued_turn',
      compaction: 'handoff',
      system_prompt: 'native',
    });

    const diagnostics = buildCoordinatorDiagnostics(
      {
        db: s.db,
        machineHub: s.machineHub,
        user: s.user,
        harnessReport: (tid) => supervisor.harnessReport(tid),
      },
      s.team.id,
      threadId,
    );
    expect(diagnostics.coordinator.harnesses).toHaveLength(21);
    expect(diagnostics.coordinator.harness?.runtime).toBe('devin');
    expect(diagnostics.coordinator.harness?.degradations).toEqual(report?.degradations);
  });
});
