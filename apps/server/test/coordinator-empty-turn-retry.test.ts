import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OarRuntimeSession } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { COORDINATOR_MEMORY_FLUSH_PROMPT } from '../src/prompts/coordinator.js';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { recordTurnOutcome } from '../src/services/coordinator/turn-outcome.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface TurnScript {
  text?: string;
  toolName?: string;
  onPrompt?: () => void;
}

function makeHarness(scripts: TurnScript[]) {
  const { db, team, secretBox } = bootServer();
  const root = mkdtempSync(join(tmpdir(), 'cairn-empty-turn-'));
  tempDirs.push(root);
  const streamsDir = join(root, 'streams');
  mkdirSync(streamsDir, { recursive: true });
  const store = new OarStreamStore({ db, streamsDir });
  const listeners = new Set<(record: never) => void>();
  const prompts: string[] = [];
  let seq = 0;

  const fakeSession: OarRuntimeSession = {
    id: 'native-empty-1',
    async prompt(input: string) {
      const idx = prompts.length;
      prompts.push(input);
      const script = scripts[idx] ?? {};
      script.onPrompt?.();
      setTimeout(() => {
        const events: unknown[] = [];
        if (script.toolName !== undefined) {
          events.push({
            kind: 'tool_call_started',
            callId: `tc-${idx}`,
            tool: script.toolName,
            input: {},
          });
          events.push({
            kind: 'tool_call_completed',
            callId: `tc-${idx}`,
            tool: script.toolName,
            result: { ok: true },
            isError: false,
          });
        }
        if (script.text !== undefined) events.push({ kind: 'text_delta', text: script.text });
        events.push({ kind: 'turn_ended', outcome: { kind: 'completed' } });
        const rec = {
          seq: seq++,
          receivedAt: Date.now(),
          sessionId: 'native-empty-1',
          kind: 'frame',
          agentPath: [],
          frameType: 'assistant',
          body: { type: 'assistant', native: {}, events },
        };
        for (const fn of listeners) fn(rec as never);
      }, 5);
      return { kind: 'accepted' } as never;
    },
    async deliver() {
      throw new Error('unused');
    },
    rawEvents(listener: (record: never) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async abort() {
      return { kind: 'accepted' } as never;
    },
    async dispose() {},
  };

  const supervisor = new OarCoordinatorSupervisor({
    box: secretBox,
    db,
    store,
    streamsDir,
    attachmentsDir: join(root, 'attachments'),
    machineHub: {
      isConnected: () => false,
      sendToMachine: () => false,
      connectionId: () => undefined,
      onDisconnect: () => () => {},
    },
    dataDir: root,
    registry: createCoordinatorRuntimeRegistry({
      piRuntime: {
        id: 'pi',
        async installation() {
          return { kind: 'available', version: '1.8.0' } as never;
        },
        async session() {
          return fakeSession;
        },
      } as never,
    }),
  });
  return { db, team, supervisor, prompts };
}

describe('Coordinator silent empty-turn retry', () => {
  test('retries once on empty user turn and returns recovered reply', async () => {
    const { team, supervisor, prompts } = makeHarness([
      {},
      { toolName: 'inspect_task', text: 'Found missing column tenant_id.' },
    ]);
    try {
      const res = await supervisor.runTurn({
        teamId: team.id,
        threadId: 'thread-empty-user',
        kind: 'user',
        prompt: 'Check why the migration task failed',
        messageId: 'msg-empty-user-1',
        model: 'journey-gateway/journey-model',
      });
      expect(prompts).toHaveLength(2);
      expect(res.status).toBe('completed');
      expect(res.assistantText).toBe('Found missing column tenant_id.');
    } finally {
      await supervisor.disposeAll();
    }
  });

  test('retries once on empty automation_wake turn and returns alert', async () => {
    const { team, supervisor, prompts } = makeHarness([
      {},
      { toolName: 'reply_to_owner', text: 'Production 500 spike detected.' },
    ]);
    try {
      const res = await supervisor.runTurn({
        teamId: team.id,
        threadId: 'thread-empty-wake',
        kind: 'automation_wake',
        prompt: 'Periodic health check',
        messageId: 'msg-empty-wake-1',
        model: 'journey-gateway/journey-model',
      });
      expect(prompts).toHaveLength(2);
      expect(res.status).toBe('completed');
      expect(res.assistantText).toBe('Production 500 spike detected.');
    } finally {
      await supervisor.disposeAll();
    }
  });

  test('bounds empty-turn retry to a single retry when both attempts are empty', async () => {
    const { team, supervisor, prompts } = makeHarness([{}, {}]);
    try {
      const res = await supervisor.runTurn({
        teamId: team.id,
        threadId: 'thread-empty-bounded',
        kind: 'worker_completion',
        prompt: 'Worker finished',
        messageId: 'msg-empty-bounded-1',
        model: 'journey-gateway/journey-model',
      });
      expect(prompts).toHaveLength(2);
      expect(res.status).toBe('completed');
      expect(res.assistantText).toBe('');
    } finally {
      await supervisor.disposeAll();
    }
  });

  test('does not retry when attempt 0 produced a tool call', async () => {
    const { team, supervisor, prompts } = makeHarness([{ toolName: 'no_action_needed' }]);
    try {
      const res = await supervisor.runTurn({
        teamId: team.id,
        threadId: 'thread-empty-tool',
        kind: 'automation_wake',
        prompt: 'Quiet check',
        messageId: 'msg-empty-tool-1',
        model: 'journey-gateway/journey-model',
      });
      expect(prompts).toHaveLength(1);
      expect(res.status).toBe('completed');
    } finally {
      await supervisor.disposeAll();
    }
  });

  test('does not retry memory flush turns that complete silently', async () => {
    const { team, supervisor, prompts } = makeHarness([{}]);
    try {
      const res = await supervisor.runTurn({
        teamId: team.id,
        threadId: 'thread-empty-flush',
        kind: 'user',
        prompt: COORDINATOR_MEMORY_FLUSH_PROMPT,
        messageId: 'msg-empty-flush-1',
        model: 'journey-gateway/journey-model',
      });
      expect(prompts).toHaveLength(1);
      expect(res.status).toBe('completed');
    } finally {
      await supervisor.disposeAll();
    }
  });

  test('does not retry when an explicit turnOutcome was already recorded', async () => {
    let dbRef: ReturnType<typeof bootServer>['db'] | null = null;
    const { db, team, supervisor, prompts } = makeHarness([
      {
        onPrompt: () => {
          if (dbRef !== null) {
            recordTurnOutcome({
              db: dbRef,
              turnId: 'msg-empty-outcome-1',
              threadId: 'thread-empty-outcome',
              kind: 'no_action',
              reason: 'nothing_new',
            });
          }
        },
      },
    ]);
    dbRef = db;
    try {
      const res = await supervisor.runTurn({
        teamId: team.id,
        threadId: 'thread-empty-outcome',
        kind: 'automation_wake',
        prompt: 'Quiet check with persisted outcome',
        messageId: 'msg-empty-outcome-1',
        model: 'journey-gateway/journey-model',
      });
      expect(prompts).toHaveLength(1);
      expect(res.status).toBe('completed');
    } finally {
      await supervisor.disposeAll();
    }
  });
});
