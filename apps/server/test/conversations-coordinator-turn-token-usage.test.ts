import { join } from 'node:path';
import type { AvailableInstallation, ControlOutcome, RawEvent, Runtime } from '@cairn/oar-runtime';
import {
  conversationMessagesResponseSchema,
  conversationStreamEventSchema,
  type TranscriptRow,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefTurnUsage } from '../src/db/schema.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { upsertChiefRow } from '../src/services/machines/machine-deps.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

function createUsageFakeRuntime(events: readonly Record<string, unknown>[]): Runtime {
  const base = createCoordinatorRuntimeRegistry().get('pi');
  const installation: AvailableInstallation = { kind: 'available', via: 'bundled' };
  const acceptOutcome = (sessionId: string, seq: number): ControlOutcome =>
    JSON.parse(
      JSON.stringify({
        kind: 'accepted',
        seq,
        requestId: `req-${seq}`,
        request: {
          kind: 'request',
          seq,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: { action: 'prompt', input: '' },
        },
        response: {
          kind: 'response',
          seq,
          receivedAt: Date.now(),
          sessionId,
          agentPath: [],
          body: { kind: 'accepted' },
        },
      }),
    );
  const runtime: Runtime = {
    ...base,
    async installation() {
      return installation;
    },
    async session() {
      const sessionId = 'fake-coord-usage-1';
      let nextSeq = 0;
      const observers = new Set<(record: RawEvent) => void>();
      const session = {
        id: sessionId,
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        async prompt(): Promise<ControlOutcome> {
          const seq = nextSeq++;
          const frame: RawEvent = JSON.parse(
            JSON.stringify({
              kind: 'frame',
              seq,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              body: { type: 'assistant', events },
            }),
          );
          for (const observer of observers) observer(frame);
          return acceptOutcome(sessionId, seq);
        },
        async deliver() {
          return { kind: 'delivered' };
        },
        async interrupt() {},
        async abort() {},
        async waitForIdle() {},
        async dispose() {},
      };
      return session as never;
    },
  };
  return runtime;
}

