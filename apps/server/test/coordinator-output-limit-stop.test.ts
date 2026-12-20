import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AvailableInstallation, OarRuntimeSession, Runtime } from '@cairn/oar-runtime';
import { OUTPUT_LIMIT_REASON } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { createCoordinatorRuntimeRegistry } from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Coordinator turn whose model reply hits the output limit', () => {
  test('ends failed with the plain reason and aborts the runtime instead of waiting forever', async () => {
    const { db, team, secretBox } = bootServer();
    const root = mkdtempSync(join(tmpdir(), 'cairn-output-limit-'));
    tempDirs.push(root);
    const streamsDir = join(root, 'streams');
    mkdirSync(streamsDir, { recursive: true });
    const store = new OarStreamStore({ db, streamsDir });

    const listeners = new Set<(record: never) => void>();
    let aborted = false;
    const fakeSession: OarRuntimeSession = {
      id: 'native-limit-1',
      async prompt() {
        setTimeout(() => {
          for (const fn of listeners) {
            fn({
              seq: 0,
              receivedAt: Date.now(),
              sessionId: 'native-limit-1',
              kind: 'frame',
              agentPath: [],
              frameType: 'message_end',
              body: {
                type: 'message_end',
                native: {
                  type: 'message_end',
                  message: { role: 'assistant', content: [], stopReason: 'length' },
                },
                events: [],
              },
            } as never);
          }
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
        aborted = true;
        for (const fn of listeners) {
          fn({
            seq: 1,
            receivedAt: Date.now(),
            sessionId: 'native-limit-1',
            kind: 'frame',
            agentPath: [],
            frameType: 'agent_end',
            body: {
              type: 'agent_end',
              events: [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }],
            },
          } as never);
        }
        return { kind: 'accepted' } as never;
      },
      async dispose() {},
    };
    const fakePiRuntime = {
      id: 'pi',
      async installation() {
        return { kind: 'available', version: '1.8.0' } as unknown as AvailableInstallation;
      },
      async session() {
        return fakeSession;
      },
    } as unknown as Runtime;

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
      registry: createCoordinatorRuntimeRegistry({ piRuntime: fakePiRuntime }),
    });

    try {
      const result = await Promise.race([
        supervisor.runTurn({
          teamId: team.id,
          threadId: 'thread-limit-1',
          kind: 'user',
          prompt: 'hello',
          messageId: 'msg-limit-1',
          model: 'journey-gateway/journey-model',
        }),
        new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 5000)),
      ]);
      expect(result).not.toBe('hung');
      if (result === 'hung') return;
      expect(result.status).toBe('failed');
      expect(result.error).toBe(OUTPUT_LIMIT_REASON);
      expect(aborted).toBe(true);
    } finally {
      await supervisor.disposeAll();
    }
  });
});
