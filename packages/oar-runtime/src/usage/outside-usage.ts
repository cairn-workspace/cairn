import { createReadStream, existsSync, readFileSync, type Stats, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createZstdDecompress } from 'node:zlib';
import type { OutsideUsageRow } from '@cairn/shared';
import {
  fileGuardHash,
  OutsideUsageCache,
  type OutsideUsageFileState,
  type OutsideUsageRecord,
} from './parse-cache.js';
import { bytesField, numberField, packedNumbers } from './protobuf-fields.js';

export interface OutsideUsageScan {
  readonly userHome: string;
  readonly cairnDirs: readonly string[];
  readonly since: number;
  /** Daemon-private SQLite file; omitted (or ':memory:') keeps the parse state in memory. */
  readonly cachePath?: string;
}

type Counts = Pick<OutsideUsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>;
type Fail = (error: unknown) => void;
type ToolReader = (
  scan: OutsideUsageScan,
  cache: OutsideUsageCache,
  fail: Fail,
) => Promise<void> | void;

const VOLATILE_MTIME_MS = 2_000;

function hostDay(at: number): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function repositoryName(folder: string, userHome: string): string | undefined {
  for (let dir = folder; dir !== userHome && dir !== dirname(dir); dir = dirname(dir)) {
    const git = join(dir, '.git');
    if (!existsSync(git)) continue;
    if (statSync(git).isDirectory()) return basename(dir);
    const main = /^gitdir: (.+?)[\\/]\.git[\\/]worktrees[\\/]/.exec(readFileSync(git, 'utf8'))?.[1];
    return basename(main ?? dir);
  }
  return undefined;
}

export function usageProjectName(folder: string, userHome: string): string {
  if (/com\.raycast/.test(folder)) return 'Raycast Agents';
  const path = folder === '' ? '' : relative(userHome, folder);
  if (path === '' || path.startsWith('..') || isAbsolute(path)) return '';
  const parts = path.split(/[\\/]/);
  const nested = parts.find((part) => /.-(worktrees|lanes)$/.test(part));
  if (nested !== undefined) return nested.replace(/-(worktrees|lanes)$/, '');
  const checkout = parts.findIndex(
    (part, at) => part === '.claude' && parts[at + 1] === 'worktrees',
  );
  if (checkout > 0) return parts[checkout - 1] ?? '';
  const repository = repositoryName(folder, userHome);
  if (repository !== undefined) return repository;
  const name = parts.at(-1) ?? '';
  const generated = parts.at(-2) === 'workspaces' || /[0-9a-f]{16}/.test(name);
  return parts.length < 2 || name.startsWith('.') || generated ? '' : name;
}

export function ownedByCairn(folder: string, cairnDirs: readonly string[]): boolean {
  if (folder === '') return false;
  if (/[\\/]\.cairn(-[^\\/]*)?([\\/]|$)/.test(folder)) return true;
  return cairnDirs.some((dir) => {
    const path = relative(dir, folder);
    return !path.startsWith('..') && !isAbsolute(path);
  });
}

async function recentFiles(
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

function sameFingerprint(state: OutsideUsageFileState, info: Stats): boolean {
  return state.ino === Number(info.ino) && state.size === info.size && state.mtime === info.mtimeMs;
}

function settled(info: Stats): boolean {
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

async function eachCompressedLine(path: string, visit: (line: string) => void): Promise<void> {
  const source = createReadStream(path, { highWaterMark: 1 << 20 });
  const decoder = createZstdDecompress();
  source.on('error', (error) => decoder.destroy(error));
  const input: Readable = source.pipe(decoder);
  for await (const line of createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY })) {
    visit(line);
  }
}

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

