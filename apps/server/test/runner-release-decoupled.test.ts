import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { bootServer, issueApiKey, type TestServer } from './helpers.js';

const cleanupDirs: string[] = [];
const servers: TestServer[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const s of servers.splice(0)) s.dispose();
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function reqWith(
  s: TestServer,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json', ...headers } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}

describe('decoupled runner release watcher and presence signaling', () => {
  test('POST /api/machine/presence prefers the own runner package of the server over latestRelease and avoids bogus updates when serverVersion exceeds it', async () => {
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.730');
    const packagesDir = makeTestTempDir('cairn-runner-packages-');
    cleanupDirs.push(packagesDir);
    const publish = (version: string) =>
      writeFileSync(
        join(packagesDir, 'runner-latest.json'),
        JSON.stringify({
          version,
          tag: 'runner-artifacts',
          protocol: RUNNER_PROTOCOL_VERSION,
          files: {},
        }),
      );
    publish('0.1.735');
    const s = bootServer({
      authToken: null,
      runnerPackagesDir: packagesDir,
      releaseWatcher: {
        checkNow: async () => '0.1.726',
        latestRelease: () => '0.1.726',
        stop: () => {},
      },
    });
    servers.push(s);

    const apiKey = await issueApiKey(s);
    const enrollRes = await reqWith(
      s,
      'POST',
      '/api/machine/enroll',
      { authorization: `Bearer ${apiKey}` },
      {
        teamId: s.team.id,
        name: 'runner-decoupled',
        cliVersion: '0.2.3',
      },
    );
    expect(enrollRes.status).toBe(200);
    const enrolled = (await enrollRes.json()) as { machineId: string; token: string };
    const mHeaders = { authorization: `Bearer ${enrolled.token}` };

    const runnerAhead = (await (
      await reqWith(s, 'POST', '/api/machine/presence', mHeaders, {
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.1.730',
          runnerAutoUpdate: { supported: true, state: 'idle' },
        },
      })
    ).json()) as { update?: { targetVersion: string } };
    expect(runnerAhead.update).toEqual({ targetVersion: '0.1.735' });

    publish('0.1.728');
    const currentOnRunnerFeed = (await (
      await reqWith(s, 'POST', '/api/machine/presence', mHeaders, {
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.1.728',
          runnerAutoUpdate: { supported: true, state: 'idle' },
        },
      })
    ).json()) as { update?: { targetVersion: string } };
    expect(currentOnRunnerFeed.update).toBeUndefined();
  });

  test('POST /api/machine/presence offers latestRunnerRelease to a runner stuck on 0.2.0-hot.* when serverVersion and desktop latestRelease are null', async () => {
    vi.stubEnv('CAIRN_SERVER_VERSION', '');
    const s = bootServer({
      authToken: null,
      releaseWatcher: {
        checkNow: async () => null,
        latestRelease: () => null,
        latestRunnerRelease: () => '0.1.1313',
        stop: () => {},
      },
    });
    servers.push(s);

    const apiKey = await issueApiKey(s);
    const enrollRes = await reqWith(
      s,
      'POST',
      '/api/machine/enroll',
      { authorization: `Bearer ${apiKey}` },
      {
        teamId: s.team.id,
        name: 'runner-hot-stamped',
        cliVersion: '0.2.3',
      },
    );
    expect(enrollRes.status).toBe(200);
    const enrolled = (await enrollRes.json()) as { machineId: string; token: string };
    const mHeaders = { authorization: `Bearer ${enrolled.token}` };

    const presence = (await (
      await reqWith(s, 'POST', '/api/machine/presence', mHeaders, {
        cliVersion: '0.2.3',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          runnerReleaseVersion: '0.2.0-hot.20261215065924.gf57ad05',
          runnerAutoUpdate: { supported: true, state: 'idle' },
        },
      })
    ).json()) as { update?: { targetVersion: string } };
    expect(presence.update).toEqual({ targetVersion: '0.1.1313' });
  });
});
