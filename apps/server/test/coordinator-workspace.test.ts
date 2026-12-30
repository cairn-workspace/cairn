import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Db } from '../src/db/client.js';
import { chief, chiefThread } from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import {
  COORDINATOR_WORKSPACE_ARCHIVED_GRACE_MS,
  COORDINATOR_WORKSPACE_FILE_TTL_MS,
  coordinatorWorkspaceRoot,
  ensureCoordinatorWorkspace,
  sweepCoordinatorWorkspaces,
} from '../src/services/coordinator/coordinator-workspace.js';
import { openMemoryDb } from './test-db.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedThread(db: Db, threadId: string, archivedAt: number | null = null) {
  const { user, team } = seed(db);
  const now = Date.now();
  const chiefRow = db.select().from(chief).limit(1).get();
  const chiefId = chiefRow?.id ?? 'chief-seed-1';
  if (!chiefRow) {
    db.insert(chief)
      .values({ id: chiefId, userId: user.id, teamId: team.id, createdAt: now })
      .run();
  }
  db.insert(chiefThread)
    .values({
      id: threadId,
      chiefId,
      userId: user.id,
      teamId: team.id,
      projectId: null,
      title: 'Coordinator',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
      archivedAt,
    })
    .run();
}

describe('coordinator workspace isolation & 3-layer GC', () => {
  test('creates per-thread 0700 empty scratch directory and rejects traversal ids', () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-ws-'));
    tempDirs.push(root);

    const dirA = ensureCoordinatorWorkspace(root, 'chief-thread-a');
    const dirAAgain = ensureCoordinatorWorkspace(root, 'chief-thread-a');
    const dirB = ensureCoordinatorWorkspace(root, 'chief-thread-b');
    expect(dirAAgain).toBe(dirA);
    expect(dirA).not.toBe(dirB);
    expect(existsSync(dirA)).toBe(true);
    expect(existsSync(join(dirA, '.git'))).toBe(false);
    expect(statSync(dirA).mode & 0o777).toBe(0o700);

    expect(() => ensureCoordinatorWorkspace(root, '../evil')).toThrow(/unsafe coordinator thread/);
    expect(() => ensureCoordinatorWorkspace(root, 'a/b')).toThrow(/unsafe coordinator thread/);
  });

  test('deletes expired TTL files and evicts oldest files above maxBytesPerWorkspace while keeping fresh files', () => {
    const db = openMemoryDb();
    const root = mkdtempSync(join(tmpdir(), 'cairn-ws-ttl-'));
    tempDirs.push(root);
    seedThread(db, 'chief-live');
    const ws = ensureCoordinatorWorkspace(root, 'chief-live');

    const now = 1_800_000_000_000;
    const expiredPath = join(ws, 'old.txt');
    const midPath = join(ws, 'mid.txt');
    const freshPath = join(ws, 'fresh.txt');
    writeFileSync(expiredPath, 'a'.repeat(50));
    writeFileSync(midPath, 'b'.repeat(60));
    writeFileSync(freshPath, 'c'.repeat(60));

    const expiredDate = new Date(now - COORDINATOR_WORKSPACE_FILE_TTL_MS - 5_000);
    const midDate = new Date(now - 60_000);
    const freshDate = new Date(now - 1_000);
    utimesSync(expiredPath, expiredDate, expiredDate);
    utimesSync(midPath, midDate, midDate);
    utimesSync(freshPath, freshDate, freshDate);

    const nested = join(ws, 'nested');
    mkdirSync(nested);
    const nestedExpired = join(nested, 'stale.txt');
    writeFileSync(nestedExpired, 'z'.repeat(10));
    utimesSync(nestedExpired, expiredDate, expiredDate);

    const outerEmpty = join(ws, 'outer-empty');
    const innerEmpty = join(outerEmpty, 'inner-empty');
    mkdirSync(innerEmpty, { recursive: true });
    const deepExpired = join(innerEmpty, 'deep-stale.txt');
    writeFileSync(deepExpired, 'q'.repeat(5));
    utimesSync(deepExpired, expiredDate, expiredDate);

    const keepParent = join(ws, 'keep-parent');
    const keepChild = join(keepParent, 'keep-child');
    mkdirSync(keepChild, { recursive: true });
    const keepLive = join(keepChild, 'live.txt');
    writeFileSync(keepLive, 'k'.repeat(5));
    utimesSync(keepLive, freshDate, freshDate);

    const infoSpy = vi.fn();
    const res = sweepCoordinatorWorkspaces(
      { db, streamsDir: root, logger: { info: infoSpy } },
      { now, maxBytesPerWorkspace: 65 },
    );

    expect(res.removedWorkspaces).toBe(0);
    expect(res.removedFiles).toBe(4);
    expect(existsSync(expiredPath)).toBe(false);
    expect(existsSync(nested)).toBe(false);
    expect(existsSync(outerEmpty)).toBe(false);
    expect(existsSync(keepLive)).toBe(true);
    expect(existsSync(midPath)).toBe(false);
    expect(existsSync(freshPath)).toBe(true);
    expect(infoSpy).toHaveBeenCalledTimes(1);
  });

  test('logs warnings on unreadable workspace root, skips ENOENT, preserves unreadable subdirs, and logs empty workspace removal', () => {
    const db = openMemoryDb();
    const missingRoot = join(tmpdir(), `cairn-ws-missing-${Date.now()}-${Math.random()}`);
    const warnMissing = vi.fn();
    expect(
      sweepCoordinatorWorkspaces({
        db,
        streamsDir: missingRoot,
        logger: { warn: warnMissing },
      }),
    ).toEqual({ removedWorkspaces: 0, removedFiles: 0, reclaimedBytes: 0 });
    expect(warnMissing).not.toHaveBeenCalled();

    const fileRootParent = mkdtempSync(join(tmpdir(), 'cairn-ws-notdir-'));
    tempDirs.push(fileRootParent);
    writeFileSync(coordinatorWorkspaceRoot(fileRootParent), 'not-a-dir');
    const warnNotDir = vi.fn();
    expect(
      sweepCoordinatorWorkspaces({
        db,
        streamsDir: fileRootParent,
        logger: { warn: warnNotDir },
      }),
    ).toEqual({ removedWorkspaces: 0, removedFiles: 0, reclaimedBytes: 0 });
    expect(warnNotDir).toHaveBeenCalledTimes(1);

    const root = mkdtempSync(join(tmpdir(), 'cairn-ws-perm-'));
    tempDirs.push(root);
    seedThread(db, 'chief-perm');
    const ws = ensureCoordinatorWorkspace(root, 'chief-perm');
    const guardParent = join(ws, 'guard-parent');
    const unreadable = join(guardParent, 'unreadable');
    mkdirSync(unreadable, { recursive: true });
    const emptyOrphan = ensureCoordinatorWorkspace(root, 'chief-empty-orphan');

    chmodSync(unreadable, 0o000);
    const infoSpy = vi.fn();
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    try {
      const res = sweepCoordinatorWorkspaces({
        db,
        streamsDir: root,
        logger: { info: infoSpy },
      });
      expect(res.removedWorkspaces).toBe(1);
      expect(res.removedFiles).toBe(0);
      expect(existsSync(emptyOrphan)).toBe(false);
      expect(existsSync(unreadable)).toBe(true);
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledTimes(2);
    } finally {
      debugSpy.mockRestore();
      chmodSync(unreadable, 0o700);
    }
  });

  test('skips active-turn threads, removes deleted/archived workspaces past grace window', () => {
    const db = openMemoryDb();
    const root = mkdtempSync(join(tmpdir(), 'cairn-ws-gc-'));
    tempDirs.push(root);
    const now = 1_800_000_000_000;

    seedThread(db, 'chief-archived-old', now - COORDINATOR_WORKSPACE_ARCHIVED_GRACE_MS - 1_000);
    seedThread(db, 'chief-archived-recent', now - 10_000);

    const wsMissing = ensureCoordinatorWorkspace(root, 'chief-deleted');
    const wsArchOld = ensureCoordinatorWorkspace(root, 'chief-archived-old');
    const wsArchRecent = ensureCoordinatorWorkspace(root, 'chief-archived-recent');

    writeFileSync(join(wsMissing, 'x.txt'), '123');
    writeFileSync(join(wsArchOld, 'y.txt'), '4567');
    writeFileSync(join(wsArchRecent, 'z.txt'), '89');

    // Active-turn guard protects even a missing/archived workspace while turn is running.
    const res1 = sweepCoordinatorWorkspaces(
      {
        db,
        streamsDir: root,
        isActiveThread: (id) => id === 'chief-deleted',
      },
      { now },
    );
    expect(res1.removedWorkspaces).toBe(1);
    expect(existsSync(wsMissing)).toBe(true);
    expect(existsSync(wsArchOld)).toBe(false);
    expect(existsSync(wsArchRecent)).toBe(true);

    // Once turn is inactive, deleted thread workspace is cleaned up.
    const res2 = sweepCoordinatorWorkspaces({ db, streamsDir: root }, { now });
    expect(res2.removedWorkspaces).toBe(1);
    expect(existsSync(wsMissing)).toBe(false);
  });
});
