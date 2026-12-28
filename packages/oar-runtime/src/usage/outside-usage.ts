import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, type Stats, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type { Readable } from 'node:stream';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createZstdDecompress } from 'node:zlib';
import type { OutsideUsageHour, OutsideUsageRow } from '@cairn/shared';
import {
  fileGuardHash,
  OutsideUsageCache,
  type OutsideUsageFileState,
  type OutsideUsageRecord,
} from './parse-cache.js';
import { bytesField, numberField, packedNumbers } from './protobuf-fields.js';
import { withWalDatabase } from './sqlite-wal.js';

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

const GENERIC_DIR_NAMES = new Set([
  'src',
  'app',
  'apps',
  'packages',
  'lib',
  'server',
  'client',
  'web',
]);

function sshHostAliases(userHome: string): Set<string> {
  const file = join(userHome, '.ssh', 'config');
  const aliases = new Set<string>();
  try {
    if (!existsSync(file)) return aliases;
    for (const rawLine of readFileSync(file, 'utf8').split('\n')) {
      const line = rawLine.trim();
      if (line === '' || line.startsWith('#')) continue;
      const match = /^Host\s+(.+)$/i.exec(line);
      if (match === null) continue;
      for (const token of (match[1] ?? '').trim().split(/\s+/)) {
        if (token !== '' && !token.includes('*') && !token.includes('?') && !token.startsWith('!'))
          aliases.add(token);
      }
    }
  } catch {
    // Unreadable ssh config is ignored.
  }
  return aliases;
}

function normalizeFolder(folder: string, userHome: string): string {
  if (folder.startsWith('~/')) return join(userHome, folder.slice(2));
  const remote = /^(?:([^@/\s]+)@)?([A-Za-z0-9._-]+):(.+)$/.exec(folder);
  if (remote !== null && sshHostAliases(userHome).has(remote[2] ?? '')) {
    const rest = remote[3] ?? '';
    return rest.startsWith('~/') ? join(userHome, rest.slice(2)) : rest;
  }
  return folder;
}

