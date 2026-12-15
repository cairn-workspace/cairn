import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StreamAppendRequest } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { buildOarWorkerRuntime } from '../src/cli.js';
import { createAcpOarClient, createHomeAcpRuntime } from '../src/runtime/acp/oar-client.js';
import { createOarPresenceCapabilitiesCollector } from '../src/runtime/oar/presence-capabilities.js';
import { runOarWorkerSession } from '../src/runtime/oar/worker-adapter.js';

const FAKE_AGENT = fileURLToPath(new URL('./acp-fake-agent.mjs', import.meta.url));

function homeWithFakeAgent(): string {
  const home = makeTestTempDir('cairn-acp-oar-');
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
          env: { FAKE_ACP_SCENARIO: 'default' },
        },
      ],
    }),
  );
  return home;
}

describe('runtime acp through the worker runtime factory', () => {
  test('oar.worker {runtime:acp} streams the agent records and completes the turn', async () => {
    const home = homeWithFakeAgent();
    const work = makeTestTempDir('cairn-acp-oar-cwd-');
    try {
      const wiring = buildOarWorkerRuntime({
        home,
        runnerCommand: process.execPath,
        acpRuntime: createHomeAcpRuntime(home),
      });
      const { hostToolsBridge: _bridge, ...adapter } = wiring.adapter;
      const appended: StreamAppendRequest['records'] = [];
      const statuses: string[] = [];
      let lastGlobalSeq = 0;
      const result = await runOarWorkerSession(
        {
          sessionId: 'session-acp',
          runtime: 'acp',
          runEpoch: 1,
          prompt: 'say hello',
          cwd: work,
          clientMessageId: 'client-1',
        },
        {
          ...adapter,
          lifecycle: undefined,
          append: async (input) => {
            appended.push(...input.records);
            lastGlobalSeq += input.records.length;
            return { lastGlobalSeq } as never;
          },
          reportStatus: async (input) => {
            statuses.push(input.status);
            return {};
          },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).toBe('completed');
      expect(statuses.at(-1)).toBe('completed');
      const kinds = appended.map((record) => record.kind);
      expect(kinds).toContain('assistant');
      expect(
        appended.some(
          (record) => (record.payload as { event?: string } | undefined)?.event === 'turn_ended',
        ),
      ).toBe(true);
    } finally {
      releaseTestTempDir(work);
      releaseTestTempDir(home);
    }
  }, 30_000);

  test('presence reports the ACP catalog from acp.json', async () => {
    const home = homeWithFakeAgent();
    try {
      const collect = createOarPresenceCapabilitiesCollector({
        acp: createHomeAcpRuntime(home),
        probeTimeoutMs: 10_000,
      });
      // The first presence may beat the probe (grace window); the next one carries the catalog.
      await vi.waitFor(
        async () => {
          const capabilities = await collect();
          expect(capabilities.acp?.agents).toEqual([
            expect.objectContaining({ id: 'fake', name: 'Fake ACP', status: 'available' }),
          ]);
        },
        { timeout: 20_000, interval: 250 },
      );
    } finally {
      releaseTestTempDir(home);
    }
  }, 30_000);
});

describe('ACP OAR client kernel plumbing', () => {
  test('exposes kernel rawEvents cursor replay, refuses unsupported input images, and queues/withdraws held inputs', async () => {
    const home = homeWithFakeAgent();
    const work = makeTestTempDir('cairn-acp-kernel-cwd-');
    try {
      const client = createAcpOarClient(createHomeAcpRuntime(home));
      const installation = await client.probeInstallation();
      expect(installation.kind).toBe('available');
      if (installation.kind !== 'available') return;
      const session = await client.openSession(installation, { cwd: work, model: 'fake' });
      try {
        const seen: number[] = [];
        const unsub = session.rawEvents(
          (event) => {
            seen.push(event.seq);
          },
          { sessionId: session.id, afterSeq: -1 },
        );
        expect(seen.length).toBeGreaterThan(0);

        const imgRefusal = await session.prompt('describe', {
          images: [{ path: '/tmp/not-allowed.png' }],
        });
        expect(imgRefusal.kind).toBe('rejected');
        if (imgRefusal.kind === 'rejected') {
          expect(imgRefusal.code).toBe('unsupported');
        }

        const first = await session.prompt('first turn');
        expect(first.kind).toBe('accepted');

        const inputId = '11111111-1111-4111-8111-111111111111';
        const delivered = await session.deliver('held second turn', { inputId });
        expect(delivered.landed).toBe('queued');

        expect(typeof session.withdraw).toBe('function');
        const withdrawn = await session.withdraw?.(inputId);
        expect(withdrawn?.kind).toBe('accepted');

        const withdrawnAgain = await session.withdraw?.(inputId);
        expect(withdrawnAgain?.kind).toBe('rejected');
        if (withdrawnAgain?.kind === 'rejected') {
          expect(withdrawnAgain.code).toBe('not_queued');
        }

        unsub();
      } finally {
        await session.dispose();
      }
    } finally {
      releaseTestTempDir(work);
      releaseTestTempDir(home);
    }
  }, 30_000);
});
