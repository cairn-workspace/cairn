import { closeSync, fsyncSync, openSync, truncateSync } from 'node:fs';
import { stat as statFile } from 'node:fs/promises';
import { foldsStreamTokenUsageForRole } from '@cairn/oar-runtime';
import {
  createStreamViewCheckpointAccumulator,
  foldStreamViewCheckpointRecord,
  type StreamFileRecord,
} from '@cairn/shared';
import {
  consumeWorkerUsageRecord,
  DEFAULT_MAX_CACHED_RECORDS,
  DEFAULT_MAX_CACHED_SESSIONS,
  fingerprintFrame,
  fingerprintOf,
  oarStreamPath,
  parseStreamBytes,
  parseStreamBytesAsync,
  probeFirstDurableRecord,
  readBytesRangeVerified,
  readFullSnapshot,
  readFullSnapshotAsync,
  readOarStreamFileRecords,
  sameFileIdentity,
  statFingerprint,
} from './oar-stream-file-io.js';
import {
  createProviderFailureFoldState,
  foldProviderFailureRecord,
} from './oar-stream-provider-failure.js';
import type {
  CachedStreamEntry,
  SessionRow,
  StreamFileFingerprint,
  StreamPosition,
} from './oar-stream-store-types.js';
import { frameKeyOf } from './oar-stream-store-types.js';
import {
  invalidateOarStreamTail,
  recordOarStreamTailAppend,
  seedOarStreamTail,
} from './oar-stream-tail-cache.js';

export class OarStreamCache {
  private readonly positions = new Map<string, StreamPosition>();
  private readonly readCache = new Map<string, CachedStreamEntry>();
  private readonly maxCachedSessions: number;
  private readonly maxCachedRecords: number;
  private readonly stats = { hits: 0, coldReads: 0, incrementalReads: 0, evictions: 0 };
  constructor(
    private readonly streamsDir: string,
    options?: { maxCachedSessions?: number; maxCachedRecords?: number },
  ) {
    this.maxCachedSessions = options?.maxCachedSessions ?? DEFAULT_MAX_CACHED_SESSIONS;
    this.maxCachedRecords = options?.maxCachedRecords ?? DEFAULT_MAX_CACHED_RECORDS;
  }
  cacheStats() {
    return {
      sessions: this.readCache.size,
      records: this.cachedRecords(() => true),
      ...this.stats,
    };
  }
  /** True when the stream JSONL already carries a complete record for this session. */
  hasDurableRecords(sessionId: string): boolean {
    const path = oarStreamPath(this.streamsDir, sessionId);
    const fp = statFingerprint(path);
    if (fp === null || fp.fileSize === 0) return false;
    const cached = this.readCache.get(sessionId);
    if (
      cached !== undefined &&
      cached.records.length > 0 &&
      sameFileIdentity(cached.fingerprint, fp)
    ) {
      return true;
    }
    try {
      const probe = probeFirstDurableRecord(path, sessionId);
      if (probe === 'durable') return true;
      if (probe === 'empty_or_torn') return false;
      return readOarStreamFileRecords(this.streamsDir, sessionId).length > 0;
    } catch {
      // A corrupt stream is not proof of a live opening; the usual failure path applies.
      return false;
    }
  }

  hasDurableRunnerRecordsForEpoch(sessionId: string, runEpoch: number): boolean {
    const path = oarStreamPath(this.streamsDir, sessionId);
    const fp = statFingerprint(path);
    if (fp === null || fp.fileSize === 0) return false;
    const cachedPos = this.positions.get(sessionId);
    if (
      cachedPos !== undefined &&
      cachedPos.fileFingerprint !== null &&
      sameFileIdentity(cachedPos.fileFingerprint, fp)
    ) {
      return cachedPos.runnerCursors[String(runEpoch)] !== undefined;
    }
    const cached = this.readCache.get(sessionId);
    if (cached !== undefined && sameFileIdentity(cached.fingerprint, fp)) {
      return cached.records.some((r) => r.runEpoch === runEpoch && r.serverOwned !== true);
    }
    try {
      if (runEpoch === 1) {
        const probe = probeFirstDurableRecord(path, sessionId, { runnerOnly: true });
        if (probe === 'durable') return true;
        if (probe === 'empty_or_torn') return false;
      }
      return readOarStreamFileRecords(this.streamsDir, sessionId, { healTornTail: true }).some(
        (r) => r.runEpoch === runEpoch && r.serverOwned !== true,
      );
    } catch {
      return false;
    }
  }

