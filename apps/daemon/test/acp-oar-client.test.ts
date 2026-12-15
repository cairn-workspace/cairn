import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RawEvent } from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createAcpOarClient, createHomeAcpRuntime } from '../src/runtime/acp/oar-client.js';

const FAKE_AGENT = fileURLToPath(new URL('./acp-fake-agent.mjs', import.meta.url));

function homeWithScenario(scenario: string): string {
  const home = makeTestTempDir('cairn-acp-oar-client-');
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, 'acp.json'),
    JSON.stringify({
      agents: [
        {
          id: 'fake',
          name: 'Fake ACP',
          command: process.execPath,
          args: [FAKE_AGENT],
          env: { FAKE_ACP_SCENARIO: scenario },
        },
      ],
    }),
  );
  return home;
}

describe('acp oar-client session kernel', () => {
  test('enforces capabilities, busy rejection, image refusal, cursor replay, and queued drain', async () => {
    const home = homeWithScenario('default');
    const work = makeTestTempDir('cairn-acp-oar-client-cwd-');
    try {
      const client = createAcpOarClient(createHomeAcpRuntime(home));
      const inst = await client.probeInstallation();
      if (inst?.kind !== 'available') throw new Error('acp unavailable');
      const session = await client.openSession(inst, { cwd: work, model: 'fake' });
      expect(session.capabilities).toEqual({
        queue: { durable: false },
        attribution: 'none',
        images: false,
      });

      const observed: RawEvent[] = [];
      let turnEndedCount = 0;
      const doneTwoTurns = new Promise<void>((resolve) => {
        session.rawEvents((record) => {
          observed.push(record);
          if (
            record.kind === 'frame' &&
            record.body.events.some((event) => event.kind === 'turn_ended')
          ) {
            turnEndedCount += 1;
            if (turnEndedCount >= 2) resolve();
          }
        });
      });

      const rejectedImage = await session.prompt('with image', {
        images: [{ path: '/tmp/not-allowed.png' }],
      });
      expect(rejectedImage).toMatchObject({ kind: 'rejected', code: 'unsupported' });

      const first = await session.prompt('first turn');
      expect(first.kind).toBe('accepted');

      const busy = await session.prompt('concurrent turn');
      expect(busy).toMatchObject({ kind: 'rejected', code: 'busy' });

      const q1 = randomUUID();
      const q2 = randomUUID();
      const queued1 = await session.deliver('drain-me', { inputId: q1 });
      expect(queued1.landed).toBe('queued');
      const queued2 = await session.deliver('withdraw-me', { inputId: q2 });
      expect(queued2.landed).toBe('queued');

      const withdrew = await session.withdraw?.(q2);
      expect(withdrew?.kind).toBe('accepted');
      const withdrewAgain = await session.withdraw?.(q2);
      expect(withdrewAgain).toMatchObject({ kind: 'rejected', code: 'not_queued' });

      await doneTwoTurns;

      const frames = observed.filter((r) => r.kind === 'frame');
      const nonTerminal = frames.filter((f) => f.body.events.length === 0);
      const terminalCompleted = frames.filter((f) =>
        f.body.events.some((e) => e.kind === 'turn_ended' && e.outcome.kind === 'completed'),
      );
      expect(nonTerminal.length).toBeGreaterThan(0);
      expect(terminalCompleted.length).toBe(2);

      const replayed: RawEvent[] = [];
      const stopReplay = session.rawEvents((record) => replayed.push(record), {
        sessionId: session.id,
        afterSeq: 0,
      });
      stopReplay();
      expect(replayed.length).toBeGreaterThan(0);
      expect(replayed[0]?.seq).toBe(1);

      await session.dispose();
      const afterDispose = await session.prompt('after dispose');
      expect(afterDispose.kind).toBe('rejected');
    } finally {
      releaseTestTempDir(home);
      releaseTestTempDir(work);
    }
  });

  test('maps aborted turn_ended outcome into kernel events', async () => {
    const home = homeWithScenario('hang');
    const work = makeTestTempDir('cairn-acp-oar-client-abort-');
    try {
      const client = createAcpOarClient(createHomeAcpRuntime(home));
      const inst = await client.probeInstallation();
      if (inst?.kind !== 'available') throw new Error('acp unavailable');
      const session = await client.openSession(inst, { cwd: work, model: 'fake' });
      const outcomes: string[] = [];
      const gotOutcome = new Promise<void>((resolve) => {
        session.rawEvents((record) => {
          if (record.kind !== 'frame') return;
          for (const event of record.body.events) {
            if (event.kind === 'turn_ended') {
              outcomes.push(event.outcome.kind);
              resolve();
            }
          }
        });
      });

      const started = await session.prompt('slow turn');
      expect(started.kind).toBe('accepted');
      const aborted = await session.abort();
      expect(aborted.kind).toBe('accepted');

      await gotOutcome;
      expect(outcomes.length).toBeGreaterThan(0);
      await session.dispose();
    } finally {
      releaseTestTempDir(home);
      releaseTestTempDir(work);
    }
  });
});
