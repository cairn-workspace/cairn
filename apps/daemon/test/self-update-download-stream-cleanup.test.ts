import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { runnerPlatformKey } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('self-update archive download stream cleanup', () => {
  test('closes and listens to WriteStream before removing stagingDir when download stream aborts', async () => {
    const mod = await import('../src/updater/index.js');
    const home = makeTestTempDir('cairn-su-stream-');
    tempDirs.push(home);
    const key = runnerPlatformKey(process.platform, process.arch);

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);

    try {
      const updater = mod.createRunnerSelfUpdater({
        cairnHome: home,
        currentVersion: '0.1.720',
        scriptPath: join(home, 'base', 'cli.mjs'),
        install: { supported: true, reason: null },
        now: () => 1_700_000_000_000,
        isIdle: () => true,
        pauseClaims: () => {},
        resumeClaims: () => {},
        exitForSwap: () => {},
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith('/runner-latest.json')) {
            return new Response(
              JSON.stringify({
                version: '0.1.725',
                files: {
                  [key]: {
                    name: 'cairn-runner-0.1.725.tar.gz',
                    size: 1024,
                    sha256: 'a'.repeat(64),
                  },
                },
              }),
              { status: 200 },
            );
          }
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3, 4]));
              controller.error(new Error('network reset mid-download'));
            },
          });
          return new Response(body, { status: 200 });
        },
        env: { CAIRN_UPDATE_FEED_URL: 'https://feed.example.test' },
      });

      await updater.notifyUpdateAvailable('0.1.725');
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(updater.report().state).toBe('failed');
      expect(updater.report().reason).toBe('failed');
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });
});