  positionFor(row: SessionRow, options?: { assumeEmpty?: boolean }): StreamPosition {
    const path = oarStreamPath(this.streamsDir, row.id);
    const fp = statFingerprint(path);
    const cached = this.positions.get(row.id);
    if (cached) {
      const unchanged =
        cached.fileFingerprint === null
          ? fp === null
          : fp !== null && sameFileIdentity(cached.fileFingerprint, fp);
      if (unchanged) return cached;
      this.positions.delete(row.id);
    }
    if (options?.assumeEmpty) {
      if (fp !== null) {
        try {
          truncateSync(path, 0);
          invalidateOarStreamTail(path);
        } catch {
          // Best-effort clear of torn-only line 1 before appending server-owned error.
        }
      }
      const emptyPosition: StreamPosition = {
        cursors: {},
        runnerCursors: {},
        fingerprints: new Map(),
        maxGlobalSeq: 0,
        syncedGlobalSeq: 0,
        fileFingerprint: statFingerprint(path),
        workerUsage: { scopes: {} },
        viewFold: createStreamViewCheckpointAccumulator(),
        providerFailure: createProviderFailureFoldState(),
      };
      this.positions.set(row.id, emptyPosition);
      return emptyPosition;
    }
    const records = this.readFileRecords(row.id, { healTornTail: true });
    const position: StreamPosition = {
      cursors: {},
      runnerCursors: {},
      fingerprints: new Map(),
      maxGlobalSeq: 0,
      syncedGlobalSeq: 0,
      fileFingerprint: statFingerprint(path),
      workerUsage: { scopes: {} },
      viewFold: createStreamViewCheckpointAccumulator(),
      providerFailure: createProviderFailureFoldState(),
    };
    for (const record of records) {
      const key = String(record.runEpoch);
      const cursor = position.cursors[key] ?? -1;
      if (record.oarSeq !== cursor + 1) {
        throw new Error(
          `corrupt stream ${row.id}: epoch ${record.runEpoch} expected oarSeq ${cursor + 1}, got ${record.oarSeq}`,
        );
      }
      position.cursors[key] = record.oarSeq;
      const serverOwned = record.serverOwned === true;
      const runnerSeq = (position.runnerCursors[key] ?? -1) + 1;
      if (!serverOwned) position.runnerCursors[key] = runnerSeq;
      position.fingerprints.set(
        frameKeyOf(record.runEpoch, serverOwned ? record.oarSeq : runnerSeq, serverOwned),
        fingerprintFrame({ at: record.at, kind: record.kind, payload: record.payload }),
      );
      position.maxGlobalSeq = record.globalSeq;
      if (foldsStreamTokenUsageForRole(row.kind))
        consumeWorkerUsageRecord(position.workerUsage, record);
      foldStreamViewCheckpointRecord(position.viewFold, record);
      foldProviderFailureRecord(position.providerFailure, record);
    }
    this.positions.set(row.id, position);
    return position;
  }

