import { join } from 'node:path';
import type { AvailableInstallation, RawEvent, Runtime, SessionOptions } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

function createStreamingFakeRuntime(): Runtime {
  return {
    async installation() {
      return { kind: 'available', version: '1.0.0-fake' } as unknown as AvailableInstallation;
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      const sessionId = options.resume ?? 'fake-coord-reasoning-1';
      let nextSeq = 0;
      const observers = new Set<(record: RawEvent) => void>();
      const emit = (record: RawEvent) => {
        for (const observer of observers) observer(record);
      };
      return {
        id: sessionId,
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        async prompt(_input: string) {
          emit({
            kind: 'frame',
            seq: nextSeq++,
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: {
              type: 'assistant_event',
              native: {},
              events: [
                { kind: 'reasoning', content: { kind: 'text', text: 'think' } },
                { kind: 'text_delta', text: 'a' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          } as unknown as RawEvent);
          return { kind: 'accepted' };
        },
        async deliver(_input: string) {
          return { kind: 'delivered' };
        },
        async abort() {
          return { kind: 'accepted' };
        },
        async dispose() {},
      };
    },
  } as unknown as Runtime;
}

describe('coordinator live reasoning and text_delta streaming', () => {
  test('publishes thinking_delta and text_delta to ConversationEventHub from OAR frame events', async () => {
    const s = bootServer({ authToken: 'owner-token-s55' });
    disposables.push(() => s.dispose());

    const now = nowMs();
    const threadId = 'chief-thread-s55';
    s.db
      .insert(chief)
      .values({
        id: 'chief-s55',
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
        chiefId: 'chief-s55',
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

    const received: Array<{ type?: string; text?: string }> = [];
    const unsubscribe = s.convHub.subscribe(threadId, {
      nextSeq: () => 1,
      send: (payload: object) => {
        received.push(payload as { type?: string; text?: string });
        return Promise.resolve();
      },
    });
    disposables.push(unsubscribe);

    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({
      overrides: { pi: createStreamingFakeRuntime() },
    });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: 'Plan carefully',
    });

    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('a');
    expect(received).toContainEqual({ type: 'thinking_delta', text: 'think' });
    expect(received).toContainEqual({ type: 'text_delta', text: 'a' });
  });

  test('drops pre-tool narration text when a post-tool final reply follows in the same turn', async () => {
    const s = bootServer({ authToken: 'owner-token-s170-preamble' });
    disposables.push(() => s.dispose());

    const now = nowMs();
    const threadId = 'chief-thread-s170-preamble';
    s.db
      .insert(chief)
      .values({
        id: 'chief-s170-preamble',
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
        chiefId: 'chief-s170-preamble',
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

    const runtime = {
      async installation() {
        return { kind: 'available', version: '1.0.0-fake' } as unknown as AvailableInstallation;
      },
      async session(_installation: AvailableInstallation, options: SessionOptions) {
        const sessionId = options.resume ?? 'fake-coord-tool-narration-1';
        let nextSeq = 0;
        const observers = new Set<(record: RawEvent) => void>();
        const emit = (record: RawEvent) => {
          for (const observer of observers) observer(record);
        };
        return {
          id: sessionId,
          rawEvents(observer: (record: RawEvent) => void) {
            observers.add(observer);
            return () => {
              observers.delete(observer);
            };
          },
          async prompt(_input: string) {
            emit({
              kind: 'frame',
              seq: nextSeq++,
              receivedAt: Date.now(),
              sessionId,
              agentPath: [],
              body: {
                type: 'assistant_event',
                native: {},
                events: [
                  { kind: 'text_delta', text: "I'll search team memory for breakfast habits." },
                  { kind: 'tool_call_started', callId: 'tc-1', tool: 'memory_search' },
                  { kind: 'tool_call_ended', callId: 'tc-1', ok: true },
                  { kind: 'text_delta', text: '长期记忆里没有关于早餐习惯的记录。' },
                  { kind: 'turn_ended', outcome: { kind: 'completed' } },
                ],
              },
            } as unknown as RawEvent);
            return { kind: 'accepted' };
          },
          async deliver(_input: string) {
            return { kind: 'delivered' };
          },
          async abort() {
            return { kind: 'accepted' };
          },
          async dispose() {},
        };
      },
    } as unknown as Runtime;

    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'streams') });
    const registry = createCoordinatorRuntimeRegistry({ overrides: { pi: runtime } });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir: join(s.dataDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      convHub: s.convHub,
      registry,
    });
    disposables.push(() => supervisor.disposeAll());

    const result = await supervisor.runTurn({
      teamId: s.team.id,
      threadId,
      kind: 'user',
      prompt: '查一下记忆里有没有早餐习惯',
    });

    expect(result.status).toBe('completed');
    expect(result.assistantText).toBe('长期记忆里没有关于早餐习惯的记录。');
  });
});