describe('Coordinator turn token usage summary (#6442)', () => {
  test('GET /api/conversations/:chiefThread/messages attaches summed per-turn tokenUsage only to final chief replies', async () => {
    H.s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'user-step-1',
          threadId: H.threadId,
          role: 'user',
          content: 'Check status',
          projectId: null,
          createdAt: 1000,
        },
        {
          id: 'chief-msg-step-1-seg-0',
          threadId: H.threadId,
          role: 'assistant',
          content: [{ type: 'text', text: 'Checking...' }],
          projectId: null,
          createdAt: 1010,
        },
        {
          id: 'chief-msg-step-1',
          threadId: H.threadId,
          role: 'assistant',
          content: [{ type: 'text', text: 'All clear.' }],
          projectId: null,
          createdAt: 1020,
        },
        {
          id: 'chief-msg-step-2',
          threadId: H.threadId,
          role: 'assistant',
          content: [{ type: 'text', text: 'Context only.' }],
          projectId: null,
          createdAt: 1030,
        },
      ])
      .run();

    H.s.db
      .insert(chiefTurnUsage)
      .values([
        {
          stepId: 'step-1',
          threadId: H.threadId,
          model: 'provider-a/model-1',
          accountId: 'acc-1',
          input: 120,
          output: 30,
          cacheRead: 50,
          cacheWrite: 10,
          createdAt: 1015,
          firstReportAt: 1015,
        },
        {
          stepId: 'step-1',
          threadId: H.threadId,
          model: 'provider-b/model-2',
          accountId: 'acc-2',
          input: 80,
          output: 20,
          cacheRead: 40,
          cacheWrite: 5,
          createdAt: 1019,
          firstReportAt: 1019,
        },
        {
          stepId: 'step-2',
          threadId: H.threadId,
          model: 'provider-a/model-1',
          accountId: 'acc-1',
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          contextTokens: 512,
          contextWindow: 128000,
          createdAt: 1029,
          firstReportAt: 1029,
        },
      ])
      .run();

    const res = await req(H.s.app, 'GET', `/api/conversations/${H.threadId}/messages`);
    expect(res.status).toBe(200);
    const body = conversationMessagesResponseSchema.parse(await res.json());
    const byId = new Map<string, TranscriptRow>(body.messages.map((m) => [m.id, m]));

    expect(byId.get('user-step-1')?.tokenUsage).toBeUndefined();
    expect(byId.get('chief-msg-step-1-seg-0')?.tokenUsage).toBeUndefined();
    expect(byId.get('chief-msg-step-2')?.tokenUsage).toBeUndefined();
    expect(byId.get('chief-msg-step-1')?.tokenUsage).toEqual({
      input: 200,
      output: 50,
      cacheRead: 90,
      cacheWrite: 15,
      total: 355,
    });
  });

  test('executeTurn returns tokenUsage matching emitted usage events and upsertChiefRow publishes it over convHub', async () => {
    const streamsDir = join(H.s.dataDir, 'streams');
    const store = new OarStreamStore({ db: H.s.db, streamsDir });
    const fakeRuntime = createUsageFakeRuntime([
      { kind: 'text_delta', text: 'Done.' },
      {
        kind: 'usage',
        usage: { tokens: { input: 200, output: 40, cacheRead: 50, cacheWrite: 10 } },
      },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: fakeRuntime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: H.s.secretBox,
      db: H.s.db,
      store,
      streamsDir,
      attachmentsDir: H.s.attachmentsDir,
      machineHub: H.s.machineHub,
      convHub: H.s.convHub,
      registry,
    });
    const published: unknown[] = [];
    const unsub = H.s.convHub.subscribe(H.threadId, {
      send: async (event: object) => {
        published.push(event);
      },
    });
    try {
      const stepId = 'step-live-1';
      const result = await supervisor.runTurn({
        teamId: H.teamId,
        threadId: H.threadId,
        messageId: stepId,
        kind: 'user',
        prompt: 'Summarize usage',
        model: 'opencode-go/test-model',
      });
      expect(result.status).toBe('completed');
      expect(result.tokenUsage).toEqual({
        input: 140,
        output: 40,
        cacheRead: 50,
        cacheWrite: 10,
        total: 240,
      });

      upsertChiefRow(
        { db: H.s.db, convHub: H.s.convHub },
        {
          id: `chief-msg-${stepId}`,
          threadId: H.threadId,
          role: 'assistant',
          content: [{ type: 'text', text: result.assistantText }],
          createdAt: 2000,
          projectId: null,
          ...(result.tokenUsage !== undefined ? { tokenUsage: result.tokenUsage } : {}),
        },
        true,
      );

      const messageEvents = published
        .map((raw) => conversationStreamEventSchema.safeParse(raw))
        .filter((parsed) => parsed.success && parsed.data.type === 'message');
      expect(messageEvents).toHaveLength(1);
      const event = messageEvents[0]?.data;
      if (event === undefined || event.type !== 'message')
        throw new Error('expected message event');
      expect(event.message.tokenUsage).toEqual({
        input: 140,
        output: 40,
        cacheRead: 50,
        cacheWrite: 10,
        total: 240,
      });

      const res = await req(H.s.app, 'GET', `/api/conversations/${H.threadId}/messages`);
      expect(res.status).toBe(200);
      const body = conversationMessagesResponseSchema.parse(await res.json());
      const persisted = body.messages.find((m) => m.id === `chief-msg-${stepId}`);
      expect(persisted?.tokenUsage).toEqual({
        input: 140,
        output: 40,
        cacheRead: 50,
        cacheWrite: 10,
        total: 240,
      });
    } finally {
      unsub();
      await supervisor.disposeAll();
    }
  });
});
