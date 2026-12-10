import { mkdirSync, rmSync } from 'node:fs';
import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { createReleaseWatcher } from '../src/services/release-watcher.js';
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
  test('polls runner manifest every 5 minutes independently, preserves ETag 304, and falls back to desktopRunnerManifestUrl on 404', async () => {
    vi.useFakeTimers();
    const homeDir = makeTestTempDir('cairn-watcher-runner-');
    mkdirSync(homeDir, { recursive: true });
    cleanupDirs.push(homeDir);
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.720');
    vi.stubEnv('CAIRN_UPDATE_FEED_URL', 'https://feed.example.test');

    const runnerEtags: Array<string | null> = [];
    const fallbackEtags: Array<string | null> = [];
    let runnerArtifactsStatus: 404 | 200 = 404;
    const runnerVersion = '0.1.728';

    const watcher = createReleaseWatcher({
      homeDir,
      autoStart: true,
      initialDelayMs: 1_000,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const tag = new Headers(init?.headers).get('if-none-match');
        if (url === 'https://feed.example.test/latest/download/desktop-latest.json') {
          return new Response(
            JSON.stringify({
              version: '0.1.725',
              files: {
                arm64: { name: 'Cairn-0.1.725-mac-arm64.zip', size: 100, sha256: 'a'.repeat(64) },
              },
            }),
            { status: 200 },
          );
        }
        if (url === 'https://feed.example.test/download/runner-artifacts/runner-latest.json') {
          runnerEtags.push(tag);
          if (runnerArtifactsStatus === 404) {
            return new Response(null, { status: 404 });
          }
          if (tag === `"etag-${runnerVersion}"`) {
            return new Response(null, { status: 304 });
          }
          return new Response(
            JSON.stringify({
              version: runnerVersion,
              tag: 'runner-artifacts',
              sha: 'b'.repeat(40),
              files: {
                'linux-x64': {
                  name: `cairn-runner-${runnerVersion}-linux-x64.tar.gz`,
                  size: 100,
                  sha256: 'b'.repeat(64),
                },
              },
            }),
            { status: 200, headers: { etag: `"etag-${runnerVersion}"` } },
          );
        }
        if (url === 'https://feed.example.test/latest/download/runner-latest.json') {
          fallbackEtags.push(tag);
          if (tag === '"etag-fallback-725"') {
            return new Response(null, { status: 304 });
          }
          return new Response(
            JSON.stringify({
              version: '0.1.725',
              files: {
                'linux-x64': {
                  name: 'cairn-runner-0.1.725-linux-x64.tar.gz',
                  size: 100,
                  sha256: 'a'.repeat(64),
                },
              },
            }),
            { status: 200, headers: { etag: '"etag-fallback-725"' } },
          );
        }
        throw new Error(`unexpected url: ${url}`);
      },
    });

    try {
      await vi.advanceTimersByTimeAsync(1_100);
      expect(watcher.latestRelease()).toBe('0.1.725');
      expect(watcher.latestRunnerRelease?.()).toBe('0.1.725');
      expect(runnerEtags).toEqual([null]);
      expect(fallbackEtags).toEqual([null]);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(runnerEtags).toEqual([null, null]);
      expect(fallbackEtags).toEqual([null, '"etag-fallback-725"']);
      expect(watcher.latestRunnerRelease?.()).toBe('0.1.725');

      runnerArtifactsStatus = 200;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(watcher.latestRunnerRelease?.()).toBe('0.1.728');
      expect(watcher.latestRelease()).toBe('0.1.725');

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(runnerEtags.at(-1)).toBe('"etag-0.1.728"');
      expect(watcher.latestRunnerRelease?.()).toBe('0.1.728');
    } finally {
      watcher.stop();
      vi.useRealTimers();
    }
  });

  test('POST /api/machine/presence prefers latestRunnerRelease over latestRelease and avoids bogus updates when serverVersion exceeds latestRunnerRelease', async () => {
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.730');
    let runnerLatest: string | null = '0.1.735';
    const s = bootServer({
      authToken: null,
      releaseWatcher: {
        checkNow: async () => '0.1.726',
        latestRelease: () => '0.1.726',
        latestRunnerRelease: () => runnerLatest,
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

    runnerLatest = '0.1.728';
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
});
