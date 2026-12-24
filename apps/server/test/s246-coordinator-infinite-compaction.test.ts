import { join } from 'node:path';
import type {
  AvailableInstallation,
  ContextBreakdown,
  RawEvent,
  Runtime,
  SessionOptions,
} from '@cairn/oar-runtime';
import { COMPACTION_ROW_KIND } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, chiefTurnUsage } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { compactionWindow } from '../src/services/conversations/compaction-window.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { COORDINATOR_MEMORY_FLUSH_PROMPT } from '../src/services/coordinator/oar-coordinator-supervisor/types.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function createS246Runtime(opts: {
  readonly supportHotSwitch: boolean;
  readonly contextTokens?: number;
}) {
  const prompts: string[] = [];
  const models: string[] = [];
  const efforts: string[] = [];
  let sessions = 0;

  const breakdown: ContextBreakdown = {
    tokens: 18_000,
    contextWindow: 200_000,
    categories: [
      { name: 'System prompt', tokens: 4_000, kind: 'used' },
      { name: 'MCP tools', tokens: 5_000, kind: 'used' },
      { name: 'memory', tokens: 3_000, kind: 'used' },
      { name: 'Autocompact buffer', tokens: 6_000, kind: 'reserved' },
    ],
  };

  const basePiRuntime = createCoordinatorRuntimeRegistry().get('pi');
  const runtime: Runtime = {
    ...basePiRuntime,
    id: 'pi',
    manualCompaction: { kind: 'supported', activeTurn: 'queue' },
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async sideQuestion(_inst: AvailableInstallation, sq: { question: string }) {
      return { kind: 'ok' as const, answer: `forked:${sq.question}` };
    },
    async session(_inst: AvailableInstallation, options: SessionOptions) {
      sessions += 1;
      const sessionId = options.resume ?? `native-s246-${sessions}`;
      const observers = new Set<(record: RawEvent) => void>();
      let seq = 0;
      const queryIdle = () => ({
        value: { kind: 'idle' as const },
        freshness: 'live' as const,
        seq,
      });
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
          compact: true,
          askUser: false,
          goal: false,
          attribution: 'none' as const,
          images: false,
        },
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        events() {
          return () => {};
        },
        async prompt(input: string) {
          prompts.push(input);
          queueMicrotask(() => {
            const ctx = opts.contextTokens ?? 160_000;
            emit([
              {
                kind: 'text_delta',
                text: input.includes('[memory_flush]') ? '<noop/>' : 'ok',
              },
              {
                kind: 'usage',
                usage: {
                  tokens: { input: ctx, output: 20 },
                  context: {
                    tokens: ctx,
                    contextWindow: 200_000,
                    percent: Math.round((ctx / 200_000) * 100),
                  },
                },
              },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ]);
          });
          return acceptedOutcome(seq);
        },
        async queue() {
          return acceptedOutcome(seq);
        },
        async deliver() {
          return {
            landed: 'queued' as const,
            inputId: 'in-1',
            result: acceptedOutcome(seq),
          };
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
        async compact() {
          const outcome = acceptedOutcome(seq);
          return {
            kind: 'completed' as const,
            request: outcome.request,
            response: outcome.response,
            frame: {
              kind: 'frame' as const,
              seq: seq++,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              body: { type: 'assistant' as const, native: {}, events: [] },
            },
          };
        },
        async contextBreakdown() {
          return breakdown;
        },
        ...(opts.supportHotSwitch
          ? {
              async setModel(model: string) {
                models.push(model);
                return { kind: 'accepted' as const };
              },
              async setEffort(effort: string) {
                efforts.push(effort);
                return { kind: 'accepted' as const };
              },
            }
          : {}),
      };
    },
  };

  return { runtime, prompts, models, efforts, sessions: () => sessions, breakdown };
}

