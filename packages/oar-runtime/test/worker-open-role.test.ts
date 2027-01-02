import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawEvent, SessionOptions } from '@botiverse/oar';
import { expect, test } from 'vitest';
import { type OarRuntimeSession, runOarWorkerSession } from '../src/engine/adapter.js';

async function openedWith(role: 'verifier' | undefined): Promise<SessionOptions> {
  const cwd = mkdtempSync(join(tmpdir(), 'cairn-worker-role-'));
  const opened: SessionOptions[] = [];
  let listener: ((record: RawEvent) => void) | undefined;
  const session: OarRuntimeSession = {
    id: 'native-role',
    rawEvents(observer) {
      listener = observer;
      return () => {
        listener = undefined;
      };
    },
    async prompt() {
      queueMicrotask(() =>
        listener?.({
          kind: 'frame',
          seq: 0,
          receivedAt: Date.now(),
          sessionId: 'native-role',
          agentPath: [],
          body: {
            type: 'assistant',
            native: null,
            events: [
              { kind: 'text_delta', text: 'ok' },
              { kind: 'turn_ended', outcome: { kind: 'completed' } },
            ],
          },
        }),
      );
      return { kind: 'accepted' };
    },
    async deliver() {
      return { landed: 'prompted', inputId: 'in-1', result: { kind: 'accepted' } };
    },
    async abort() {
      return { kind: 'accepted' };
    },
    async dispose() {},
  };
  try {
    await runOarWorkerSession(
      {
        sessionId: `sess-role-${role ?? 'worker'}`,
        runEpoch: 1,
        runtime: 'claude',
        cwd,
        prompt: 'check the change',
        ...(role !== undefined ? { role } : {}),
      },
      {
        createClient: () => ({
          probeInstallation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/bin/fake',
            version: '1.0.0',
          }),
          openSession: async (_installation, options) => {
            opened.push(options);
            return session;
          },
        }),
        append: async (batch) => ({
          sessionId: batch.sessionId,
          runEpoch: batch.runEpoch,
          accepted: batch.records.length,
          duplicates: 0,
          lastGlobalSeq: batch.records.length,
        }),
        reportStatus: async () => ({}),
      },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  const options = opened[0];
  if (options === undefined) throw new Error('the worker opened no session');
  return options;
}

test('a verifier opens without the tools that change files, a worker keeps them', async () => {
  expect((await openedWith('verifier')).disallowedTools).toEqual(
    expect.arrayContaining(['Write', 'Edit']),
  );
  expect((await openedWith(undefined)).disallowedTools ?? []).not.toContain('Write');
});
