import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StreamAppendRequest } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { buildOarWorkerRuntime } from '../src/cli.js';
import { createHomeAcpRuntime } from '../src/runtime/acp/oar-client.js';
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