function parsed(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function codexCounts(usage: Record<string, unknown>): Counts {
  const cacheRead = count(usage.cached_input_tokens ?? usage.cache_read_input_tokens);
  const cacheWrite = count(usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens);
  return {
    input: Math.max(0, count(usage.input_tokens) - cacheRead - cacheWrite),
    output: count(usage.output_tokens),
    cacheRead,
    cacheWrite,
  };
}

interface AppendCollector {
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
async function scanAppendableFile(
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

async function scanClaude(scan: OutsideUsageScan, cache: OutsideUsageCache, fail: Fail) {
  const files = await recentFiles(join(scan.userHome, '.claude', 'projects'), '.jsonl', scan.since);
  for (const file of files) {
    try {
      await scanAppendableFile('claude', file, cache, () => {
        let folder = '';
        let lastAt = 0;
        const costs = new Map<
          string,
          { sessionId: string; model: string; costUsd: number; startTime: number }
        >();
        return {
          line: (raw) => {
            if (raw.includes('"type":"cost-state"')) {
              const row = parsed(raw);
              if (row?.type !== 'cost-state') return;
              const sessionId = text(row.sessionId);
              if (sessionId === '') return;
              const startTime = Number(row.startTime);
              const models = record(row.modelUsage);
              for (const [model, value] of Object.entries(models)) {
                const costUsd = Number(record(value).costUSD);
                if (!Number.isFinite(costUsd) || costUsd <= 0) continue;
                const key = `${sessionId}:${model}`;
                const prev = costs.get(key);
                costs.set(key, {
                  sessionId,
                  model,
                  costUsd: Math.max(costUsd, prev?.costUsd ?? 0),
                  startTime: Number.isFinite(startTime) ? startTime : (prev?.startTime ?? 0),
                });
              }
              return;
            }
            if (!raw.includes('"type":"assistant"') || !raw.includes('"usage":{')) return;
            const row = parsed(raw);
            const message = record(row?.message);
            const usage = record(message.usage);
            const id = text(message.id);
            const model = text(message.model);
            const at = Date.parse(text(row?.timestamp));
            if (id === '' || model === '' || model.startsWith('<') || !Number.isFinite(at)) return;
            folder = text(row?.cwd) || folder;
            lastAt = Math.max(lastAt, at);
            const cacheCreation = record(usage.cache_creation);
            const details = record(usage.output_tokens_details);
            cache.putRecord({
              tool: 'claude',
              dedupeKey: id,
              file,
              at,
              model,
              folder: text(row?.cwd),
              provider: 'claude',
              input: count(usage.input_tokens),
              output: count(usage.output_tokens),
              cacheRead: count(usage.cache_read_input_tokens),
              cacheWrite: count(usage.cache_creation_input_tokens),
              thinking: count(details.thinking_tokens),
              cacheWrite5m: count(cacheCreation.ephemeral_5m_input_tokens),
              cacheWrite1h: count(cacheCreation.ephemeral_1h_input_tokens),
              speed: text(usage.speed),
              serviceTier: text(usage.service_tier),
            });
          },
          finish: () => {
            for (const entry of costs.values()) {
              const at = lastAt || entry.startTime;
              if (!(at > 0)) continue;
              cache.putRecord({
                tool: 'claude',
                dedupeKey: `cost:${entry.sessionId}:${entry.model}`,
                file,
                at,
                model: entry.model,
                folder,
                provider: 'claude',
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                costUsd: entry.costUsd,
              });
            }
            return { mode: '', lastTotal: 0 };
          },
        };
      });
    } catch (error) {
      fail(error);
    }
  }
}

function codexCollector(
  cache: OutsideUsageCache,
  file: string,
  prev: OutsideUsageFileState | null,
): AppendCollector {
  let model = 'codex';
  let folder = '';
  let sessionId = '';
  let last = prev?.lastTotal ?? 0;
  let mode = prev?.mode ?? '';
  const records: OutsideUsageRecord[] = [];
  const counts: OutsideUsageRecord[] = [];
  return {
    line: (raw) => {
      if (raw.includes('"type":"session_meta"') || raw.includes('"type":"turn_context"')) {
        const payload = record(parsed(raw)?.payload);
        folder = text(payload.cwd) || folder;
        model = text(payload.model) || model;
        sessionId = text(payload.id) || text(payload.session_id) || sessionId;
        return;
      }
      if (raw.includes('"type":"token_usage_record"')) {
        const row = parsed(raw);
        if (text(row?.type) !== 'token_usage_record') return;
        const payload = record(row?.payload);
        const responseId = text(payload.response_id);
        const at = Date.parse(text(row?.timestamp));
        if (responseId === '' || !Number.isFinite(at)) return;
        records.push({
          tool: 'codex',
          dedupeKey: `r:${responseId}`,
          file,
          at,
          model: text(payload.model) || model,
          folder,
          provider: 'codex',
          ...codexCounts(record(payload.usage)),
        });
        return;
      }
      if (!raw.includes('"type":"token_count"')) return;
      const row = parsed(raw);
      const info = record(record(row?.payload).info);
      const total = count(record(info.total_token_usage).total_tokens);
      const at = Date.parse(text(row?.timestamp));
      if (total === 0 || total === last || !Number.isFinite(at)) return;
      last = total;
      counts.push({
        tool: 'codex',
        dedupeKey: `count:${sessionId}:${text(row?.timestamp)}:${total}`,
        file,
        at,
        model,
        folder,
        provider: 'codex',
        ...codexCounts(record(info.last_token_usage)),
      });
    },
    finish: () => {
      if (records.length > 0 && mode !== 'records') {
        mode = 'records';
        cache.deleteFileCountRecords('codex', file);
      }
      for (const entry of mode === 'records' ? records : counts) cache.putRecord(entry);
      return { mode, lastTotal: last };
    },
  };
}

async function scanCodexJsonl(file: string, cache: OutsideUsageCache): Promise<void> {
  await scanAppendableFile('codex', file, cache, (prev) => codexCollector(cache, file, prev));
}

async function scanCodexCompressed(file: string, cache: OutsideUsageCache): Promise<void> {
  const before = await stat(file);
  const prev = cache.fileState('codex', file);
  if (prev !== null && sameFingerprint(prev, before)) return;
  cache.begin();
  try {
    cache.deleteFileRecords('codex', file);
    const collector = codexCollector(cache, file, null);
    await eachCompressedLine(file, collector.line);
    const { mode, lastTotal } = collector.finish();
    const after = await stat(file).catch(() => null);
    const stable =
      after !== null &&
      after.ino === before.ino &&
      after.size === before.size &&
      after.mtimeMs === before.mtimeMs;
    if (stable && settled(before)) {
      cache.saveFileState({
        tool: 'codex',
        path: file,
        ino: Number(before.ino),
        size: before.size,
        mtime: before.mtimeMs,
        offset: 0,
        guardHash: '',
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

async function scanCodex(scan: OutsideUsageScan, cache: OutsideUsageCache, fail: Fail) {
  const files = (
    await Promise.all(
      ['sessions', 'archived_sessions'].map((dir) =>
        recentFiles(join(scan.userHome, '.codex', dir), ['.jsonl', '.jsonl.zst'], scan.since),
      ),
    )
  ).flat();
  for (const file of files) {
    try {
      if (file.endsWith('.zst')) await scanCodexCompressed(file, cache);
      else await scanCodexJsonl(file, cache);
    } catch (error) {
      fail(error);
    }
  }
}

function withDatabase(path: string, read: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    read(db);
  } finally {
    db.close();
  }
}

async function scanOpenCode(scan: OutsideUsageScan, cache: OutsideUsageCache): Promise<void> {
  const path = join(scan.userHome, '.local', 'share', 'opencode', 'opencode.db');
  if (!existsSync(path)) return;
  const before = await stat(path);
  const prev = cache.fileState('opencode', path);
  if (prev !== null && sameFingerprint(prev, before)) return;
  cache.begin();
  try {
    cache.deleteFileRecords('opencode', path);
    withDatabase(path, (db) => {
      const rows = db
        .prepare(
          `SELECT m.id AS id, m.time_created AS at, s.directory AS folder,
            json_extract(m.data, '$.model.providerID') AS provider, json_extract(m.data, '$.model.id') AS model, json_extract(m.data, '$.tokens') AS tokens
          FROM session_message m JOIN session_v2 s ON s.id = m.session_id
          WHERE json_extract(m.data, '$.tokens.input') IS NOT NULL`,
        )
        .all();
      for (const row of rows) {
        const tokens = record(parsed(text(row.tokens)));
        const cacheTokens = record(tokens.cache);
        const at = Number(row.at);
        if (!Number.isFinite(at)) continue;
        cache.putRecord({
          tool: 'opencode',
          dedupeKey: text(row.id),
          file: path,
          at,
          model: text(row.model) || 'opencode',
          folder: text(row.folder),
          provider: text(row.provider).trim() || 'opencode',
          input: count(tokens.input),
          output: count(tokens.output) + count(tokens.reasoning),
          cacheRead: count(cacheTokens.read),
          cacheWrite: count(cacheTokens.write),
          thinking: count(tokens.reasoning),
        });
      }
    });
    const after = await stat(path).catch(() => null);
    const stable =
      after !== null &&
      after.ino === before.ino &&
      after.size === before.size &&
      after.mtimeMs === before.mtimeMs;
    if (stable && settled(before)) {
      cache.saveFileState({
        tool: 'opencode',
        path,
        ino: Number(before.ino),
        size: before.size,
        mtime: before.mtimeMs,
        offset: 0,
        guardHash: '',
        mode: '',
        lastTotal: 0,
      });
    }
    cache.commit();
  } catch (error) {
    cache.rollback();
    throw error;
  }
}

const AGY = { reply: 1, steps: 2, usage: 4, model: 19, input: 2, output: 3, cacheRead: 5 } as const;

function agyFolder(db: DatabaseSync): string {
  const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
  const workspace = row?.data instanceof Uint8Array ? bytesField(row.data, 1) : undefined;
  const uri = workspace === undefined ? undefined : bytesField(workspace, 1);
  const url = uri === undefined ? '' : Buffer.from(uri).toString('utf8');
  return URL.canParse(url) && url.startsWith('file:') ? fileURLToPath(url) : '';
}

function agyReplies(db: DatabaseSync, cache: OutsideUsageCache, file: string): void {
  const folder = agyFolder(db);
  const stepAt = db.prepare('SELECT metadata FROM steps WHERE idx = ?');
  for (const rawRow of db.prepare('SELECT rowid AS rid, data FROM gen_metadata').iterate()) {
    const row = rawRow as { rid?: unknown; data?: unknown };
    if (!(row.data instanceof Uint8Array)) continue;
    const reply = bytesField(row.data, AGY.reply);
    const usage = reply === undefined ? undefined : bytesField(reply, AGY.usage);
    const step = packedNumbers(row.data, AGY.steps).at(-1);
    if (reply === undefined || usage === undefined || step === undefined) continue;
    const metadata = stepAt.get(step)?.metadata;
    const created = metadata instanceof Uint8Array ? bytesField(metadata, 1) : undefined;
    const at = created === undefined ? 0 : (numberField(created, 1) ?? 0) * 1000;
    if (at <= 0) continue;
    const model = bytesField(reply, AGY.model);
    cache.putRecord({
      tool: 'antigravity',
      dedupeKey: `${file}#${String(row.rid ?? '')}`,
      file,
      at,
      model: model ? Buffer.from(model).toString('utf8') : 'antigravity',
      folder,
      provider: 'antigravity',
      input: count(numberField(usage, AGY.input)),
      output: count(numberField(usage, AGY.output)),
      cacheRead: count(numberField(usage, AGY.cacheRead)),
      cacheWrite: 0,
    });
  }
}

async function scanAntigravity(scan: OutsideUsageScan, cache: OutsideUsageCache, fail: Fail) {
  const dir = join(scan.userHome, '.gemini', 'antigravity-cli', 'conversations');
  for (const file of await recentFiles(dir, '.db', scan.since)) {
    try {
      const before = await stat(file);
      const prev = cache.fileState('antigravity', file);
      if (prev !== null && sameFingerprint(prev, before)) continue;
      cache.begin();
      try {
        cache.deleteFileRecords('antigravity', file);
        withDatabase(file, (db) => agyReplies(db, cache, file));
        const after = await stat(file).catch(() => null);
        const stable =
          after !== null &&
          after.ino === before.ino &&
          after.size === before.size &&
          after.mtimeMs === before.mtimeMs;
        if (stable && settled(before)) {
          cache.saveFileState({
            tool: 'antigravity',
            path: file,
            ino: Number(before.ino),
            size: before.size,
            mtime: before.mtimeMs,
            offset: 0,
            guardHash: '',
            mode: '',
            lastTotal: 0,
          });
        }
        cache.commit();
      } catch (error) {
        cache.rollback();
        throw error;
      }
    } catch (error) {
      fail(error);
    }
    await yieldToLoop();
  }
}

const READERS: Record<string, ToolReader> = {
  claude: scanClaude,
  codex: scanCodex,
  opencode: scanOpenCode,
  antigravity: scanAntigravity,
};

export async function scanOutsideUsage(
  scan: OutsideUsageScan,
  onError: (tool: string, error: unknown) => void,
): Promise<OutsideUsageRow[]> {
  const cache = new OutsideUsageCache(scan.cachePath ?? ':memory:');
  try {
    for (const [tool, read] of Object.entries(READERS)) {
      const fail: Fail = (error) => onError(tool, error);
      try {
        await read(scan, cache, fail);
      } catch (error) {
        onError(tool, error);
      }
    }
    const sums = new Map<string, OutsideUsageRow>();
    const projects = new Map<string, string>();
    const speeds = new Map<string, Set<string>>();
    const tiers = new Map<string, Set<string>>();
    for (const entry of cache.rowsSince(scan.since)) {
      const { tool, provider, at, model, folder } = entry;
      if (!(at >= scan.since) || ownedByCairn(folder, scan.cairnDirs)) continue;
      const costUsd = entry.costUsd ?? 0;
      if (entry.input + entry.output + entry.cacheRead + entry.cacheWrite === 0 && !(costUsd > 0))
        continue;
      const date = hostDay(at);
      const project = projects.get(folder) ?? usageProjectName(folder, scan.userHome);
      projects.set(folder, project);
      const key = JSON.stringify([tool, provider, date, model, project]);
      const row = sums.get(key) ?? {
        tool,
        provider,
        date,
        model,
        project,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      };
      row.input += entry.input;
      row.output += entry.output;
      row.cacheRead += entry.cacheRead;
      row.cacheWrite += entry.cacheWrite;
      const thinking = entry.thinking ?? 0;
      const write5m = entry.cacheWrite5m ?? 0;
      const write1h = entry.cacheWrite1h ?? 0;
      if (thinking > 0) row.thinking = (row.thinking ?? 0) + thinking;
      if (write5m > 0) row.cacheWrite5m = (row.cacheWrite5m ?? 0) + write5m;
      if (write1h > 0) row.cacheWrite1h = (row.cacheWrite1h ?? 0) + write1h;
      if (costUsd > 0) row.costUsd = (row.costUsd ?? 0) + costUsd;
      if (entry.speed !== undefined && entry.speed !== '') {
        const set = speeds.get(key) ?? new Set<string>();
        set.add(entry.speed);
        speeds.set(key, set);
      }
      if (entry.serviceTier !== undefined && entry.serviceTier !== '') {
        const set = tiers.get(key) ?? new Set<string>();
        set.add(entry.serviceTier);
        tiers.set(key, set);
      }
      sums.set(key, row);
    }
    for (const [key, row] of sums) {
      const speed = speeds.get(key);
      if (speed?.size === 1) row.speed = [...speed][0];
      const tier = tiers.get(key);
      if (tier?.size === 1) row.serviceTier = [...tier][0];
    }
    return [...sums.values()];
  } finally {
    cache.close();
  }
}