  readFileRecords(
    sessionId: string,
    options?: { healTornTail?: boolean },
  ): readonly StreamFileRecord[] {
    const path = oarStreamPath(this.streamsDir, sessionId);
    const fp = statFingerprint(path);
    if (fp === null) {
      this.deleteCacheEntry(sessionId);
      invalidateOarStreamTail(path);
      return [];
    }
    const cached = this.readCache.get(sessionId);
    if (
      cached !== undefined &&
      sameFileIdentity(cached.fingerprint, fp) &&
      (options?.healTornTail !== true || cached.validBytes === fp.fileSize)
    ) {
      this.touchCacheEntry(sessionId, cached);
      this.stats.hits += 1;
      return cached.records;
    }
    if (options?.healTornTail === true) {
      return this.loadFullIntoCache(sessionId, path, true);
    }
    if (cached !== undefined) {
      if (
        cached.fingerprint.dev === fp.dev &&
        cached.fingerprint.ino === fp.ino &&
        fp.fileSize > cached.validBytes
      ) {
        try {
          const deltaBytes = readBytesRangeVerified(
            path,
            cached.fingerprint,
            cached.validBytes,
            fp.fileSize,
          );
          const parsed = parseStreamBytes(sessionId, deltaBytes, cached.records.length + 1);
          if (parsed.records.length > 0) {
            for (const record of parsed.records) cached.records.push(record);
          }
          cached.validBytes += parsed.consumedBytes;
          cached.fingerprint = fp;
          this.touchCacheEntry(sessionId, cached);
          this.evictCacheOverBudget(sessionId);
          this.stats.incrementalReads += 1;
          seedOarStreamTail(path, sessionId, cached.records);
          return cached.records;
        } catch {
          // Fall through to a full reload: recovers from reused inodes / in-place rewrites,
          // and still throws if the underlying stream file is genuinely corrupt.
          this.deleteCacheEntry(sessionId);
        }
      } else {
        this.deleteCacheEntry(sessionId);
      }
    }
    return this.loadFullIntoCache(sessionId, path, false);
  }

  async readFileRecordsAsync(sessionId: string): Promise<readonly StreamFileRecord[]> {
    const path = oarStreamPath(this.streamsDir, sessionId);
    let fp: StreamFileFingerprint | null = null;
    try {
      fp = fingerprintOf(await statFile(path));
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw err;
    }
    if (fp === null) {
      this.deleteCacheEntry(sessionId);
      invalidateOarStreamTail(path);
      return [];
    }
    const cached = this.readCache.get(sessionId);
    if (cached !== undefined && sameFileIdentity(cached.fingerprint, fp)) {
      this.touchCacheEntry(sessionId, cached);
      this.stats.hits += 1;
      return cached.records;
    }
    if (
      cached !== undefined &&
      cached.fingerprint.dev === fp.dev &&
      cached.fingerprint.ino === fp.ino &&
      fp.fileSize > cached.validBytes
    )
      return this.readFileRecords(sessionId);
    if (cached !== undefined) this.deleteCacheEntry(sessionId);
    const snapshot = await readFullSnapshotAsync(path);
    if (snapshot === null) {
      this.deleteCacheEntry(sessionId);
      invalidateOarStreamTail(path);
      return [];
    }
    const parsed = await parseStreamBytesAsync(sessionId, snapshot.bytes, 1);
    this.stats.coldReads += 1;
    const latest = this.readCache.get(sessionId);
    if (
      latest !== undefined &&
      latest !== cached &&
      latest.fingerprint.dev === snapshot.fingerprint.dev &&
      latest.fingerprint.ino === snapshot.fingerprint.ino &&
      latest.validBytes >= parsed.consumedBytes
    ) {
      this.touchCacheEntry(sessionId, latest);
      return latest.records;
    }
    if (snapshot.bytes.length === snapshot.fingerprint.fileSize) {
      this.storeCacheEntry(sessionId, {
        fingerprint: snapshot.fingerprint,
        validBytes: parsed.consumedBytes,
        records: parsed.records,
      });
      seedOarStreamTail(path, sessionId, parsed.records);
    } else {
      this.deleteCacheEntry(sessionId);
    }
    return parsed.records;
  }

  private loadFullIntoCache(
    sessionId: string,
    path: string,
    healTornTail: boolean,
  ): readonly StreamFileRecord[] {
    const snapshot = readFullSnapshot(path);
    if (snapshot === null) {
      this.deleteCacheEntry(sessionId);
      invalidateOarStreamTail(path);
      return [];
    }
    const parsed = parseStreamBytes(sessionId, snapshot.bytes, 1);
    let cacheFp: StreamFileFingerprint | null =
      snapshot.bytes.length === snapshot.fingerprint.fileSize ? snapshot.fingerprint : null;
    if (parsed.hasTornTail && healTornTail) {
      truncateSync(path, parsed.consumedBytes);
      invalidateOarStreamTail(path);
      const healed = statFingerprint(path);
      cacheFp = healed !== null && healed.fileSize === parsed.consumedBytes ? healed : null;
    }
    this.stats.coldReads += 1;
    if (cacheFp !== null) {
      this.storeCacheEntry(sessionId, {
        fingerprint: cacheFp,
        validBytes: parsed.consumedBytes,
        records: parsed.records,
      });
      seedOarStreamTail(path, sessionId, parsed.records);
    } else {
      this.deleteCacheEntry(sessionId);
    }
    return parsed.records;
  }

