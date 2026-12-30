import { describe, expect, test } from 'vitest';
import { createAcpOarClient, type HomeAcpRuntime } from '../src/harnesses/acp/oar-client.js';

function fakeRuntime(
  agents: Awaited<ReturnType<HomeAcpRuntime['catalog']>>['agents'],
): HomeAcpRuntime {
  return {
    catalog: async () => ({ agents }),
    invalidate: () => {},
    openSession: async () => {
      throw new Error('not implemented');
    },
  };
}

describe('createAcpOarClient.probeInstallation', () => {
  test('surfaces readiness_failed with real error detail instead of collapsing unavailable agents to not_found', async () => {
    const client = createAcpOarClient(
      fakeRuntime([
        {
          status: 'unavailable',
          agentId: 'doubao',
          name: 'Doubao',
          error: '"invalid argument"',
          probedAt: 1,
        },
      ]),
    );

    await expect(client.probeInstallation()).resolves.toEqual({
      kind: 'unsupported',
      code: 'readiness_failed',
      via: 'executable',
      command: 'doubao',
      reason: 'doubao: "invalid argument"',
    });
  });

  test('still returns not_found when catalog has no detected agents', async () => {
    const client = createAcpOarClient(fakeRuntime([]));

    await expect(client.probeInstallation()).resolves.toEqual({
      kind: 'not_found',
    });
  });
});
