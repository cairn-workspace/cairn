import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  COMPACT_SLACK_LINES,
  createSessionLifecycleSpool,
  ORPHAN_SPOOL_MAX_AGE_MS,
} from '../src/engine/session-lifecycle-spool.js';

interface TestState {
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly runEpoch: number;
}

interface TestRecord {
  readonly sessionId: string;
  readonly seq: number;
  readonly kind: string;
}

const tempDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-lifecycle-spool-'));
  tempDirs.push(dir);
  return dir;
}

function isTestState(value: unknown): value is TestState {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.sessionId === 'string' &&
    typeof v.nativeSessionId === 'string' &&
    Number.isInteger(v.runEpoch)
  );
}

function isTestRecord(value: unknown): value is TestRecord {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.sessionId === 'string' && Number.isInteger(v.seq) && typeof v.kind === 'string';
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('issue #8184: unified SessionLifecycleSpool', () => {
  test('persists, reloads, and clears per-session resume state and tolerates corrupt JSON', () => {
    const dir = makeDir();
    const spool = createSessionLifecycleSpool<TestState, TestRecord>({
      directory: dir,
      filePrefix: 'helper-',
      spoolSuffix: '.jsonl',
      logTag: 'helper-upload',
      isState: isTestState,
      isRecord: isTestRecord,
    });

    expect(spool.loadState('sess-1')).toBeUndefined();
    spool.saveState('sess-1', {
      sessionId: 'sess-1',
      nativeSessionId: 'native-abc',
      runEpoch: 2,
    });
    expect(spool.loadState('sess-1')).toEqual({
      sessionId: 'sess-1',
      nativeSessionId: 'native-abc',
      runEpoch: 2,
    });

    spool.clearState('sess-1');
    expect(spool.loadState('sess-1')).toBeUndefined();

    writeFileSync(join(dir, 'helper-sess-bad.json'), '{not-json', 'utf8');
    expect(spool.loadState('sess-bad')).toBeUndefined();
  });

  test('appends, recovers truncated/corrupt JSONL lines, compacts on trim, and lists pending spools', () => {
    const dir = makeDir();
    const spoolPath = join(dir, 'helper-sess%2F1.jsonl');
    writeFileSync(
      spoolPath,
      '{"sessionId":"sess/1","seq":1,"kind":"delta"}\n{corrupt\n{"sessionId":"sess/1","seq":2,"kind":"delta"}',
      'utf8',
    );

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spool = createSessionLifecycleSpool<TestState, TestRecord>({
      directory: dir,
      filePrefix: 'helper-',
      spoolSuffix: '.jsonl',
      logTag: 'helper-upload',
      isState: isTestState,
      isRecord: isTestRecord,
    });

    spool.appendSpool('sess/1', [{ sessionId: 'sess/1', seq: 3, kind: 'done' }]);
    expect(warn).toHaveBeenCalled();
    expect(spool.readSpool('sess/1')).toEqual([
      { sessionId: 'sess/1', seq: 1, kind: 'delta' },
      { sessionId: 'sess/1', seq: 2, kind: 'delta' },
      { sessionId: 'sess/1', seq: 3, kind: 'done' },
    ]);

    const pending = spool.listPendingSpools();
    expect(pending).toEqual([
      {
        sessionId: 'sess/1',
        records: [
          { sessionId: 'sess/1', seq: 1, kind: 'delta' },
          { sessionId: 'sess/1', seq: 2, kind: 'delta' },
          { sessionId: 'sess/1', seq: 3, kind: 'done' },
        ],
      },
    ]);

    const bulk = Array.from({ length: COMPACT_SLACK_LINES + 10 }, (_, i) => ({
      sessionId: 'sess/1',
      seq: i + 10,
      kind: 'delta',
    }));
    spool.appendSpool('sess/1', bulk);
    spool.trimSpool('sess/1', [{ sessionId: 'sess/1', seq: 99, kind: 'done' }]);
    expect(spool.readSpool('sess/1')).toEqual([{ sessionId: 'sess/1', seq: 99, kind: 'done' }]);

    spool.trimSpool('sess/1', []);
    expect(spool.readSpool('sess/1')).toEqual([]);
    expect(spool.listPendingSpools()).toEqual([]);
  });

  test('reads legacy .unacked.json fallback and sweeps expired orphan spools', () => {
    const dir = makeDir();
    mkdirSync(dir, { recursive: true });
    const legacyFile = join(dir, 'worker-sess-legacy.unacked.json');
    writeFileSync(
      legacyFile,
      JSON.stringify([{ sessionId: 'sess-legacy', seq: 1, kind: 'delta' }]),
      'utf8',
    );
    const orphanFile = join(dir, 'worker-old.unacked.jsonl');
    writeFileSync(orphanFile, '{"sessionId":"old","seq":1,"kind":"delta"}\n', 'utf8');
    const expired = new Date(Date.now() - ORPHAN_SPOOL_MAX_AGE_MS - 60_000);
    utimesSync(orphanFile, expired, expired);

    const spool = createSessionLifecycleSpool<TestState, TestRecord>({
      directory: dir,
      filePrefix: 'worker-',
      spoolSuffix: '.unacked.jsonl',
      legacySpoolSuffix: '.unacked.json',
      logTag: 'lifecycle-store',
      isState: isTestState,
      isRecord: isTestRecord,
    });

    expect(spool.readSpool('sess-legacy')).toEqual([
      { sessionId: 'sess-legacy', seq: 1, kind: 'delta' },
    ]);
    expect(spool.readSpool('old')).toEqual([]);
    spool.discardSpool('sess-legacy');
    expect(spool.readSpool('sess-legacy')).toEqual([]);
  });

  test('sweeps expired legacy orphans, preserves fresh/unrelated files, discards cold on-disk spools, and degrades safely on unreadable spool', () => {
    const dir = makeDir();
    const expiredLegacy = join(dir, 'worker-expired-legacy.unacked.json');
    const freshJsonl = join(dir, 'worker-fresh.unacked.jsonl');
    const unrelatedExpired = join(dir, 'other-old.unacked.jsonl');
    const coldSpool = join(dir, 'worker-cold.unacked.jsonl');

    writeFileSync(expiredLegacy, '[]', 'utf8');
    writeFileSync(freshJsonl, '{"sessionId":"fresh","seq":1,"kind":"delta"}\n', 'utf8');
    writeFileSync(unrelatedExpired, '{"sessionId":"other","seq":1,"kind":"delta"}\n', 'utf8');
    writeFileSync(coldSpool, '{"sessionId":"cold","seq":1,"kind":"delta"}\n', 'utf8');

    const expired = new Date(Date.now() - ORPHAN_SPOOL_MAX_AGE_MS - 60_000);
    utimesSync(expiredLegacy, expired, expired);
    utimesSync(unrelatedExpired, expired, expired);

    const spool = createSessionLifecycleSpool<TestState, TestRecord>({
      directory: dir,
      filePrefix: 'worker-',
      orphanPrefix: 'worker-',
      spoolSuffix: '.unacked.jsonl',
      legacySpoolSuffix: '.unacked.json',
      logTag: 'lifecycle-store',
      isState: isTestState,
      isRecord: isTestRecord,
    });

    expect(existsSync(expiredLegacy)).toBe(false);
    expect(existsSync(freshJsonl)).toBe(true);
    expect(existsSync(unrelatedExpired)).toBe(true);

    spool.discardSpool('cold');
    expect(existsSync(coldSpool)).toBe(false);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dirCollision = join(dir, 'worker-bad-dir.unacked.jsonl');
    mkdirSync(dirCollision);
    expect(spool.readSpool('bad-dir')).toEqual([]);
    expect(warn).toHaveBeenCalled();

    const nestedDir = join(makeDir(), 'nested', 'spools');
    const nestedSpool = createSessionLifecycleSpool<TestState, TestRecord>({
      directory: nestedDir,
      filePrefix: 'worker-',
      spoolSuffix: '.unacked.jsonl',
      logTag: 'lifecycle-store',
      isState: isTestState,
      isRecord: isTestRecord,
    });
    nestedSpool.appendSpool('s-nested', [{ sessionId: 's-nested', seq: 1, kind: 'delta' }]);
    expect(nestedSpool.readSpool('s-nested')).toEqual([
      { sessionId: 's-nested', seq: 1, kind: 'delta' },
    ]);
  });
});
