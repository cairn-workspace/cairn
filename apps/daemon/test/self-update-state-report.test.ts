import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { idleRunnerAutoUpdateReport } from '../src/updater/report.js';
import {
  emptySelfUpdateState,
  isTransientFsLockError,
  readSelfUpdateState,
  renameSyncWithRetry,
  selfUpdatePaths,
  updateSelfUpdateState,
  writeJson0600,
  writeSelfUpdateState,
} from '../src/updater/state.js';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-updater-state-'));
  tempDirs.push(dir);
  return dir;
}

describe('updater state and report', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('idleRunnerAutoUpdateReport reports unsupported, rolled-back while suppressed, and idle otherwise', () => {
    const home = makeTempHome();

    expect(
      idleRunnerAutoUpdateReport(home, { supported: false, reason: 'homebrew' }, 10_000),
    ).toEqual({
      supported: false,
      state: 'unsupported',
      reason: 'homebrew',
    });

    expect(idleRunnerAutoUpdateReport(home, { supported: true, reason: null }, 10_000)).toEqual({
      supported: true,
      state: 'idle',
    });

    writeSelfUpdateState(home, {
      ...emptySelfUpdateState(),
      blocked: { '0.9.0': { at: 5_000, reason: 'boot failed' } },
      notice: {
        failedVersion: '0.9.0',
        restoredVersion: '0.8.9',
        reason: 'boot failed',
        at: 5_000,
      },
    });

    expect(idleRunnerAutoUpdateReport(home, { supported: true, reason: null }, 10_000)).toEqual({
      supported: true,
      state: 'rolled-back',
      reason: 'blocked',
      failedVersion: '0.9.0',
      restoredVersion: '0.8.9',
    });

    writeSelfUpdateState(home, {
      ...emptySelfUpdateState(),
      notice: {
        failedVersion: '0.9.0',
        restoredVersion: '0.8.9',
        reason: 'boot failed',
        at: 5_000,
      },
    });
    expect(idleRunnerAutoUpdateReport(home, { supported: true, reason: null }, 10_000)).toEqual({
      supported: true,
      state: 'idle',
    });
  });

  test('readSelfUpdateState sanitizes invalid fields, empty strings, and malformed JSON', () => {
    const home = makeTempHome();
    const { stateFile } = selfUpdatePaths(home);
    mkdirSync(selfUpdatePaths(home).root, { recursive: true });

    writeFileSync(stateFile, '{not valid json', 'utf8');
    expect(readSelfUpdateState(home)).toEqual(emptySelfUpdateState());

    writeFileSync(
      stateFile,
      JSON.stringify({
        activeVersion: '',
        previousVersion: '',
        pending: '',
        blocked: {
          good: { at: 100, reason: 'crash' },
          badAt: { at: 'nope', reason: 'crash' },
          badReason: { at: 100, reason: 42 },
          nullEntry: null,
        },
        failures: {
          good: { count: 1, at: 100, retryAt: 200, reason: 'timeout' },
          badCount: { count: '1', at: 100, retryAt: 200, reason: 'timeout' },
          badRetry: { count: 1, at: 100, retryAt: '200', reason: 'timeout' },
          nullEntry: null,
        },
        notice: {
          failedVersion: '1.0.0',
          restoredVersion: '0.9.0',
          reason: 'failed',
          at: 'not-a-number',
        },
      }),
      'utf8',
    );

    expect(readSelfUpdateState(home)).toEqual({
      activeVersion: null,
      previousVersion: null,
      pending: null,
      blocked: { good: { at: 100, reason: 'crash' } },
      failures: { good: { count: 1, at: 100, retryAt: 200, reason: 'timeout' } },
      notice: null,
    });

    writeFileSync(
      stateFile,
      JSON.stringify({
        activeVersion: '1.2.3',
        previousVersion: '1.2.2',
        pending: '1.2.4',
        blocked: [],
        failures: [],
        notice: null,
      }),
      'utf8',
    );
    expect(readSelfUpdateState(home)).toEqual({
      activeVersion: '1.2.3',
      previousVersion: '1.2.2',
      pending: '1.2.4',
      blocked: {},
      failures: {},
      notice: null,
    });
  });

  test('isTransientFsLockError and renameSyncWithRetry retry transient errors up to maxAttempts', () => {
    expect(isTransientFsLockError(Object.assign(new Error('perm'), { code: 'EPERM' }))).toBe(true);
    expect(isTransientFsLockError(Object.assign(new Error('acc'), { code: 'EACCES' }))).toBe(true);
    expect(isTransientFsLockError(Object.assign(new Error('busy'), { code: 'EBUSY' }))).toBe(true);
    expect(isTransientFsLockError(Object.assign(new Error('noent'), { code: 'ENOENT' }))).toBe(
      false,
    );
    expect(isTransientFsLockError(null)).toBe(false);

    const sleeps: number[] = [];
    let calls = 0;
    renameSyncWithRetry('/a', '/b', {
      maxAttempts: 3,
      delayMs: 7,
      sleepImpl: (ms) => sleeps.push(ms),
      renameImpl: () => {
        calls += 1;
        if (calls < 3) {
          throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        }
      },
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([7, 7]);

    const nonTransient = Object.assign(new Error('noent'), { code: 'ENOENT' });
    const spySleep = vi.fn();
    expect(() =>
      renameSyncWithRetry('/a', '/b', {
        maxAttempts: 4,
        delayMs: 5,
        sleepImpl: spySleep,
        renameImpl: () => {
          throw nonTransient;
        },
      }),
    ).toThrow(nonTransient);
    expect(spySleep).not.toHaveBeenCalled();

    const alwaysBusy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    let exhaustedCalls = 0;
    expect(() =>
      renameSyncWithRetry('/a', '/b', {
        maxAttempts: 2,
        delayMs: 0,
        sleepImpl: () => {},
        renameImpl: () => {
          exhaustedCalls += 1;
          throw alwaysBusy;
        },
      }),
    ).toThrow(alwaysBusy);
    expect(exhaustedCalls).toBe(2);
  });

  test('writeJson0600 removes temp file when rename fails and updateSelfUpdateState reclaims stale lock', () => {
    const home = makeTempHome();
    const target = join(home, 'nested', 'data.json');
    expect(() =>
      writeJson0600(
        target,
        { ok: true },
        {
          maxAttempts: 1,
          renameImpl: () => {
            throw Object.assign(new Error('fail'), { code: 'EIO' });
          },
        },
      ),
    ).toThrow('fail');
    expect(readdirSync(join(home, 'nested'))).toEqual([]);

    const { root } = selfUpdatePaths(home);
    const lockDir = join(root, 'state.lock');
    mkdirSync(lockDir, { recursive: true });
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockDir, oldTime, oldTime);

    const updated = updateSelfUpdateState(home, (cur) => ({
      ...cur,
      activeVersion: '2.0.0',
    }));
    expect(updated.activeVersion).toBe('2.0.0');
    expect(existsSync(lockDir)).toBe(false);
  });
});
