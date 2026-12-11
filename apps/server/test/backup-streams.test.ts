import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { seed } from '../src/db/seed.js';
import { encryptBackupPayload, unpackTarGz } from '../src/services/backup-archive.js';
import {
  applyPendingRestoreIfAny,
  createBackupService,
  restoreBackupArchiveToDir,
} from '../src/services/backup-service.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';

const fsFault = vi.hoisted(() => ({ stagedStreamCopiesBeforeFailure: Number.POSITIVE_INFINITY }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    copyFileSync: (
      src: Parameters<typeof actual.copyFileSync>[0],
      dest: Parameters<typeof actual.copyFileSync>[1],
      mode?: Parameters<typeof actual.copyFileSync>[2],
    ) => {
      const source = String(src);
      if (
        fsFault.stagedStreamCopiesBeforeFailure <= 0 &&
        /[\\/]\.restore-(?:verify|staged)-[^\\/]+[\\/]streams[\\/]/.test(source)
      ) {
        const error = new Error('simulated stream copy failure') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      if (/[\\/]\.restore-(?:verify|staged)-[^\\/]+[\\/]streams[\\/]/.test(source)) {
        fsFault.stagedStreamCopiesBeforeFailure -= 1;
      }
      return actual.copyFileSync(src, dest, mode);
    },
  };
});

function withTempDir<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = makeTestTempDir('backup-streams-');
  return Promise.resolve(run(dir)).finally(() => releaseTestTempDir(dir));
}

function frame(oarSeq: number, text: string) {
  return { oarSeq, at: oarSeq + 1, kind: 'assistant' as const, payload: { text } };
}

