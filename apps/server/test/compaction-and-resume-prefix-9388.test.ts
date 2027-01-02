import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AvailableInstallation, RawEvent, Runtime, SessionOptions } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, machine } from '../src/db/schema.js';
import { formatMachinesRoutingPromptSection } from '../src/machines/machine-health.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (disposables.length > 0) {
    const fn = disposables.pop();
    if (fn) await fn();
  }
});

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createScriptedRuntime(opts?: {
  forkStarted?: ReturnType<typeof createDeferred>;
  forkGate?: ReturnType<typeof createDeferred>;
  cacheReadByTurn?: number[];
}) {
  const openedOptions: Array<{
    sessionId: string;
    isFork: boolean;
    resume: string | undefined;
    appendSystemPrompt: string | undefined;
  }> = [];
  const sessionPrompts = new Map<string, string[]>();
  let counter = 0;
  let turnIndex = 0;

  const baseRuntime = createCoordinatorRuntimeRegistry().get('pi');
  const runtime: Runtime = {
    ...baseRuntime,
    id: 'pi',
    refusedSessionOptions: {},
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_inst: AvailableInstallation, options: SessionOptions) {
      const isFork = options.fork !== undefined;
      counter += 1;
      const sessionId =
        options.resume !== undefined
          ? options.resume
          : isFork
            ? `fork-sess-${counter}`
            : `main-sess-${counter}`;
      openedOptions.push({
        sessionId,
        isFork,
        resume: options.resume,
        appendSystemPrompt: options.appendSystemPrompt,
      });
      const prompts: string[] = [];
      sessionPrompts.set(sessionId, prompts);
      const observers = new Set<(record: RawEvent) => void>();
      let seq = 0;
      const queryNull = () => ({ value: null, freshness: 'live' as const, seq });
      const emit = (events: Extract<RawEvent, { kind: 'frame' }>['body']['events']) => {
        for (const fn of [...observers]) {
          fn({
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
        runtime: 'pi',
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
        model: queryNull,
        effort: queryNull,
        serviceTier: queryNull,
        contextUsage: queryNull,
        usage: () => ({
          value: {
            total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
            byAgent: [],
            unattributed: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          },
          freshness: 'live' as const,
          seq,
        }),
        status: () => ({ value: { kind: 'idle' as const }, freshness: 'live' as const, seq }),
        records: () => [],
        graph: () => ({ nodes: [], edges: [] }),
        events: () => () => {},
        rawEvents(observer: (r: RawEvent) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async prompt(text: string) {
          prompts.push(text);
          const mySeq = seq++;
          const fire = () => {
            const reply = isFork
              ? JSON.stringify({
                  lead: 'Summary.',
                  decisions: ['Shipped.'],
                  tasks: [],
                  pending: [],
                  narrative: [],
                  clues: [],
                })
              : `reply-${sessionId}-${prompts.length}`;
            const cacheRead = opts?.cacheReadByTurn?.[turnIndex] ?? 0;
            if (!isFork) turnIndex += 1;
            emit([
              { kind: 'text_delta', text: reply },
              {
                kind: 'usage',
                usage: {
                  tokens: {
                    input: 1200,
                    output: 100,
                    cacheRead,
                    cacheWrite: cacheRead === 0 ? 4000 : 0,
                  },
                  context: { tokens: 20_000, contextWindow: 200_000, percent: 10 },
                },
              },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          };
          if (isFork && opts?.forkStarted !== undefined) opts.forkStarted.resolve();
          if (isFork && opts?.forkGate !== undefined)
            void opts.forkGate.promise.then(() => setTimeout(fire, 0));
          else setTimeout(fire, 0);
          return {
            kind: 'accepted' as const,
            inputId: `in-${mySeq}`,
            seq: mySeq,
            requestId: `req-${mySeq}`,
            request: {
              kind: 'request' as const,
              id: `req-${mySeq}`,
              seq: mySeq,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              direction: 'toRuntime' as const,
              body: { kind: 'native' as const, type: 'control', native: {} },
            },
            response: {
              kind: 'response' as const,
              requestId: `req-${mySeq}`,
              seq: mySeq,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              body: { kind: 'answered' as const, native: {} },
            },
          };
        },
        async queue() {
          const next = ++seq;
          return {
            kind: 'accepted' as const,
            inputId: `in-${next}`,
            seq: next,
            requestId: `req-${next}`,
            request: {
              kind: 'request' as const,
              id: `req-${next}`,
              seq: next,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              direction: 'toRuntime' as const,
              body: { kind: 'native' as const, type: 'control', native: {} },
            },
            response: {
              kind: 'response' as const,
              requestId: `req-${next}`,
              seq: next,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              body: { kind: 'answered' as const, native: {} },
            },
          };
        },
        async steerOrQueue() {
          const next = ++seq;
          return {
            landed: 'queued' as const,
            inputId: `in-${next}`,
            result: {
              kind: 'accepted' as const,
              inputId: `in-${next}`,
              seq: next,
              requestId: `req-${next}`,
              request: {
                kind: 'request' as const,
                id: `req-${next}`,
                seq: next,
                receivedAt: Date.now(),
                sessionId,
                agentPath: [],
                direction: 'toRuntime' as const,
                body: { kind: 'native' as const, type: 'control', native: {} },
              },
              response: {
                kind: 'response' as const,
                requestId: `req-${next}`,
                seq: next,
                receivedAt: Date.now(),
                sessionId,
                agentPath: [],
                body: { kind: 'answered' as const, native: {} },
              },
            },
          };
        },
        async deliver() {
          const next = ++seq;
          return {
            landed: 'queued' as const,
            inputId: `in-${next}`,
            result: {
              kind: 'accepted' as const,
              inputId: `in-${next}`,
              seq: next,
              requestId: `req-${next}`,
              request: {
                kind: 'request' as const,
                id: `req-${next}`,
                seq: next,
                receivedAt: Date.now(),
                sessionId,
                agentPath: [],
                direction: 'toRuntime' as const,
                body: { kind: 'native' as const, type: 'control', native: {} },
              },
              response: {
                kind: 'response' as const,
                requestId: `req-${next}`,
                seq: next,
                receivedAt: Date.now(),
                sessionId,
                agentPath: [],
                body: { kind: 'answered' as const, native: {} },
              },
            },
          };
        },
        async interrupt() {
          const next = ++seq;
          return {
            kind: 'accepted' as const,
            inputId: `in-${next}`,
            seq: next,
            requestId: `req-${next}`,
            request: {
              kind: 'request' as const,
              id: `req-${next}`,
              seq: next,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              direction: 'toRuntime' as const,
              body: { kind: 'native' as const, type: 'control', native: {} },
            },
            response: {
              kind: 'response' as const,
              requestId: `req-${next}`,
              seq: next,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              body: { kind: 'answered' as const, native: {} },
            },
          };
        },
        async abort() {
          const next = ++seq;
          return {
            kind: 'accepted' as const,
            inputId: `in-${next}`,
            seq: next,
            requestId: `req-${next}`,
            request: {
              kind: 'request' as const,
              id: `req-${next}`,
              seq: next,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              direction: 'toRuntime' as const,
              body: { kind: 'native' as const, type: 'control', native: {} },
            },
            response: {
              kind: 'response' as const,
              requestId: `req-${next}`,
              seq: next,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              body: { kind: 'answered' as const, native: {} },
            },
          };
        },
        async dispose() {
          observers.clear();
        },
      };
    },
  };
  return { runtime, openedOptions, sessionPrompts };
}

function seedThread(server: ReturnType<typeof bootServer>, threadId: string) {
  const ts = Date.now();
  server.db
    .insert(chief)
    .values({
      id: `chief-${threadId}`,
      teamId: server.team.id,
      userId: server.user.id,
      createdAt: ts,
    })
    .run();
  server.db
    .insert(chiefThread)
    .values({
      id: threadId,
      teamId: server.team.id,
      userId: server.user.id,
      chiefId: `chief-${threadId}`,
      sessionId: `session-${threadId}`,
      sessionOpenedAt: ts,
      projectId: null,
      title: 'Test Thread',
      createdAt: ts,
      updatedAt: ts,
    })
    .run();
}

describe('compaction & native resume prefix invariants (#9388)', () => {
  test('formatMachinesRoutingPromptSection omits live online/offline status', () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const ts = Date.now();
    server.db
      .insert(machine)
      .values({
        id: 'm-9388',
        teamId: server.team.id,
        name: 'mac-mini',
        roleNote: 'iOS builds',
        tags: ['macos', 'ios'],
        online: true,
        acceptsAutoDispatch: true,
        lastSeenAt: ts,
      })
      .run();
    const onlinePrompt = formatMachinesRoutingPromptSection(server.db, server.team.id);
    expect(onlinePrompt).toContain('`mac-mini`');
    expect(onlinePrompt).toContain('[macos, ios]');
    expect(onlinePrompt).toContain('iOS builds');
    expect(onlinePrompt).not.toContain('(online)');
    expect(onlinePrompt).not.toContain('(offline)');
    server.db.update(machine).set({ online: false }).run();
    expect(formatMachinesRoutingPromptSection(server.db, server.team.id)).toBe(onlinePrompt);
  });

  test('forked shadow compaction omits transcript and post-swap handoff sends incremental turns once', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const threadId = 'thread-9388-fork';
    seedThread(server, threadId);
    const ts = Date.now();
    server.db
      .insert(chiefMessage)
      .values([
        {
          id: 'm-old-1',
          threadId,
          role: 'user',
          content: 'UNIQUE_EARLIER_CONVERSATION_TOKEN_9388',
          createdAt: ts - 2000,
        },
        {
          id: 'm-old-2',
          threadId,
          role: 'assistant',
          content: 'Acknowledged earlier token.',
          createdAt: ts - 1000,
        },
      ])
      .run();
    const forkStarted = createDeferred();
    const forkGate = createDeferred();
    const scripted = createScriptedRuntime({ forkStarted, forkGate });
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'Warm up',
      messageId: 'msg-warm',
    });
    const compactPromise = supervisor.compactThread(threadId, 'context_threshold');
    await forkStarted.promise;
    const incTs = Date.now() + 50;
    server.db
      .insert(chiefMessage)
      .values({
        id: 'm-inc-1',
        threadId,
        role: 'user',
        content: 'INCREMENTAL_TURN_ONLY_ONCE_9388',
        createdAt: incTs,
      })
      .run();
    const incTurn = await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'INCREMENTAL_TURN_ONLY_ONCE_9388',
      messageId: 'm-inc-1',
    });
    server.db
      .insert(chiefMessage)
      .values({
        id: 'm-inc-2',
        threadId,
        role: 'assistant',
        content: incTurn.assistantText,
        createdAt: incTs + 10,
      })
      .run();
    forkGate.resolve();
    await compactPromise;
    const forkEntry = scripted.openedOptions.find((e) => e.isFork);
    expect(forkEntry).toBeDefined();
    const summaryPrompt = (scripted.sessionPrompts.get(forkEntry!.sessionId) ?? [])[0]!;
    expect(summaryPrompt).not.toContain('UNIQUE_EARLIER_CONVERSATION_TOKEN_9388');
    expect(summaryPrompt).not.toContain('\nConversation:\n');
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'POST_SWAP_TURN_9388',
      messageId: 'm-post-swap',
    });
    const postSwapPrompt = [...scripted.sessionPrompts.entries()]
      .filter(([id]) => !id.startsWith('fork-sess-'))
      .flatMap(([, prompts]) => prompts)
      .find((p) => p.includes('POST_SWAP_TURN_9388'));
    expect(postSwapPrompt).toBeDefined();
    expect(postSwapPrompt!.split('INCREMENTAL_TURN_ONLY_ONCE_9388').length - 1).toBe(1);
  });

  test('native resume preserves opening appendSystemPrompt prefix and cache audit records zero SYSTEM_DRIFT', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const threadId = 'thread-9388-resume';
    seedThread(server, threadId);
    const teamMemDir = join(server.dataDir, 'memory', 'teams', server.team.id);
    mkdirSync(teamMemDir, { recursive: true });
    writeFileSync(join(teamMemDir, 'MEMORY.md'), '# Team Memory\nInitial fact A.\n', 'utf8');
    let promptVersion = 0;
    const scripted = createScriptedRuntime({ cacheReadByTurn: [0, 3800] });
    const supervisor = new OarCoordinatorSupervisor({
      db: server.db,
      store: new OarStreamStore({ db: server.db, streamsDir: join(server.dataDir, 'streams') }),
      streamsDir: join(server.dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      dataDir: server.dataDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
      loadAppendSystemPrompt: () => `system-prefix-v${++promptVersion}`,
    });
    disposables.push(() => supervisor.disposeAll());
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'First turn',
      messageId: 'msg-r1',
    });
    await supervisor.disposeAll();
    writeFileSync(
      join(teamMemDir, 'MEMORY.md'),
      '# Team Memory\nInitial fact A.\nNew fact B.\n',
      'utf8',
    );
    await supervisor.runTurn({
      teamId: server.team.id,
      threadId,
      kind: 'user',
      prompt: 'Second turn',
      messageId: 'msg-r2',
    });
    const nonForkOpens = scripted.openedOptions.filter((e) => !e.isFork);
    expect(nonForkOpens.length).toBe(2);
    expect(nonForkOpens[1]!.resume).toBe(nonForkOpens[0]!.sessionId);
    expect(nonForkOpens[1]!.appendSystemPrompt).toBe(nonForkOpens[0]!.appendSystemPrompt);
    const audit = supervisor.cacheAuditSnapshot(threadId);
    expect(audit.summary.totalTurns).toBe(2);
    expect(audit.recent[0]?.reason).toBe('HIT');
    expect(audit.recent[0]?.changedLayers).not.toContain('l0_system');
  });
});
