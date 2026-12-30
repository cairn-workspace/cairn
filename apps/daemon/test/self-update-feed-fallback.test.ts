import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runnerPlatformKey } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { createRunnerSelfUpdater } from '../src/updater/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createTarGz(sourceDir: string, outPath: string): { sha256: string; size: number } {
  execFileSync('tar', ['-C', sourceDir, '-czf', outPath, '.']);
  const bytes = readFileSync(outPath);
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'),
    size: bytes.byteLength,
  };
}

describe('daemon runner-artifacts feed fallback', () => {
  test('stageVersion falls back once to desktopRunnerManifestUrl on 404 and does not fall back on 500', async () => {
    const home = makeTestTempDir('cairn-su-fallback-');
    tempDirs.push(home);
    const pkgSrc = makeTestTempDir('cairn-su-fallback-pkg-');
    tempDirs.push(pkgSrc);
    mkdirSync(join(pkgSrc, 'dist'), { recursive: true });
    writeFileSync(
      join(pkgSrc, 'dist', 'cli.mjs'),
      'if (process.argv.includes("--version")) { console.log("0.1.960"); process.exit(0); }\n',
    );
    const tar = join(home, 'runner-fallback.tar.gz');
    const meta = createTarGz(pkgSrc, tar);
    const key = runnerPlatformKey(process.platform, process.arch);

    let mode: '500' | '404-fallback' = '500';
    let clock = 2_000_000;
    const requestedUrls: string[] = [];

    const updater = createRunnerSelfUpdater({
      cairnHome: home,
      currentVersion: '0.1.950',
      scriptPath: join(home, 'base', 'cli.mjs'),
      install: { supported: true, reason: null },
      now: () => clock,
      isIdle: () => true,
      pauseClaims: () => {},
      resumeClaims: () => {},
      exitForSwap: () => {},
      fetchImpl: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === 'https://feed.example.test/download/runner-artifacts/runner-latest.json') {
          return new Response(null, { status: mode === '500' ? 500 : 404 });
        }
        if (url === 'https://feed.example.test/latest/download/runner-latest.json') {
          return new Response(
            JSON.stringify({
              version: '0.1.960',
              files: {
                [key]: {
                  name: 'cairn-runner-0.1.960.tar.gz',
                  size: meta.size,
                  sha256: meta.sha256,
                },
              },
            }),
            { status: 200 },
          );
        }
        if (
          url === 'https://feed.example.test/download/desktop-v0.1.960/cairn-runner-0.1.960.tar.gz'
        ) {
          return new Response(readFileSync(tar), { status: 200 });
        }
        return new Response(null, { status: 404 });
      },
      env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
    });

    await updater.notifyUpdateAvailable('0.1.960');
    expect(updater.report().state).toBe('failed');
    expect(updater.report().reason).toBe('offline');
    expect(requestedUrls).toEqual([
      'https://feed.example.test/download/runner-artifacts/runner-latest.json',
    ]);

    mode = '404-fallback';
    clock += 31 * 60_000;
    requestedUrls.length = 0;
    await updater.notifyUpdateAvailable('0.1.960');
    expect(updater.report().state).toBe('waiting-idle');
    expect(requestedUrls).toEqual([
      'https://feed.example.test/download/runner-artifacts/runner-latest.json',
      'https://feed.example.test/latest/download/runner-latest.json',
      'https://feed.example.test/download/desktop-v0.1.960/cairn-runner-0.1.960.tar.gz',
    ]);
    updater.stop();
  });
});