describe('s246 Coordinator Infinite Compaction & Session Capabilities', () => {
  test('populates chiefTurnUsage.compactAt, runs pre-compaction memory flush, stamps memoryFlushedAt, and records compaction marker', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const { db, dataDir } = server;
    const teamId = server.team.id;

    const ts = nowMs();
    db.insert(chief)
      .values({
        id: 'chief-s246',
        teamId,
        userId: server.user.id,
        createdAt: ts,
      })
      .run();
    db.insert(chiefThread)
      .values({
        id: 'thread-s246',
        chiefId: 'chief-s246',
        teamId,
        userId: server.user.id,
        sessionId: 'sess-s246',
        sessionOpenedAt: ts,
        title: 's246',
        createdAt: ts,
        updatedAt: ts,
      })
      .run();

    const scripted = createS246Runtime({ supportHotSwitch: true, contextTokens: 160_000 });
    const supervisor = new OarCoordinatorSupervisor({
      db,
      store: new OarStreamStore({ db, streamsDir: join(dataDir, 'streams') }),
      streamsDir: join(dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    const turn1 = await supervisor.runTurn({
      teamId,
      threadId: 'thread-s246',
      kind: 'user',
      prompt: 'hello',
      messageId: 'msg-s246-1',
    });
    expect(turn1.status).toBe('completed');

    const usageRow = db
      .select()
      .from(chiefTurnUsage)
      .where(eq(chiefTurnUsage.threadId, 'thread-s246'))
      .get();
    expect(usageRow?.compactAt).toBe(compactionWindow(200_000, 'pi').backgroundAt);

    const turn2 = await supervisor.runTurn({
      teamId,
      threadId: 'thread-s246',
      kind: 'user',
      prompt: 'next turn',
      messageId: 'msg-s246-2',
    });
    expect(turn2.status).toBe('completed');
    expect(scripted.prompts.some((p) => p.includes(COORDINATOR_MEMORY_FLUSH_PROMPT))).toBe(true);

    const threadAfter = db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.id, 'thread-s246'))
      .get();
    expect(threadAfter?.memoryFlushedAt).toBeTypeOf('number');

    const markers = db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, 'thread-s246'))
      .all()
      .filter((m) => String(m.content).includes(COMPACTION_ROW_KIND));
    expect(markers.length).toBeGreaterThanOrEqual(1);

    expect(await supervisor.contextBreakdown('thread-s246')).toEqual(scripted.breakdown);
    expect(await supervisor.askSideQuestion('thread-s246', 'status?')).toEqual({
      kind: 'ok',
      answer: 'forked:status?',
    });
    const hot = await supervisor.switchModelOrEffort('thread-s246', {
      model: 'anthropic/claude-opus-4-6',
      effort: 'high',
    });
    expect(hot).toEqual({ ok: true, mode: 'hot_switch' });
    expect(scripted.models).toEqual(['anthropic/claude-opus-4-6']);
    expect(scripted.efforts).toEqual(['high']);
  });

  test('falls back to cold_reopen when setModel/setEffort are unsupported', async () => {
    const server = bootServer({});
    disposables.push(() => server.dispose());
    const { db, dataDir } = server;
    const teamId = server.team.id;

    const ts = nowMs();
    db.insert(chief)
      .values({
        id: 'chief-s246-cold',
        teamId,
        userId: server.user.id,
        createdAt: ts,
      })
      .run();
    db.insert(chiefThread)
      .values({
        id: 'thread-s246-cold',
        chiefId: 'chief-s246-cold',
        teamId,
        userId: server.user.id,
        sessionId: 'sess-s246-cold',
        sessionOpenedAt: ts,
        title: 's246 cold',
        createdAt: ts,
        updatedAt: ts,
      })
      .run();

    const scripted = createS246Runtime({ supportHotSwitch: false, contextTokens: 10_000 });
    const supervisor = new OarCoordinatorSupervisor({
      db,
      store: new OarStreamStore({ db, streamsDir: join(dataDir, 'streams') }),
      streamsDir: join(dataDir, 'streams'),
      attachmentsDir: server.attachmentsDir,
      machineHub: server.machineHub,
      box: server.secretBox,
      registry: createCoordinatorRuntimeRegistry({ overrides: { pi: scripted.runtime } }),
      defaultRuntime: 'pi',
    });
    disposables.push(() => supervisor.disposeAll());

    await supervisor.runTurn({
      teamId,
      threadId: 'thread-s246-cold',
      kind: 'user',
      prompt: 'hi',
      messageId: 'msg-cold-1',
    });
    expect(scripted.sessions()).toBe(1);

    const switchPromise = supervisor.switchModelOrEffort('thread-s246-cold', {
      model: 'openai/gpt-5.4',
    });
    const turnDuringReopen = supervisor.runTurn({
      teamId,
      threadId: 'thread-s246-cold',
      kind: 'user',
      prompt: 'after switch',
      messageId: 'msg-cold-2',
      model: 'openai/gpt-5.4',
    });
    const [switched, turnResult] = await Promise.all([switchPromise, turnDuringReopen]);
    expect(switched).toEqual({ ok: true, mode: 'cold_reopen' });
    expect(scripted.sessions()).toBe(2);
    expect(turnResult.status).toBe('completed');
    expect(turnResult.runEpoch).toBe(2);
  });
});
