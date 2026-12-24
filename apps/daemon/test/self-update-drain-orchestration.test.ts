import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runnerPlatformKey } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { recordVersionFailure, updateSelfUpdateState } from '../src/self-update/state.js';
import { createRunnerSelfUpdater } from '../src/self-update.js';

const tempDirs: string[] = [];
function tempHome(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

function buildFakeSlotTarball(root: string, version: string) {
  const pkgDir = join(root, `pkg-${version}`);
  mkdirSync(join(pkgDir, 'dist'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@cairn/daemon', version }));
  writeFileSync(
    join(pkgDir, 'dist', 'cli.mjs'),
    `if (process.argv.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }\n`,
  );
  const name = `cairn-runner-${version}-${runnerPlatformKey(process.platform, process.arch)}.tar.gz`;
  const tarPath = join(root, name);
  execFileSync('tar', ['-C', pkgDir, '-czf', tarPath, '.']);
  const bytes = readFileSync(tarPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, sha256, size: bytes.byteLength, name };
}

function makeFeedFetch(
  version: string,
  archive: ReturnType<typeof buildFakeSlotTarball>,
): typeof fetch {
  const platformKey = runnerPlatformKey(process.platform, process.arch);
  const manifest = {
    version,
    publishedAt: '2026-12-24T00:00:00.000Z',
    files: {
      [platformKey]: {
        name: archive.name,
        sha256: archive.sha256,
        size: archive.size,
      },
    },
  };
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('.json')) {
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith(archive.name)) {
      return new Response(new Uint8Array(archive.bytes), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('RunnerSelfUpdater drain orchestration & keepTerminals', () => {
  test('reports live activeTaskCount while waiting-idle and emits state change as tasks finish', async () => {
    const home = tempHome('self-update-active-count-');
    const archive = buildFakeSlotTarball(home, '1.2.0');
    let tasks = 2;
    const reports: Array<ReturnType<typeof updater.report>> = [];
    let swapCode: number | null = null;
    const updater = createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '1.1.0',
      install: { supported: true, reason: null },
      env: { CAIRN_UPDATE_FEED_URL: 'https://updates.example.test' },
      fetchImpl: makeFeedFetch('1.2.0', archive),
      isIdle: () => tasks === 0,
      activeTaskCount: () => tasks,
      pauseClaims: vi.fn(),
      resumeClaims: vi.fn(),
      exitForSwap: (code) => {
        swapCode = code;
      },
      onStateChange: () => {
        reports.push(updater.report());
      },
    });

    await updater.notifyUpdateAvailable('1.2.0', {
      updatePolicy: 'drain',
      forceRetry: true,
      keepTerminals: true,
    });

    const duringDrain = updater.report();
    expect(duringDrain.state).toBe('waiting-idle');
    expect(duringDrain.activeTaskCount).toBe(2);
    expect(duringDrain.keepTerminals).toBe(true);
    expect(updater.shouldKeepTerminals()).toBe(true);

    tasks = 1;
    await updater.tickDrain();
    expect(updater.report().activeTaskCount).toBe(1);
    expect(reports.some((r) => r.state === 'waiting-idle' && r.activeTaskCount === 1)).toBe(true);
    expect(swapCode).toBeNull();

    tasks = 0;
    await updater.tickDrain();
    expect(swapCode).toBe(75);
    updater.stop();
  });

  test('forceRetry clears transient backoff on user-triggered drain while respecting rollback suppression', async () => {
    const home = tempHome('self-update-force-retry-');
    const archive = buildFakeSlotTarball(home, '1.3.0');
    let failFirst = true;
    const realFetch = makeFeedFetch('1.3.0', archive);
    const flakyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (failFirst) {
        failFirst = false;
        return new Response('unavailable', { status: 503 });
      }
      return realFetch(input, init);
    }) as typeof fetch;

    const updater = createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '1.1.0',
      install: { supported: true, reason: null },
      env: { CAIRN_UPDATE_FEED_URL: 'https://updates.example.test' },
      fetchImpl: flakyFetch,
      isIdle: () => false,
      activeTaskCount: () => 1,
      pauseClaims: vi.fn(),
      resumeClaims: vi.fn(),
      exitForSwap: vi.fn(),
    });

    await updater.notifyUpdateAvailable('1.3.0');
    expect(updater.report().state).toBe('failed');
    await updater.notifyUpdateAvailable('1.3.0');
    expect(updater.report().state).toBe('failed');
    await updater.notifyUpdateAvailable('1.3.0', { updatePolicy: 'drain', forceRetry: true });
    expect(updater.report().state).toBe('waiting-idle');
    updater.stop();

    const home2 = tempHome('self-update-suppressed-');
    const archive2 = buildFakeSlotTarball(home2, '1.4.0');
    updateSelfUpdateState(home2, (cur) =>
      recordVersionFailure(cur, {
        version: '1.4.0',
        restoredVersion: '1.1.0',
        reason: 'probation-failed',
        at: Date.now(),
      }),
    );
    const updater2 = createRunnerSelfUpdater({
      cairnHome: home2,
      currentVersion: '1.1.0',
      install: { supported: true, reason: null },
      env: { CAIRN_UPDATE_FEED_URL: 'https://updates.example.test' },
      fetchImpl: makeFeedFetch('1.4.0', archive2),
      isIdle: () => true,
      pauseClaims: vi.fn(),
      resumeClaims: vi.fn(),
      exitForSwap: vi.fn(),
    });
    await updater2.notifyUpdateAvailable('1.4.0', { updatePolicy: 'drain', forceRetry: true });
    expect(updater2.report().state).toBe('rolled-back');
    expect(updater2.report().failedVersion).toBe('1.4.0');
    expect(updater2.report().restoredVersion).toBe('1.1.0');
    updater2.stop();
  });
});