  /**
   * fdatasync covers a file's content and size, not the directory entry created by a lazy
   * open. Sync streamsDir once when a session file first appears so an acked first batch
   * survives power loss on filesystems that journal the entry separately.
   */
  syncStreamsDirectory(): void {
    const fd = openSync(this.streamsDir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  recordAppended(
    sessionId: string,
    path: string,
    accepted: readonly StreamFileRecord[],
    writtenBytes: number,
  ): StreamFileFingerprint | null {
    const fp = statFingerprint(path);
    if (fp === null) {
      this.deleteCacheEntry(sessionId);
      invalidateOarStreamTail(path);
      return null;
    }
    const existing = this.readCache.get(sessionId);
    const firstSeq = accepted[0]?.globalSeq;
    if (
      existing !== undefined &&
      firstSeq === existing.records.length + 1 &&
      fp.dev === existing.fingerprint.dev &&
      fp.ino === existing.fingerprint.ino &&
      fp.fileSize === existing.validBytes + writtenBytes
    ) {
      for (const record of accepted) existing.records.push(record);
      existing.fingerprint = fp;
      existing.validBytes = fp.fileSize;
      this.touchCacheEntry(sessionId, existing);
      this.evictCacheOverBudget(sessionId);
      recordOarStreamTailAppend(path, sessionId, accepted, writtenBytes, existing.records);
      return fp;
    }
    if (existing === undefined && firstSeq === 1 && fp.fileSize === writtenBytes) {
      this.storeCacheEntry(sessionId, {
        fingerprint: fp,
        validBytes: fp.fileSize,
        records: [...accepted],
      });
      recordOarStreamTailAppend(path, sessionId, accepted, writtenBytes, accepted);
      return fp;
    }
    if (existing !== undefined) {
      this.deleteCacheEntry(sessionId);
    }
    recordOarStreamTailAppend(path, sessionId, accepted, writtenBytes);
    return fp;
  }

  private touchCacheEntry(sessionId: string, entry: CachedStreamEntry): void {
    this.readCache.delete(sessionId);
    this.readCache.set(sessionId, entry);
  }

  private deleteCacheEntry(sessionId: string): void {
    this.readCache.delete(sessionId);
  }

  private storeCacheEntry(sessionId: string, entry: CachedStreamEntry): void {
    this.deleteCacheEntry(sessionId);
    if (this.maxCachedSessions <= 0 || this.maxCachedRecords <= 0) return;
    this.readCache.set(sessionId, entry);
    this.evictCacheOverBudget(sessionId);
  }

  private cachedRecords(counts: (entry: CachedStreamEntry) => boolean): number {
    let total = 0;
    for (const entry of this.readCache.values()) if (counts(entry)) total += entry.records.length;
    return total;
  }

  /**
   * One stream longer than the whole budget is kept beside the others: reading it again for every
   * request costs several times the memory of keeping it.
   */
  private evictCacheOverBudget(keepSessionId: string): void {
    const isLong = (entry: CachedStreamEntry): boolean =>
      entry.records.length > this.maxCachedRecords;
    const evictOldest = (counts: (entry: CachedStreamEntry) => boolean): boolean => {
      for (const [candidate, entry] of this.readCache) {
        if (candidate === keepSessionId || !counts(entry)) continue;
        this.deleteCacheEntry(candidate);
        this.stats.evictions += 1;
        return true;
      }
      return false;
    };
    while ([...this.readCache.values()].filter(isLong).length > 1 && evictOldest(isLong));
    while (this.readCache.size > this.maxCachedSessions && evictOldest(() => true));
    const isShort = (entry: CachedStreamEntry): boolean => !isLong(entry);
    while (this.cachedRecords(isShort) > this.maxCachedRecords && evictOldest(isShort));
  }
}
