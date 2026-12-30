import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const ORPHAN_SPOOL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const COMPACT_SLACK_LINES = 64;

export interface SessionLifecycleSpoolOptions<TState, TRecord> {
  readonly directory: string;
  readonly filePrefix: string;
  readonly spoolSuffix: string;
  readonly legacySpoolSuffix?: string | undefined;
  readonly orphanPrefix?: string | undefined;
  readonly orphanMaxAgeMs?: number | undefined;
  readonly compactSlackLines?: number | undefined;
  readonly logTag: string;
  readonly isState: (value: unknown) => value is TState;
  readonly isRecord: (value: unknown) => value is TRecord;
  readonly ensurePrivateDir?: ((dir: string) => void) | undefined;
  readonly writePrivateFile?: ((path: string, content: string) => void) | undefined;
}

export interface PendingSpoolEntries<TRecord> {
  readonly sessionId: string;
  readonly records: readonly TRecord[];
}

export interface SessionLifecycleSpool<TState, TRecord> {
  readonly directory: string;
  loadState(sessionId: string): TState | undefined;
  saveState(sessionId: string, state: TState): void;
  clearState(sessionId: string): void;
  readSpool(sessionId: string): TRecord[];
  appendSpool(sessionId: string, records: readonly TRecord[]): void;
  trimSpool(sessionId: string, remaining: readonly TRecord[]): void;
  discardSpool(sessionId: string): void;
  listPendingSpools(): readonly PendingSpoolEntries<TRecord>[];
}

function defaultEnsurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function defaultWritePrivateFile(path: string, content: string): void {
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, path);
}

