import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { classifyRunnerInstall, pruneOldVersionSlots } from '../src/updater/install.js';
import { renameSyncWithRetry, writeJson0600 } from '../src/updater/state.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeErrno(code: string): NodeJS.ErrnoException {
  const err = new Error(`simulated ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('daemon updater Windows path and file-lock contracts (#8788)', () => {
  test('classifyRunnerInstall recognizes scripts inside versionsDir with Windows backslashes and case-insensitive drive letters', () => {
    const cairnHome = 'C:\\Users\\Alice\\.cairn';
    const insideWinScript =
      'c:\\users\\alice\\.cairn\\self-update\\versions\\0.1.9999\\dist\\cli.mjs';
    const outsideWinScript = 'C:\\Program Files\\CairnCLI\\dist\\cli.mjs';
    const versionsDirNormalized = `${cairnHome}\\self-update\\versions`
      .replaceAll('\\', '/')
      .toLowerCase();

    const isWritable = (candidate: string) =>
      candidate.replaceAll('\\', '/').toLowerCase() === versionsDirNormalized;

    expect(
      classifyRunnerInstall({
        cairnHome,
        scriptPath: insideWinScript,
        env: {},
        isWritable,
      }),
    ).toEqual({ supported: true, reason: null });

    expect(
      classifyRunnerInstall({
        cairnHome,
        scriptPath: outsideWinScript,
        env: {},
        isWritable,
      }),
    ).toEqual({ supported: false, reason: 'read-only' });
  });

  test('renameSyncWithRetry retries transient EPERM/EBUSY/EACCES and fails fast on non-lock errors', () => {
    let attempts = 0;
    let slept = 0;
    renameSyncWithRetry('/tmp/a', '/tmp/b', {
      maxAttempts: 4,
      delayMs: 1,
      renameImpl: () => {
        attempts += 1;
        if (attempts < 3) throw makeErrno(attempts === 1 ? 'EBUSY' : 'EPERM');
      },
      sleepImpl: () => {
        slept += 1;
      },
    });
    expect(attempts).toBe(3);
    expect(slept).toBe(2);

    let fatalAttempts = 0;
    expect(() =>
      renameSyncWithRetry('/tmp/a', '/tmp/b', {
        maxAttempts: 4,
        delayMs: 1,
        renameImpl: () => {
          fatalAttempts += 1;
          throw makeErrno('ENOENT');
        },
        sleepImpl: () => {},
      }),
    ).toThrow('simulated ENOENT');
    expect(fatalAttempts).toBe(1);
  });

  test('writeJson0600 retries transient rename locks and cleans up temp files when rename fails permanently', () => {
    const dir = makeTempDir('cairn-su-write-');
    const target = join(dir, 'state.json');

    let renameCalls = 0;
    writeJson0600(
      target,
      { ok: true, step: 1 },
      {
        renameImpl: (from, to) => {
          renameCalls += 1;
          if (renameCalls === 1) throw makeErrno('EPERM');
          const content = readFileSync(from, 'utf8');
          writeFileSync(to, content, 'utf8');
          rmSync(from, { force: true });
        },
        sleepImpl: () => {},
      },
    );
    expect(renameCalls).toBe(2);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ ok: true, step: 1 });

    expect(() =>
      writeJson0600(
        target,
        { ok: false },
        {
          maxAttempts: 2,
          renameImpl: () => {
            throw makeErrno('EBUSY');
          },
          sleepImpl: () => {},
        },
      ),
    ).toThrow('simulated EBUSY');

    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  test('pruneOldVersionSlots tolerates concurrently vanished staging dirs and locked sibling slots without aborting pruning', () => {
    const home = makeTempDir('cairn-su-prune-');
    const versionsDir = join(home, 'self-update', 'versions');
    const lockedOldSlot = join(versionsDir, '0.1.700');
    const removableOldSlot = join(versionsDir, '0.1.701');
    const keptSlot = join(versionsDir, '0.1.720');
    const vanishedStaging = join(versionsDir, '.staging-vanished');

    for (const dir of [lockedOldSlot, removableOldSlot, keptSlot, vanishedStaging]) {
      mkdirSync(dir, { recursive: true });
    }

    pruneOldVersionSlots(home, {
      keepVersions: new Set(['0.1.720']),
      stagedAfterVersion: '0.1.720',
      blocked: {},
      now: Date.now() + 2 * 60 * 60_000,
      statImpl: (path) => {
        if (path === vanishedStaging) throw makeErrno('ENOENT');
        return { mtimeMs: 0 };
      },
      rmImpl: (path, options) => {
        if (path === lockedOldSlot) throw makeErrno('EBUSY');
        rmSync(path, options);
      },
    });

    expect(existsSync(lockedOldSlot)).toBe(true);
    expect(existsSync(removableOldSlot)).toBe(false);
    expect(existsSync(keptSlot)).toBe(true);
  });
});
