import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverResult,
  RawEvent,
  Runtime,
  SessionOptions,
} from '@cairn/oar-runtime';
import { afterEach, expect, test } from 'vitest';
import { chief, chiefThread } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import {
  deleteMemoryDocument,
  writeMemoryDocumentAtomic,
} from '../src/services/memory/memory-files.js';
import { executeMemoryWriteTool } from '../src/services/memory/memory-tools-vnext.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, type TestServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

function seedChiefThread(s: TestServer, threadId = 'chief-memory-tail-1'): string {
  const now = nowMs();
  const chiefId = 'chief-memory-tail';
  s.db
    .insert(chief)
    .values({
      id: chiefId,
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
      chiefId,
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
  return threadId;
}

function createFakeOarRuntime(prompts: string[], opened: SessionOptions[]): Runtime {
  return {
    async installation() {
      return { kind: 'available', version: '1.0.0-fake' } as unknown as AvailableInstallation;
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      opened.push(options);
      const sessionId = 'fake-native-memory-tail';
      const observers = new Set<(record: RawEvent) => void>();
      let nextSeq = 0;
      return {
        id: sessionId,
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => {
            observers.delete(observer);
          };
        },
        async prompt(input: string): Promise<ControlOutcome> {
          prompts.push(input);
          const record = {
            kind: 'frame',
            seq: nextSeq++,
            receivedAt: Date.now(),
            sessionId,
            agentPath: [],
            body: {
              type: 'assistant',
              events: [
                { kind: 'text_delta', text: 'ok' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          } as unknown as RawEvent;
          for (const observer of observers) observer(record);
          return { kind: 'accepted' } as unknown as ControlOutcome;
        },
        async deliver(): Promise<DeliverResult> {
          return { landed: 'steered' } as DeliverResult;
        },
        async dispose() {},
      };
    },
  } as unknown as Runtime;
}

test('a mid-session MEMORY.md change reaches the next turn prompt as a tail while appendSystemPrompt stays frozen', async () => {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const streamsDir = join(s.dataDir, 'streams');
  const store = new OarStreamStore({ db: s.db, streamsDir });
  const prompts: string[] = [];
  const opened: SessionOptions[] = [];
  const registry = createCoordinatorRuntimeRegistry({
    overrides: { pi: createFakeOarRuntime(prompts, opened) },
  });
  const memoryDeps = { dataDir: s.dataDir, db: s.db, teamId: s.team.id };
  await executeMemoryWriteTool(memoryDeps, {
    op: 'append_index',
    text: 'Team rule v1: verify before reporting.',
    actor: 'owner',
  });
  const threadId = seedChiefThread(s);
  const supervisor = new OarCoordinatorSupervisor({
    box: s.secretBox,
    db: s.db,
    store,
    streamsDir,
    attachmentsDir: s.attachmentsDir,
    dataDir: s.dataDir,
    machineHub: s.machineHub,
    registry,
  });
  disposables.push(() => supervisor.disposeAll());

  await supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt: 'first' });
  const frozenAppendSystemPrompt = opened[0]?.appendSystemPrompt;
  expect(frozenAppendSystemPrompt).toContain('Team rule v1: verify before reporting.');

  await executeMemoryWriteTool(memoryDeps, {
    op: 'append_index',
    text: 'Line X: deploy hosts live behind the tail delta.',
    actor: 'owner',
  });
  await supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt: 'second' });

  expect(prompts[1]).toContain('Line X: deploy hosts live behind the tail delta.');
  expect(opened).toHaveLength(1);
  expect(opened[0]?.appendSystemPrompt).toBe(frozenAppendSystemPrompt);
});

async function openSession(prompt0: string) {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const streamsDir = join(s.dataDir, 'streams');
  const store = new OarStreamStore({ db: s.db, streamsDir });
  const prompts: string[] = [];
  const opened: SessionOptions[] = [];
  const registry = createCoordinatorRuntimeRegistry({
    overrides: { pi: createFakeOarRuntime(prompts, opened) },
  });
  const deps = { dataDir: s.dataDir, db: s.db };
  const scope = { teamId: s.team.id, projectId: null };
  const write = (content: string) =>
    writeMemoryDocumentAtomic(deps, { scope, relPath: 'MEMORY.md', content, actor: 'owner' });
  write('rule v1');
  const threadId = seedChiefThread(s);
  const supervisor = new OarCoordinatorSupervisor({
    box: s.secretBox,
    db: s.db,
    store,
    streamsDir,
    attachmentsDir: s.attachmentsDir,
    dataDir: s.dataDir,
    machineHub: s.machineHub,
    registry,
  });
  disposables.push(() => supervisor.disposeAll());
  const turn = (prompt: string) =>
    supervisor.runTurn({ teamId: s.team.id, threadId, kind: 'user', prompt });
  await turn(prompt0);
  return { s, deps, scope, write, turn, prompts };
}

test('an unchanged MEMORY.md is not re-sent after its update was delivered', async () => {
  const { write, turn, prompts } = await openSession('first');
  write('rule v2 changed');
  await turn('second');
  await turn('third');
  expect(prompts[1]).toContain('rule v2 changed');
  expect(prompts[2]).not.toContain('rule v2 changed');
});

test('restoring MEMORY.md to its session-start text is delivered as a change', async () => {
  const { write, turn, prompts } = await openSession('first');
  write('rule v2 changed');
  await turn('second');
  write('rule v1');
  await turn('third');
  expect(prompts[2]).toContain('rule v1');
  expect(prompts[2]).toContain('Memory update');
});

test('deleting MEMORY.md mid-session tells the Coordinator the entry is gone', async () => {
  const { deps, scope, turn, prompts } = await openSession('first');
  deleteMemoryDocument(deps, { scope, relPath: 'MEMORY.md', actor: 'owner' });
  await turn('second');
  expect(prompts[1]).toContain('Team Memory (MEMORY.md)');
  expect(prompts[1]).toContain('now empty or deleted');
});