function encodeJsonl<TRecord>(records: readonly TRecord[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join('');
}

function safeDecodeSessionId(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

export function createSessionLifecycleSpool<TState, TRecord>(
  options: SessionLifecycleSpoolOptions<TState, TRecord>,
): SessionLifecycleSpool<TState, TRecord> {
  const {
    directory,
    filePrefix,
    spoolSuffix,
    legacySpoolSuffix,
    orphanPrefix,
    logTag,
    isState,
    isRecord,
  } = options;
  const orphanMaxAgeMs = options.orphanMaxAgeMs ?? ORPHAN_SPOOL_MAX_AGE_MS;
  const compactSlackLines = options.compactSlackLines ?? COMPACT_SLACK_LINES;
  const ensureDir = options.ensurePrivateDir ?? defaultEnsurePrivateDir;
  const writeFile = options.writePrivateFile ?? defaultWritePrivateFile;

  const statePathFor = (sessionId: string): string =>
    join(directory, `${filePrefix}${encodeURIComponent(sessionId)}.json`);
  const spoolPathFor = (sessionId: string): string =>
    join(directory, `${filePrefix}${encodeURIComponent(sessionId)}${spoolSuffix}`);
  const legacyPathFor = (sessionId: string): string | null =>
    legacySpoolSuffix !== undefined
      ? join(directory, `${filePrefix}${encodeURIComponent(sessionId)}${legacySpoolSuffix}`)
      : null;

  const sweepOrphans = (now: number): void => {
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch {
      return;
    }
    for (const name of names) {
      if (orphanPrefix !== undefined && !name.startsWith(orphanPrefix)) continue;
      const matchesSuffix =
        name.endsWith(spoolSuffix) ||
        (legacySpoolSuffix !== undefined && name.endsWith(legacySpoolSuffix));
      if (!matchesSuffix) continue;
      const path = join(directory, name);
      try {
        if (now - statSync(path).mtimeMs > orphanMaxAgeMs) rmSync(path, { force: true });
      } catch (err) {
        console.warn(`[${logTag}] failed to clean orphan spool file`, {
          path,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  sweepOrphans(Date.now());

  const spoolLines = new Map<string, number>();
  const spoolPresent = new Set<string>();
  const legacyRemoved = new Set<string>();
  let directoryReady = false;

  const ensureDirOnce = (): void => {
    if (directoryReady) return;
    ensureDir(directory);
    directoryReady = true;
  };

  const readJsonlFile = (
    path: string,
    label: string,
  ): { records: TRecord[]; complete: boolean; lines: number } => {
    if (!existsSync(path)) return { records: [], complete: true, lines: 0 };
    try {
      const raw = readFileSync(path, 'utf8');
      const records: TRecord[] = [];
      let lines = 0;
      let corruptedLines = 0;
      for (const line of raw.split('\n')) {
        if (line === '') continue;
        lines += 1;
        try {
          const parsed: unknown = JSON.parse(line);
          if (isRecord(parsed)) records.push(parsed);
        } catch {
          corruptedLines += 1;
        }
      }
      if (corruptedLines > 0) {
        console.warn(
          `[cairn-daemon] ${logTag}: skipped ${corruptedLines} corrupted spool line(s) for ${label}`,
        );
      }
      return { records, complete: raw.length === 0 || raw.endsWith('\n'), lines };
    } catch (error) {
      console.warn(
        `[cairn-daemon] ${logTag}: failed to read spool for ${label}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { records: [], complete: false, lines: 0 };
    }
  };

  const readSpool = (sessionId: string): TRecord[] => {
    const path = spoolPathFor(sessionId);
    if (existsSync(path)) {
      const parsed = readJsonlFile(path, `session ${sessionId}`);
      if (parsed.complete) {
        spoolLines.set(sessionId, parsed.lines);
      } else {
        spoolLines.delete(sessionId);
      }
      return parsed.records;
    }
    const legacy = legacyPathFor(sessionId);
    if (legacy !== null && existsSync(legacy)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(legacy, 'utf8'));
        return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
      } catch (error) {
        console.warn(
          `[cairn-daemon] ${logTag}: failed to read legacy spool for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return [];
  };

  const removeSpool = (sessionId: string): void => {
    const path = spoolPathFor(sessionId);
    if (spoolPresent.has(sessionId) || existsSync(path)) {
      rmSync(path, { force: true });
      spoolPresent.delete(sessionId);
    }
    const legacy = legacyPathFor(sessionId);
    if (legacy !== null && !legacyRemoved.has(sessionId)) {
      rmSync(legacy, { force: true });
      legacyRemoved.add(sessionId);
    }
  };

  const rewriteSpool = (sessionId: string, records: readonly TRecord[]): void => {
    ensureDirOnce();
    writeFile(spoolPathFor(sessionId), encodeJsonl(records));
    spoolPresent.add(sessionId);
    const legacy = legacyPathFor(sessionId);
    if (legacy !== null && !legacyRemoved.has(sessionId)) {
      rmSync(legacy, { force: true });
      legacyRemoved.add(sessionId);
    }
    spoolLines.set(sessionId, records.length);
  };

  return {
    directory,
    loadState(sessionId) {
      const path = statePathFor(sessionId);
      if (!existsSync(path)) return undefined;
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        return isState(parsed) ? parsed : undefined;
      } catch {
        return undefined;
      }
    },
    saveState(sessionId, state) {
      ensureDirOnce();
      writeFile(statePathFor(sessionId), JSON.stringify(state));
    },
    clearState(sessionId) {
      rmSync(statePathFor(sessionId), { force: true });
    },
    readSpool,
    appendSpool(sessionId, records) {
      if (records.length === 0) return;
      ensureDirOnce();
      if (!spoolLines.has(sessionId)) {
        const existing = readSpool(sessionId);
        if (!spoolLines.has(sessionId)) {
          rewriteSpool(sessionId, [...existing, ...records]);
          return;
        }
      }
      appendFileSync(spoolPathFor(sessionId), encodeJsonl(records), { mode: 0o600 });
      spoolPresent.add(sessionId);
      spoolLines.set(sessionId, (spoolLines.get(sessionId) ?? 0) + records.length);
    },
    trimSpool(sessionId, remaining) {
      if (remaining.length === 0) {
        const legacyClean = legacySpoolSuffix === undefined || legacyRemoved.has(sessionId);
        if (spoolLines.get(sessionId) === 0 && !spoolPresent.has(sessionId) && legacyClean) {
          return;
        }
        removeSpool(sessionId);
        spoolLines.set(sessionId, 0);
        return;
      }
      const lines = spoolLines.get(sessionId);
      if (lines === undefined || lines > remaining.length * 2 + compactSlackLines) {
        rewriteSpool(sessionId, remaining);
      }
    },
    discardSpool(sessionId) {
      removeSpool(sessionId);
      spoolLines.delete(sessionId);
    },
    listPendingSpools() {
      let names: string[];
      try {
        names = readdirSync(directory);
      } catch {
        return [];
      }
      const entries: PendingSpoolEntries<TRecord>[] = [];
      for (const name of names) {
        if (!name.startsWith(filePrefix) || !name.endsWith(spoolSuffix)) continue;
        const path = join(directory, name);
        const { records } = readJsonlFile(path, path);
        if (records.length === 0) {
          rmSync(path, { force: true });
          continue;
        }
        const encoded = name.slice(filePrefix.length, name.length - spoolSuffix.length);
        entries.push({ sessionId: safeDecodeSessionId(encoded), records });
      }
      return entries;
    },
  };
}