describe('backup covers OAR stream JSONL', () => {
  test('export carries streams JSONL and standalone restore lets OarStreamStore read records, globalSeq, and checkpoint', async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, 'server');
      const streamsDir = join(root, 'streams');
      const dbPath = join(dataDir, 'server.db');
      mkdirSync(dataDir, { recursive: true });
      const opened = openDbWithHandle(dbPath);
      const teamId = seed(opened.db).team.id;
      const store = new OarStreamStore({ db: opened.db, streamsDir, now: () => 1000 });
      const session = await store.createSession({
        teamId,
        kind: 'worker',
        runtime: 'antigravity',
      });
      await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [frame(0, 'one'), frame(1, 'two'), frame(2, 'three')],
      });
      await store.writeCheckpoint({
        sessionId: session.id,
        runEpoch: 1,
        globalSeq: 2,
        viewKind: 'worker',
        state: { foldedThrough: 2 },
      });

      const envKey = randomBytes(32).toString('base64');
      const service = createBackupService({
        dataDir,
        dbPath,
        statusPath: join(dataDir, 'backup-status.json'),
        streamsDir,
        sqlite: opened.sqlite,
        encryptionKeyEnv: envKey,
        minFreeBytes: 1024,
      });

      const exported = await service.exportArchive();
      const entries = unpackTarGz(exported.buffer);
      const streamEntry = entries.find((entry) => entry.path === `streams/${session.id}.jsonl`);
      expect(streamEntry).toBeDefined();
      const archivedRecords = (streamEntry?.content.toString('utf8') ?? '')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { globalSeq: number; oarSeq: number });
      expect(archivedRecords.map((record) => [record.globalSeq, record.oarSeq])).toEqual([
        [1, 0],
        [2, 1],
        [3, 2],
      ]);
      for (const hostFile of ['environment-id', 'secretbox.key', 'vapid.json']) {
        expect(entries.some((entry) => entry.path === hostFile)).toBe(false);
      }

      const restoredDataDir = join(root, 'restored', 'server');
      const restoredStreamsDir = join(root, 'restored', 'streams');
      const manifest = restoreBackupArchiveToDir({
        encryptedArchive: encryptBackupPayload(
          exported.buffer,
          Buffer.from(envKey, 'base64'),
          exported.snapshotId,
        ),
        snapshotId: exported.snapshotId,
        encryptionKey: Buffer.from(envKey, 'base64'),
        targetDataDir: restoredDataDir,
        targetStreamsDir: restoredStreamsDir,
      });
      expect(manifest.files[`streams/${session.id}.jsonl`]).toBeDefined();
      opened.close();

      const restored = openDbWithHandle(join(restoredDataDir, 'server.db'));
      try {
        const restoredStore = new OarStreamStore({
          db: restored.db,
          streamsDir: restoredStreamsDir,
          now: () => 2000,
        });
        const read = await restoredStore.read({
          sessionId: session.id,
          viewKind: 'worker',
          limit: 10,
        });
        expect(read.records.map((record) => [record.globalSeq, record.oarSeq])).toEqual([
          [1, 0],
          [2, 1],
          [3, 2],
        ]);
        expect(read.latestGlobalSeq).toBe(3);
        expect(read.checkpoint).toMatchObject({ globalSeq: 2, state: { foldedThrough: 2 } });
        // Restore bumps non-terminal session runEpoch so stale epoch 1 appends are rejected cleanly.
        await expect(
          restoredStore.append({
            sessionId: session.id,
            runEpoch: 1,
            records: [frame(3, 'stale')],
          }),
        ).rejects.toMatchObject({ status: 409, fields: { code: 'stale_run_epoch' } });
        const appended = await restoredStore.append({
          sessionId: session.id,
          runEpoch: 2,
          records: [frame(0, 'four')],
        });
        expect(appended.lastGlobalSeq).toBe(4);
      } finally {
        restored.close();
      }
      const restoredFile = join(restoredStreamsDir, `${session.id}.jsonl`);
      expect(statSync(restoredFile).mode & 0o777).toBe(0o600);
      expect(statSync(restoredStreamsDir).mode & 0o777).toBe(0o700);
      expect(readFileSync(restoredFile, 'utf8').trim().split('\n')).toHaveLength(4);
    });
  }, 60_000);

  test('a mid-copy restore failure keeps the existing streams directory intact', async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, 'server');
      const streamsDir = join(root, 'streams');
      const dbPath = join(dataDir, 'server.db');
      mkdirSync(dataDir, { recursive: true });
      const opened = openDbWithHandle(dbPath);
      const teamId = seed(opened.db).team.id;
      const store = new OarStreamStore({ db: opened.db, streamsDir, now: () => 1000 });
      const archivedOne = await store.createSession({
        teamId,
        kind: 'worker',
        runtime: 'antigravity',
      });
      const archivedTwo = await store.createSession({
        teamId,
        kind: 'worker',
        runtime: 'antigravity',
      });
      await store.append({ sessionId: archivedOne.id, runEpoch: 1, records: [frame(0, 'one')] });
      await store.append({ sessionId: archivedTwo.id, runEpoch: 1, records: [frame(0, 'two')] });

      const envKey = randomBytes(32).toString('base64');
      const key = Buffer.from(envKey, 'base64');
      const service = createBackupService({
        dataDir,
        dbPath,
        statusPath: join(dataDir, 'backup-status.json'),
        streamsDir,
        sqlite: opened.sqlite,
        encryptionKeyEnv: envKey,
        minFreeBytes: 1024,
      });
      const exported = await service.exportArchive();

      const liveOnly = await store.createSession({
        teamId,
        kind: 'worker',
        runtime: 'antigravity',
      });
      await store.append({ sessionId: liveOnly.id, runEpoch: 1, records: [frame(0, 'live')] });
      const liveFiles = new Map(
        readdirSync(streamsDir).map(
          (name) => [name, readFileSync(join(streamsDir, name))] as const,
        ),
      );
      opened.close();

      fsFault.stagedStreamCopiesBeforeFailure = 1;
      try {
        expect(() =>
          restoreBackupArchiveToDir({
            encryptedArchive: encryptBackupPayload(exported.buffer, key, exported.snapshotId),
            snapshotId: exported.snapshotId,
            encryptionKey: key,
            targetDataDir: dataDir,
            targetStreamsDir: streamsDir,
          }),
        ).toThrow(/simulated stream copy failure/);
      } finally {
        fsFault.stagedStreamCopiesBeforeFailure = Number.POSITIVE_INFINITY;
      }

      expect(readdirSync(streamsDir).sort()).toEqual([...liveFiles.keys()].sort());
      for (const [name, bytes] of liveFiles) {
        expect(readFileSync(join(streamsDir, name)).equals(bytes)).toBe(true);
      }
      expect(readdirSync(root).sort()).toEqual(['server', 'streams']);
    });
  }, 60_000);

  test('restart restore installs streams into the live streams directory', async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, 'server');
      const streamsDir = join(root, 'streams');
      const dbPath = join(dataDir, 'server.db');
      mkdirSync(dataDir, { recursive: true });
      const opened = openDbWithHandle(dbPath);
      const teamId = seed(opened.db).team.id;
      const store = new OarStreamStore({ db: opened.db, streamsDir, now: () => 1000 });
      const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });
      await store.append({ sessionId: session.id, runEpoch: 1, records: [frame(0, 'one')] });

      const envKey = randomBytes(32).toString('base64');
      const service = createBackupService({
        dataDir,
        dbPath,
        statusPath: join(dataDir, 'backup-status.json'),
        streamsDir,
        sqlite: opened.sqlite,
        encryptionKeyEnv: envKey,
        minFreeBytes: 1024,
        onRestart: () => {},
      });
      const snapshot = await service.runBackup('manual');
      const restore = await service.prepareRestore(snapshot.id);
      opened.close();

      const applied = applyPendingRestoreIfAny(dataDir, dbPath, undefined, streamsDir);
      expect(applied).toBe(snapshot.id);
      const restored = openDbWithHandle(dbPath);
      try {
        const restoredStore = new OarStreamStore({
          db: restored.db,
          streamsDir,
          now: () => 3000,
        });
        const read = await restoredStore.read({ sessionId: session.id, viewKind: 'worker' });
        expect(read.records.map((record) => record.globalSeq)).toEqual([1]);
        expect(restore.restoredId).toBe(snapshot.id);
      } finally {
        restored.close();
      }
      expect(statSync(join(streamsDir, `${session.id}.jsonl`)).mode & 0o777).toBe(0o600);
    });
  }, 60_000);

  test('restore bumps active session runEpoch so a runner with a newer watermark gets stale_run_epoch and epoch+1 lands at globalSeq 4', async () => {
    await withTempDir(async (root) => {
      const dataDir = join(root, 'server');
      const streamsDir = join(root, 'streams');
      const dbPath = join(dataDir, 'server.db');
      mkdirSync(dataDir, { recursive: true });
      const opened = openDbWithHandle(dbPath);
      const teamId = seed(opened.db).team.id;
      const store = new OarStreamStore({ db: opened.db, streamsDir, now: () => 1000 });
      const session = await store.createSession({ teamId, kind: 'worker', runtime: 'antigravity' });

      // Append 3 records (globalSeq 1..3, oarSeq 0..2) and take a backup.
      await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [frame(0, 'one'), frame(1, 'two'), frame(2, 'three')],
      });

      const envKey = randomBytes(32).toString('base64');
      const service = createBackupService({
        dataDir,
        dbPath,
        statusPath: join(dataDir, 'backup-status.json'),
        streamsDir,
        sqlite: opened.sqlite,
        encryptionKeyEnv: envKey,
        minFreeBytes: 1024,
        onRestart: () => {},
      });
      const snapshot = await service.runBackup('manual');

      // Advance live stream to globalSeq 6 (oarSeq 3..5) before restoring the seq-3 snapshot.
      await store.append({
        sessionId: session.id,
        runEpoch: 1,
        records: [frame(3, 'four'), frame(4, 'five'), frame(5, 'six')],
      });

      await service.prepareRestore(snapshot.id);
      opened.close();

      expect(applyPendingRestoreIfAny(dataDir, dbPath, undefined, streamsDir)).toBe(snapshot.id);

      const restored = openDbWithHandle(dbPath);
      try {
        const restoredStore = new OarStreamStore({
          db: restored.db,
          streamsDir,
          now: () => 3000,
        });
        const restoredRow = restored.sqlite
          .prepare('SELECT runEpoch FROM session WHERE id = ?')
          .get(session.id) as { runEpoch: number } | undefined;
        expect(restoredRow?.runEpoch).toBe(2);

        // Runner still on epoch 1 with watermark 6 gets distinct stale_run_epoch (not a gap 409).
        await expect(
          restoredStore.append({
            sessionId: session.id,
            runEpoch: 1,
            records: [frame(6, 'seven')],
          }),
        ).rejects.toMatchObject({
          status: 409,
          fields: { code: 'stale_run_epoch' },
        });

        // Next epoch (epoch 2) starts at oarSeq 0 and lands at globalSeq 4..
        const nextEpoch = await restoredStore.append({
          sessionId: session.id,
          runEpoch: 2,
          records: [frame(0, 'resumed-1'), frame(1, 'resumed-2')],
        });
        expect(nextEpoch.lastGlobalSeq).toBe(5);
        const read = await restoredStore.read({
          sessionId: session.id,
          viewKind: 'worker',
          limit: 10,
        });
        expect(read.records.map((r) => [r.runEpoch, r.oarSeq, r.globalSeq])).toEqual([
          [1, 0, 1],
          [1, 1, 2],
          [1, 2, 3],
          [2, 0, 4],
          [2, 1, 5],
        ]);
      } finally {
        restored.close();
      }
    });
  }, 60_000);
});