function safeRead(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function safeStat(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

/** Walk up from a directory to its repository name via .git dir, gitdir file and commondir link. */
function repositoryName(folder: string): string | undefined {
  for (let dir = folder, steps = 0; steps < 48; steps += 1) {
    const parent = dirname(dir);
    if (dir === '' || dir === parent) break;
    const git = join(dir, '.git');
    if (existsSync(git)) {
      let commonGitDir = '';
      const info = safeStat(git);
      if (info?.isDirectory()) {
        commonGitDir = git;
      } else if (info?.isFile()) {
        const target = /^gitdir:\s*(.+)$/m.exec(safeRead(git))?.[1]?.trim();
        if (target) {
          const gitDirAbs = isAbsolute(target) ? target : resolve(dir, target);
          const commondirText = safeRead(join(gitDirAbs, 'commondir')).trim();
          if (commondirText !== '')
            commonGitDir = isAbsolute(commondirText)
              ? commondirText
              : resolve(gitDirAbs, commondirText);
          else {
            const match = /^(.*[/]\.git)(?:[/]worktrees[/].*)?$/.exec(gitDirAbs);
            if (match !== null) commonGitDir = match[1] ?? '';
          }
        }
      }
      if (basename(commonGitDir) === '.git') return basename(dirname(commonGitDir));
      if (commonGitDir !== '') return basename(commonGitDir);
      return basename(dir);
    }
    dir = parent;
  }
  return undefined;
}

export function usageProjectName(rawFolder: string, userHome: string): string {
  if (rawFolder === '') return '';
  const folder = normalizeFolder(rawFolder, userHome);
  if (/com\.raycast/.test(folder)) return 'Raycast Agents';
  const repo = repositoryName(folder);
  if (repo !== undefined) return repo;
  const path = relative(userHome, folder);
  if (path === '') return '';
  const inHome = path !== '' && !path.startsWith('..') && !isAbsolute(path);
  const parts = folder.split(/[/]/).filter(Boolean);
  const under = inHome ? (path.split(/[/]/) as string[]) : parts;
  if (under.includes('scratch-workspaces')) return 'scratch-workspaces';
  if (under.some((part) => part.startsWith('eval-cli-work-'))) return 'eval-workspaces';
  if (under.some((part) => /^swarm-.+-[0-9a-f]{6,}$/i.test(part))) return 'swarm-tasks';
  if (under.includes('jobs') && under.includes('.claude')) return 'claude-jobs';
  const herdrIdx = under.findIndex(
    (part, i) =>
      part === 'worktrees' &&
      i > 0 &&
      (under[i - 1] ?? '') !== '.claude' &&
      (under[i - 1] ?? '').startsWith('.'),
  );
  const herdrName = under[herdrIdx + 1];
  if (herdrIdx > 0 && herdrName !== undefined) return herdrName;
  const namedIdx = under.findIndex((part) => /.-(worktrees|lanes)$/.test(part));
  const named = under[namedIdx];
  if (namedIdx >= 0 && named !== undefined) return named.replace(/-(worktrees|lanes)$/, '');
  const checkout = under.findIndex(
    (part, at) => part === '.claude' && under[at + 1] === 'worktrees',
  );
  if (checkout > 0) {
    const candidate = under[checkout - 1];
    if (candidate !== undefined && !GENERIC_DIR_NAMES.has(candidate) && !candidate.startsWith('.'))
      return candidate;
  }
  if (!inHome) {
    if (/^\/(private\/)?tmp(\/|$)|^\/var\/folders\//.test(folder)) return '';
    const name = parts.at(-1) ?? '';
    return name !== '' && !name.startsWith('.') ? name : '';
  }
  const name = under.at(-1) ?? '';
  const generated =
    under.at(-2) === 'workspaces' ||
    /[0-9a-f]{16}/i.test(name) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(name) ||
    /^agent-[0-9a-f-]{8,}$/i.test(name);
  const generic = name === 'worktrees' || name === 'worktree';
  return under.length < 1 || name.startsWith('.') || generated || generic ? '' : name;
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
      const fallbackSession = basename(file).replace(/\.jsonl$/, '');
      await scanAppendableFile('claude', file, cache, () => {
        let folder = '';
        let lastAt = 0;
        let assistantSession = '';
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
            assistantSession = text(row?.sessionId) || assistantSession || fallbackSession;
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
              sessionId: text(row?.sessionId) || fallbackSession,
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
                sessionId: assistantSession || entry.sessionId,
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
  const fallbackSession = basename(file).replace(/\.jsonl(\.zst)?$/, '');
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
          sessionId: sessionId || fallbackSession,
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
        sessionId: sessionId || fallbackSession,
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
          `SELECT m.id AS id, m.session_id AS sessionId, m.time_created AS at, s.directory AS folder,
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
          sessionId: text(row.sessionId),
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

function agyReplies(
  db: DatabaseSync,
  cache: OutsideUsageCache,
  file: string,
  tool: string,
  provider: string,
): void {
  const folder = agyFolder(db);
  const sessionId = basename(file).replace(/\.db$/, '');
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
      tool,
      dedupeKey: `${file}#${String(row.rid ?? '')}`,
      file,
      at,
      model: model ? Buffer.from(model).toString('utf8') : 'antigravity',
      folder,
      sessionId,
      provider,
      input: count(numberField(usage, AGY.input)),
      output: count(numberField(usage, AGY.output)),
      cacheRead: count(numberField(usage, AGY.cacheRead)),
      cacheWrite: 0,
    });
  }
}

async function scanAntigravityDir(
  tool: string,
  dir: string,
  provider: string,
  scan: OutsideUsageScan,
  cache: OutsideUsageCache,
  fail: Fail,
) {
  for (const file of await recentFiles(dir, '.db', scan.since)) {
    try {
      const before = await stat(file);
      const prev = cache.fileState(tool, file);
      if (prev !== null && sameFingerprint(prev, before)) continue;
      cache.begin();
      try {
        cache.deleteFileRecords(tool, file);
        withWalDatabase(file, (db) => agyReplies(db, cache, file, tool, provider));
        const after = await stat(file).catch(() => null);
        const stable =
          after !== null &&
          after.ino === before.ino &&
          after.size === before.size &&
          after.mtimeMs === before.mtimeMs;
        if (stable && settled(before)) {
          cache.saveFileState({
            tool,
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

async function scanAntigravity(scan: OutsideUsageScan, cache: OutsideUsageCache, fail: Fail) {
  await scanAntigravityDir(
    'antigravity',
    join(scan.userHome, '.gemini', 'antigravity-cli', 'conversations'),
    'antigravity',
    scan,
    cache,
    fail,
  );
  await scanAntigravityDir(
    'antigravity-acp',
    join(scan.userHome, '.gemini', 'antigravity-acp', 'conversations'),
    'antigravity',
    scan,
    cache,
    fail,
  );
}

const sumDetailTokens = (list: unknown, field: string): number =>
  Array.isArray(list) ? list.reduce<number>((sum, item) => sum + count(record(item)[field]), 0) : 0;

async function scanDevin(scan: OutsideUsageScan, cache: OutsideUsageCache): Promise<void> {
  const path = join(scan.userHome, '.local', 'share', 'devin', 'cli', 'sessions.db');
  if (!existsSync(path)) return;
  const walInfo = () => statSync(`${path}-wal`, { throwIfNoEntry: false }) ?? null;
  const before = await stat(path);
  const beforeWal = walInfo();
  const size = before.size + (beforeWal?.size ?? 0);
  const mtime = Math.max(before.mtimeMs, beforeWal?.mtimeMs ?? 0);
  const prev = cache.fileState('devin', path);
  if (
    prev !== null &&
    prev.ino === Number(before.ino) &&
    prev.size === size &&
    prev.mtime === mtime
  )
    return;
  // message_nodes rows are immutable per message; resume by row_id cursor and rely
  // on cache (tool, dedupeKey) upserts so repeated message nodes never double count.
  let cursor =
    prev !== null && prev.mode === 'rowid' && prev.ino === Number(before.ino) ? prev.lastTotal : 0;
  const startCursor = cursor;
  cache.begin();
  try {
    if (startCursor === 0) cache.deleteFileRecords('devin', path);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const stmt = db.prepare(
        `SELECT m.row_id AS rowId, m.session_id AS sessionId, m.created_at AS createdAt,
          s.model AS sessionModel, s.working_directory AS folder, m.chat_message AS chat
        FROM message_nodes m JOIN sessions s ON s.id = m.session_id
        WHERE m.row_id > ? AND m.chat_message LIKE '%"input_tokens"%'
        ORDER BY m.row_id ASC LIMIT 2000`,
      );
      for (;;) {
        let maxRow = cursor;
        const rows = stmt.all(cursor);
        if (rows.length === 0) break;
        for (const r of rows) {
          const rowId = Number(r.rowId);
          if (Number.isFinite(rowId)) cursor = Math.max(cursor, rowId);
          maxRow = Math.max(maxRow, rowId);
          if (typeof r.chat !== 'string') continue;
          const chat = parsed(r.chat);
          if (chat === null) continue;
          const md = record(chat.metadata);
          const metrics = record(md.metrics);
          if (metrics.input_tokens === undefined || metrics.input_tokens === null) continue;
          const key = text(chat.message_id) || text(md.request_id);
          if (key === '') continue;
          const rawCreated = Number(r.createdAt);
          const isoAt = Date.parse(text(md.created_at));
          const at = Number.isFinite(isoAt)
            ? isoAt
            : Number.isFinite(rawCreated)
              ? rawCreated < 1e12
                ? rawCreated * 1000
                : rawCreated
              : 0;
          if (at <= 0) continue;
          const input = count(metrics.input_tokens);
          const output = count(metrics.output_tokens);
          const cacheRead = count(metrics.cache_read_tokens);
          const cacheWrite = count(metrics.cache_creation_tokens);
          if (input + output + cacheRead + cacheWrite === 0) continue;
          cache.putRecord({
            tool: 'devin',
            dedupeKey: key,
            file: path,
            at,
            model: text(r.sessionModel) || text(md.generation_model) || 'devin',
            folder: text(r.folder),
            provider: 'devin',
            sessionId: text(r.sessionId),
            input,
            output,
            cacheRead,
            cacheWrite,
          });
        }
        cursor = maxRow;
        await yieldToLoop();
      }
    } finally {
      db.close();
    }
    const after = await stat(path).catch(() => null);
    const afterWal = walInfo();
    const afterSize = after === null ? -1 : after.size + (afterWal?.size ?? 0);
    const afterMtime = after === null ? 0 : Math.max(after.mtimeMs, afterWal?.mtimeMs ?? 0);
    if (
      after !== null &&
      after.ino === before.ino &&
      afterSize === size &&
      afterMtime === mtime &&
      settled(before)
    ) {
      cache.saveFileState({
        tool: 'devin',
        path,
        ino: Number(before.ino),
        size,
        mtime,
        offset: 0,
        guardHash: '',
        mode: 'rowid',
        lastTotal: cursor,
      });
    }
    cache.commit();
  } catch (error) {
    cache.rollback();
    throw error;
  }
}

async function scanCodeBuddy(scan: OutsideUsageScan, cache: OutsideUsageCache, fail: Fail) {
  const files = await recentFiles(
    join(scan.userHome, '.codebuddy', 'projects'),
    '.jsonl',
    scan.since,
  );
  for (const file of files) {
    try {
      const fallbackSession = basename(file).replace(/\.jsonl$/, '');
      await scanAppendableFile('codebuddy', file, cache, () => ({
        line: (raw) => {
          if (!raw.includes('inputTokens')) return;
          const row = parsed(raw);
          if (row === null) return;
          const pd = record(row.providerData);
          const u =
            record(pd.usage).inputTokens !== undefined ? record(pd.usage) : record(row.usage);
          const id = text(row.id) || text(pd.messageId);
          const at = Number(row.timestamp);
          if (id === '' || !Number.isFinite(at) || at <= 0) return;
          const cacheRead = sumDetailTokens(u.inputTokensDetails, 'cached_tokens');
          const cacheWrite = sumDetailTokens(u.inputTokensDetails, 'cache_creation_tokens');
          const input = Math.max(0, count(u.inputTokens) - cacheRead - cacheWrite);
          const output = count(u.outputTokens);
          const thinking = sumDetailTokens(u.outputTokensDetails, 'reasoning_tokens');
          if (input + output + cacheRead + cacheWrite === 0) return;
          cache.putRecord({
            tool: 'codebuddy',
            dedupeKey: id,
            file,
            at,
            model: text(pd.model) || 'codebuddy',
            folder: text(row.cwd),
            provider: text(pd.provider) || 'codebuddy',
            sessionId: text(row.sessionId) || fallbackSession,
            input,
            output,
            cacheRead,
            cacheWrite,
            ...(thinking > 0 ? { thinking } : {}),
          });
        },
        finish: () => ({ mode: '', lastTotal: 0 }),
      }));
    } catch (error) {
      fail(error);
    }
  }
}

function grokFolder(file: string): string {
  const dir = dirname(file);
  const summary = parsed(safeRead(join(dir, 'summary.json')));
  const cwd = text(record(summary?.info).cwd) || text(summary?.cwd);
  if (cwd !== '') return cwd;
  try {
    const decoded = decodeURIComponent(basename(dirname(dir)));
    return decoded.startsWith('/') ? decoded : '';
  } catch {
    return '';
  }
}

async function scanGrok(scan: OutsideUsageScan, cache: OutsideUsageCache, fail: Fail) {
  const files = await recentFiles(
    join(scan.userHome, '.grok', 'sessions'),
    'updates.jsonl',
    scan.since,
  );
  for (const file of files) {
    try {
      const folder = grokFolder(file);
      const fallbackSession = basename(dirname(file));
      await scanAppendableFile('grok', file, cache, () => {
        let sessionId = fallbackSession;
        return {
          line: (raw) => {
            if (!raw.includes('turn_completed')) return;
            const row = parsed(raw);
            if (row === null) return;
            const params = record(row.params);
            sessionId = text(params.sessionId) || sessionId;
            const update = record(params.update);
            if (text(update.sessionUpdate) !== 'turn_completed') return;
            const u = record(update.usage);
            const promptId = text(update.prompt_id) || text(record(row._meta).eventId);
            if (promptId === '') return;
            const agentMs = count(record(row._meta).agentTimestampMs);
            const rawTs = Number(row.timestamp);
            const at =
              agentMs > 0
                ? agentMs
                : Number.isFinite(rawTs) && rawTs > 0
                  ? rawTs < 1e12
                    ? rawTs * 1000
                    : rawTs
                  : 0;
            if (at <= 0) return;
            const muObj = record(u.modelUsage);
            const entries = Object.entries(muObj).filter(
              ([k, v]) => k !== '' && Object.keys(record(v)).length > 0,
            );
            const models: [string, Record<string, unknown>][] =
              entries.length > 0
                ? entries.map(([k, v]) => [k, record(v)])
                : [[text(update.model) || 'grok', u]];
            for (const [modelName, mu] of models) {
              const cacheRead = count(mu.cachedReadTokens);
              const cacheWrite = count(mu.cacheCreationTokens);
              // Grok inputTokens is full prompt (includes cache read/write); reasoning is inside output.
              const input = Math.max(0, count(mu.inputTokens) - cacheRead - cacheWrite);
              const output = count(mu.outputTokens);
              const thinking = count(mu.reasoningTokens);
              if (input + output + cacheRead + cacheWrite === 0) continue;
              const rawTicks =
                mu.costUsdTicks !== undefined
                  ? Number(mu.costUsdTicks)
                  : models.length === 1
                    ? Number(u.costUsdTicks)
                    : 0;
              const partial = u.costIsPartial === true || mu.costIsPartial === true;
              const costUsd =
                !partial && Number.isFinite(rawTicks) && rawTicks > 0 ? rawTicks / 1e10 : undefined;
              cache.putRecord({
                tool: 'grok',
                dedupeKey: `${promptId}:${modelName}`,
                file,
                at,
                model: modelName,
                folder: text(update.cwd) || folder,
                provider: 'grok',
                sessionId,
                input,
                output,
                cacheRead,
                cacheWrite,
                ...(thinking > 0 ? { thinking } : {}),
                ...(costUsd !== undefined ? { costUsd } : {}),
              });
            }
          },
          finish: () => ({ mode: '', lastTotal: 0 }),
        };
      });
    } catch (error) {
      fail(error);
    }
  }
}

const READERS: Record<string, ToolReader> = {
  claude: scanClaude,
  codex: scanCodex,
  opencode: scanOpenCode,
  antigravity: scanAntigravity,
  devin: scanDevin,
  codebuddy: scanCodeBuddy,
  grok: scanGrok,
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
    const hoursByKey = new Map<string, Map<number, OutsideUsageHour>>();
    const minHourByKey = new Map<string, number>();
    const projects = new Map<string, string>();
    const speeds = new Map<string, Set<string>>();
    const tiers = new Map<string, Set<string>>();
    const originFor = (entry: OutsideUsageRecord): string => {
      const session =
        entry.sessionId !== undefined && entry.sessionId !== ''
          ? entry.sessionId
          : `${entry.folder}:${hostDay(entry.at)}`;
      return createHash('sha256').update(`${entry.tool}:${session}`).digest('hex').slice(0, 32);
    };
    for (const entry of cache.rowsSince(scan.since)) {
      const { tool, provider, at, model, folder } = entry;
      if (!(at >= scan.since) || ownedByCairn(folder, scan.cairnDirs)) continue;
      const costUsd = entry.costUsd ?? 0;
      if (entry.input + entry.output + entry.cacheRead + entry.cacheWrite === 0 && !(costUsd > 0))
        continue;
      const originKey = originFor(entry);
      const project = projects.get(folder) ?? usageProjectName(folder, scan.userHome);
      projects.set(folder, project);
      const key = JSON.stringify([tool, provider, model, project, originKey]);
      const row = sums.get(key) ?? {
        tool,
        provider,
        model,
        project,
        originKey,
        hours: {},
        date: '',
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      };
      const hourMs = Math.floor(at / 3_600_000) * 3_600_000;
      const hours = hoursByKey.get(key) ?? new Map<number, OutsideUsageHour>();
      const hour = hours.get(hourMs) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      hours.set(hourMs, hour);
      hoursByKey.set(key, hours);
      minHourByKey.set(key, Math.min(minHourByKey.get(key) ?? hourMs, hourMs));
      hour.input += entry.input;
      hour.output += entry.output;
      hour.cacheRead += entry.cacheRead;
      hour.cacheWrite += entry.cacheWrite;
      row.input += entry.input;
      row.output += entry.output;
      row.cacheRead += entry.cacheRead;
      row.cacheWrite += entry.cacheWrite;
      const thinking = entry.thinking ?? 0;
      const write5m = entry.cacheWrite5m ?? 0;
      const write1h = entry.cacheWrite1h ?? 0;
      if (thinking > 0) {
        hour.thinking = (hour.thinking ?? 0) + thinking;
        row.thinking = (row.thinking ?? 0) + thinking;
      }
      if (write5m > 0) {
        hour.cacheWrite5m = (hour.cacheWrite5m ?? 0) + write5m;
        row.cacheWrite5m = (row.cacheWrite5m ?? 0) + write5m;
      }
      if (write1h > 0) {
        hour.cacheWrite1h = (hour.cacheWrite1h ?? 0) + write1h;
        row.cacheWrite1h = (row.cacheWrite1h ?? 0) + write1h;
      }
      if (costUsd > 0) {
        hour.costUsd = (hour.costUsd ?? 0) + costUsd;
        row.costUsd = (row.costUsd ?? 0) + costUsd;
      }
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
      const minHour = minHourByKey.get(key);
      if (minHour !== undefined) {
        row.date = new Date(minHour).toISOString().slice(0, 10);
        const hours = hoursByKey.get(key) ?? new Map<number, OutsideUsageHour>();
        row.hours = Object.fromEntries(
          [...hours.entries()].sort((a, b) => a[0] - b[0]).map(([ms, h]) => [String(ms), h]),
        );
      }
    }
    return [...sums.values()];
  } finally {
    cache.close();
  }
}
