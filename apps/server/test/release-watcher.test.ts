import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOST_UPDATE_STATUS_FILE, type HostUpdateStatus } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openMemoryDb } from '../src/db/client.js';
import { createReleaseWatcher } from '../src/services/system/release-watcher.js';

const cleanupDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writePlist(homeDir: string): string {
  const plistPath = join(homeDir, 'app.cairn.updater.plist');
  writeFileSync(plistPath, '<plist/>');
  chmodSync(plistPath, 0o600);
  return plistPath;
}

function writeStatus(homeDir: string, status: HostUpdateStatus): void {
  mkdirSync(homeDir, { recursive: true });
  writeFileSync(join(homeDir, HOST_UPDATE_STATUS_FILE), `${JSON.stringify(status)}\n`, {
    mode: 0o600,
  });
}

describe('createReleaseWatcher', () => {
  test('auto-triggers resident host update once when a newer release appears and skips unsupported or rolled-back versions', async () => {
    const homeDir = makeTestTempDir('cairn-watcher-');
    cleanupDirs.push(homeDir);
    const plistPath = writePlist(homeDir);
    vi.stubEnv('CAIRN_MANAGED_BY', 'launchd');
    vi.stubEnv('CAIRN_UPDATER_PLIST', plistPath);
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.720');

    const db = openMemoryDb();
    const triggers: Array<{
      id: string;
      requestedVersion: string | null;
      force?: boolean;
      origin?: 'auto' | 'manual';
    }> = [];
    let manifestVersion = '0.1.725';

    const watcher = createReleaseWatcher({
      db,
      homeDir,
      hostUpdate: {
        trigger: async (request) => {
          triggers.push({
            id: request.id,
            requestedVersion: request.requestedVersion,
            force: request.force,
            origin: request.origin,
          });
        },
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: manifestVersion,
            files: {
              arm64: {
                name: `Cairn-${manifestVersion}-mac-arm64.zip`,
                size: 100,
                sha256: 'a'.repeat(64),
              },
            },
          }),
          { status: 200 },
        ),
    });

    expect(await watcher.checkNow()).toBe('0.1.725');
    expect(watcher.latestRelease()).toBe('0.1.725');
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({ requestedVersion: '0.1.725', origin: 'auto' });
    expect(triggers[0]?.force).not.toBe(true);

    writeStatus(homeDir, {
      pid: process.pid,
      kind: 'background-agent',
      supported: true,
      blocker: null,
      state: 'idle',
      targetVersion: null,
      percent: null,
      reason: 'blocked',
      handledRequestId: triggers[0]?.id ?? null,
      updatedAt: Date.now(),
      rollback: {
        failedVersion: '0.1.725',
        restoredVersion: '0.1.720',
        reason: 'health check failed',
        at: Date.now(),
      },
    });

    expect(await watcher.checkNow()).toBe('0.1.725');
    expect(triggers).toHaveLength(1);

    manifestVersion = '0.1.726';
    expect(await watcher.checkNow()).toBe('0.1.726');
    expect(triggers).toHaveLength(2);
    expect(triggers[1]?.requestedVersion).toBe('0.1.726');
    watcher.stop();
  });

  test('does not trigger update when updater is unsupported and handles offline manifest cleanly', async () => {
    const homeDir = makeTestTempDir('cairn-watcher-unsup-');
    cleanupDirs.push(homeDir);
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.720');

    const db = openMemoryDb();
    const triggers: string[] = [];
    let offline = false;

    const watcher = createReleaseWatcher({
      db,
      homeDir,
      hostUpdate: {
        trigger: async (request) => {
          triggers.push(request.id);
        },
      },
      fetchImpl: async () => {
        if (offline) throw new Error('network unreachable');
        return new Response(
          JSON.stringify({
            version: '0.1.725',
            files: {
              arm64: { name: 'Cairn-0.1.725-mac-arm64.zip', size: 100, sha256: 'a'.repeat(64) },
            },
          }),
          { status: 200 },
        );
      },
    });

    expect(await watcher.checkNow()).toBe('0.1.725');
    expect(watcher.latestRelease()).toBe('0.1.725');
    expect(triggers).toHaveLength(0);

    offline = true;
    expect(await watcher.checkNow()).toBe('0.1.725');
    expect(triggers).toHaveLength(0);
    watcher.stop();
  });

  test('polls every five minutes by default and preserves latest release on ETag 304', async () => {
    vi.useFakeTimers();
    const homeDir = makeTestTempDir('cairn-watcher-etag-');
    cleanupDirs.push(homeDir);
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.720');

    const db = openMemoryDb();
    const seenIfNoneMatch: Array<string | null> = [];
    const watcher = createReleaseWatcher({
      db,
      homeDir,
      autoStart: true,
      initialDelayMs: 1_000,
      fetchImpl: async (url, init) => {
        const href = String(url);
        if (href.includes('runner-latest.json')) {
          return new Response(null, { status: 404 });
        }
        const headers = new Headers(init?.headers);
        const tag = headers.get('if-none-match');
        seenIfNoneMatch.push(tag);
        if (tag === '"etag-725"') {
          return new Response(null, { status: 304 });
        }
        return new Response(
          JSON.stringify({
            version: '0.1.725',
            files: {
              arm64: { name: 'Cairn-0.1.725-mac-arm64.zip', size: 100, sha256: 'a'.repeat(64) },
            },
          }),
          { status: 200, headers: { etag: '"etag-725"' } },
        );
      },
    });

    try {
      await vi.advanceTimersByTimeAsync(1_100);
      expect(seenIfNoneMatch).toEqual([null]);
      expect(watcher.latestRelease()).toBe('0.1.725');

      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(seenIfNoneMatch).toEqual([null]);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(seenIfNoneMatch).toEqual([null, '"etag-725"']);
      expect(watcher.latestRelease()).toBe('0.1.725');
    } finally {
      watcher.stop();
      vi.useRealTimers();
    }
  });

  test('asks the host to update an hour after its previous automatic apply', async () => {
    const homeDir = makeTestTempDir('cairn-watcher-recent-apply-');
    cleanupDirs.push(homeDir);
    writePlist(homeDir);
    vi.stubEnv('CAIRN_MANAGED_BY', 'launchd');
    vi.stubEnv('CAIRN_UPDATER_PLIST', join(homeDir, 'app.cairn.updater.plist'));
    vi.stubEnv('CAIRN_SERVER_VERSION', '0.1.720');

    const db = openMemoryDb();
    const baseNow = 1_700_000_000_000;
    writeStatus(homeDir, {
      pid: process.pid,
      kind: 'desktop',
      supported: true,
      blocker: null,
      state: 'idle',
      targetVersion: null,
      percent: null,
      reason: null,
      handledRequestId: null,
      updatedAt: baseNow,
      lastAutoAppliedAt: baseNow - 60 * 60_000,
    });

    const triggers: Array<{ requestedVersion: string | null; origin?: string }> = [];
    const watcher = createReleaseWatcher({
      db,
      homeDir,
      hostUpdate: {
        now: () => baseNow,
        trigger: async (request) => {
          triggers.push({ requestedVersion: request.requestedVersion, origin: request.origin });
        },
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: '0.1.725',
            files: {
              arm64: { name: 'Cairn-0.1.725-mac-arm64.zip', size: 100, sha256: 'a'.repeat(64) },
            },
          }),
          { status: 200 },
        ),
    });

    expect(await watcher.checkNow()).toBe('0.1.725');
    expect(triggers).toEqual([{ requestedVersion: '0.1.725', origin: 'auto' }]);
    watcher.stop();
  });

  test('polls runner-latest.json independently when desktop latest.json returns 404 and exposes latestRunnerRelease without triggering host updates', async () => {
    const homeDir = makeTestTempDir('cairn-watcher-runner-feed-');
    cleanupDirs.push(homeDir);
    const plistPath = writePlist(homeDir);
    vi.stubEnv('CAIRN_MANAGED_BY', 'launchd');
    vi.stubEnv('CAIRN_UPDATER_PLIST', plistPath);

    const db = openMemoryDb();
    const triggers: string[] = [];
    const seenRunnerEtags: Array<string | null> = [];
    const watcher = createReleaseWatcher({
      db,
      homeDir,
      hostUpdate: {
        trigger: async (request) => {
          triggers.push(request.id);
        },
      },
      fetchImpl: async (url, init) => {
        const href = String(url);
        if (href.includes('runner-latest.json')) {
          const headers = new Headers(init?.headers);
          const tag = headers.get('if-none-match');
          seenRunnerEtags.push(tag);
          if (tag === '"runner-etag-1313"') {
            return new Response(null, { status: 304 });
          }
          return new Response(
            JSON.stringify({
              version: '0.1.1313',
              tag: 'runner-artifacts',
              files: {
                'linux-x64': {
                  name: 'cairn-runner-0.1.1313-linux-x64.tar.gz',
                  size: 123,
                  sha256: 'b'.repeat(64),
                },
              },
            }),
            { status: 200, headers: { etag: '"runner-etag-1313"' } },
          );
        }
        return new Response('Not Found', { status: 404 });
      },
    });

    expect(await watcher.checkNow()).toBeNull();
    expect(watcher.latestRelease()).toBeNull();
    expect(watcher.latestRunnerRelease?.()).toBe('0.1.1313');
    expect(triggers).toHaveLength(0);

    await watcher.checkNow();
    expect(seenRunnerEtags).toEqual([null, '"runner-etag-1313"']);
    expect(watcher.latestRunnerRelease?.()).toBe('0.1.1313');
    watcher.stop();
  });

  test('stop cancels auto-started boot and poll timers and suppresses subsequent checkNow calls', async () => {
    vi.useFakeTimers();
    try {
      const homeDir = makeTestTempDir('cairn-release-watcher-stop-');
      cleanupDirs.push(homeDir);
      const db = openMemoryDb();
      let fetchCalls = 0;
      const watcher = createReleaseWatcher({
        db,
        homeDir,
        autoStart: true,
        initialDelayMs: 50,
        pollIntervalMs: 100,
        hostUpdate: {
          trigger: async () => {},
        },
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response('Not Found', { status: 404 });
        },
      });

      expect(vi.getTimerCount()).toBe(2);
      watcher.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(fetchCalls).toBe(0);
      expect(await watcher.checkNow()).toBeNull();
      expect(fetchCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
