import { createReadStream, existsSync, type Stats } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  fileGuardHash,
  type OutsideUsageCache,
  type OutsideUsageFileState,
} from './parse-cache.js';

export const VOLATILE_MTIME_MS = 2_000;

export async function recentFiles(
  dir: string,
  suffixes: string | readonly string[],
  since: number,
): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const list = typeof suffixes === 'string' ? [suffixes] : suffixes;
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !list.some((suffix) => entry.name.endsWith(suffix))) continue;
    const path = join(entry.parentPath, entry.name);
    const info: Stats | null = await stat(path).catch(() => null);
    if (info !== null && info.mtimeMs >= since) found.push(path);
  }
  return found;
}

export function sameFingerprint(state: OutsideUsageFileState, info: Stats): boolean {
  return state.ino === Number(info.ino) && state.size === info.size && state.mtime === info.mtimeMs;
}

export function settled(info: Stats): boolean {
  return info.mtimeMs < Date.now() - VOLATILE_MTIME_MS;
}

/**
 * Read complete lines from `start` (a byte offset on a newline boundary) to the
 * end of the file. Returns the offset just past the last newline; an
 * unterminated trailing line is visited but not committed, so it is read again
 * once its newline arrives.
 */
async function readAppendedLines(
  path: string,
  start: number,
  visit: (line: string) => void,
): Promise<number> {
  const stream = createReadStream(path, { start, highWaterMark: 1 << 20 });
  let committed = start;
  let lineStart = start;
  let carry: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of stream) {
      const buf: Buffer =
        carry.length === 0 ? (chunk as Buffer) : Buffer.concat([carry, chunk as Buffer]);
      let from = 0;
      for (;;) {
        const newline = buf.indexOf(0x0a, from);
        if (newline === -1) break;
        if (newline > from) visit(buf.subarray(from, newline).toString('utf8'));
        from = newline + 1;
        committed = lineStart + from;
      }
      carry = buf.subarray(from);
      lineStart = committed;
    }
  } finally {
    stream.destroy();
  }
  if (carry.length > 0) visit(carry.toString('utf8'));
  return committed;
}

export interface AppendCollector {
  readonly line: (line: string) => void;
  readonly finish: () => { mode: string; lastTotal: number };
}

/**
 * Walk an appendable JSONL file through the cache: skip it while its
 * fingerprint is unchanged, reset it when it shrank or the guard hash before
 * the saved offset no longer matches, and resume from the last committed
 * newline otherwise. Records and the file state commit in one transaction; a
 * file modified in the last 2 s is read but its state is not saved, so the next
 * pass reads it again.
 */
export async function scanAppendableFile(
  tool: string,
  path: string,
  cache: OutsideUsageCache,
  openCollector: (prev: OutsideUsageFileState | null) => AppendCollector,
): Promise<void> {
  const before = await stat(path);
  const prev = cache.fileState(tool, path);
  if (prev !== null && sameFingerprint(prev, before)) return;
  let start = 0;
  let reset = prev === null;
  if (prev !== null) {
    reset =
      before.size < prev.offset ||
      (prev.offset > 0 && fileGuardHash(path, prev.offset) !== prev.guardHash);
    start = reset ? 0 : prev.offset;
  }
  const collector = openCollector(reset ? null : prev);
  cache.begin();
  try {
    if (reset) cache.deleteFileRecords(tool, path);
    const offset = await readAppendedLines(path, start, collector.line);
    const { mode, lastTotal } = collector.finish();
    const after = await stat(path).catch(() => null);
    const stable =
      after !== null &&
      after.ino === before.ino &&
      after.size === before.size &&
      after.mtimeMs === before.mtimeMs;
    if (stable && settled(before)) {
      cache.saveFileState({
        tool,
        path,
        ino: Number(before.ino),
        size: before.size,
        mtime: before.mtimeMs,
        offset,
        guardHash: offset > 0 ? fileGuardHash(path, offset) : '',
        mode,
        lastTotal,
      });
    }
    cache.commit();
  } catch (error) {
    cache.rollback();
    throw error;
  }
}

export const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

export function parsed(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
export const text = (value: unknown): string => (typeof value === 'string' ? value : '');

export interface OutsideUsageScan {
  readonly userHome: string;
  readonly cairnDirs: readonly string[];
  readonly since: number;
  /** Daemon-private SQLite file; omitted (or ':memory:') keeps the parse state in memory. */
  readonly cachePath?: string;
}
