import { createReadStream, existsSync, readFileSync, type Stats, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { OutsideUsageRow } from '@cairn/shared';
import { bytesField, numberField, packedNumbers } from './protobuf-fields.js';

export interface OutsideUsageScan {
  readonly userHome: string;
  readonly cairnDirs: readonly string[];
  readonly since: number;
}

type Counts = Pick<OutsideUsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>;
type Add = (tool: string, at: number, model: string, folder: string, counts: Counts) => void;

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

async function recentFiles(dir: string, suffix: string, since: number): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(suffix)) continue;
    const path = join(entry.parentPath, entry.name);
    const info: Stats | null = await stat(path).catch(() => null);
    if (info !== null && info.mtimeMs >= since) found.push(path);
  }
  return found;
}

async function eachLine(path: string, visit: (line: string) => void): Promise<void> {
  const input = createReadStream(path, { encoding: 'utf8', highWaterMark: 1 << 20 });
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

async function scanClaude(scan: OutsideUsageScan, add: Add): Promise<void> {
  const replies = new Map<string, [number, string, string, Counts]>();
  const files = await recentFiles(join(scan.userHome, '.claude', 'projects'), '.jsonl', scan.since);
  for (const file of files) {
    await eachLine(file, (line) => {
      if (!line.includes('"type":"assistant"') || !line.includes('"usage":{')) return;
      const row = parsed(line);
      const message = record(row?.message);
      const usage = record(message.usage);
      const id = text(message.id);
      const model = text(message.model);
      if (id === '' || model === '' || model.startsWith('<')) return;
      replies.set(id, [
        Date.parse(text(row?.timestamp)),
        model,
        text(row?.cwd),
        {
          input: count(usage.input_tokens),
          output: count(usage.output_tokens),
          cacheRead: count(usage.cache_read_input_tokens),
          cacheWrite: count(usage.cache_creation_input_tokens),
        },
      ]);
    });
  }
  for (const reply of replies.values()) add('claude', ...reply);
}

async function scanCodex(scan: OutsideUsageScan, add: Add): Promise<void> {
  const seen = new Set<string>();
  const files = (
    await Promise.all(
      ['sessions', 'archived_sessions'].map((dir) =>
        recentFiles(join(scan.userHome, '.codex', dir), '.jsonl', scan.since),
      ),
    )
  ).flat();
  for (const file of files) {
    let model = 'codex';
    let folder = '';
    let last = -1;
    await eachLine(file, (line) => {
      if (line.includes('"type":"session_meta"') || line.includes('"type":"turn_context"')) {
        const payload = record(parsed(line)?.payload);
        folder = text(payload.cwd) || folder;
        model = text(payload.model) || model;
        return;
      }
      if (!line.includes('"type":"token_count"')) return;
      const row = parsed(line);
      const info = record(record(row?.payload).info);
      const total = count(record(info.total_token_usage).total_tokens);
      const key = `${text(row?.timestamp)} ${total}`;
      if (total === 0 || total === last || seen.has(key)) return;
      last = total;
      seen.add(key);
      const usage = record(info.last_token_usage);
      const cacheRead = count(usage.cached_input_tokens);
      const cacheWrite = count(usage.cache_write_input_tokens);
      add('codex', Date.parse(text(row?.timestamp)), model, folder, {
        input: Math.max(0, count(usage.input_tokens) - cacheRead - cacheWrite),
        output: count(usage.output_tokens),
        cacheRead,
        cacheWrite,
      });
    });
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

function scanOpenCode(scan: OutsideUsageScan, add: Add): void {
  const path = join(scan.userHome, '.local', 'share', 'opencode', 'opencode.db');
  if (!existsSync(path)) return;
  withDatabase(path, (db) => {
    const rows = db
      .prepare(
        `SELECT m.time_created AS at, s.directory AS folder,
          json_extract(m.data, '$.model.id') AS model, json_extract(m.data, '$.tokens') AS tokens
        FROM session_message m JOIN session_v2 s ON s.id = m.session_id
        WHERE m.time_created >= ? AND json_extract(m.data, '$.tokens.input') IS NOT NULL`,
      )
      .all(scan.since);
    for (const row of rows) {
      const tokens = record(parsed(text(row.tokens)));
      const cache = record(tokens.cache);
      add('opencode', Number(row.at), text(row.model) || 'opencode', text(row.folder), {
        input: count(tokens.input),
        output: count(tokens.output) + count(tokens.reasoning),
        cacheRead: count(cache.read),
        cacheWrite: count(cache.write),
      });
    }
  });
}

const AGY = { reply: 1, steps: 2, usage: 4, model: 19, input: 2, output: 3, cacheRead: 5 } as const;

function agyFolder(db: DatabaseSync): string {
  const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
  const workspace = row?.data instanceof Uint8Array ? bytesField(row.data, 1) : undefined;
  const uri = workspace === undefined ? undefined : bytesField(workspace, 1);
  const url = uri === undefined ? '' : Buffer.from(uri).toString('utf8');
  return URL.canParse(url) && url.startsWith('file:') ? fileURLToPath(url) : '';
}

function agyReplies(db: DatabaseSync, since: number, add: Add): void {
  const folder = agyFolder(db);
  const stepAt = db.prepare('SELECT metadata FROM steps WHERE idx = ?');
  for (const { data } of db.prepare('SELECT data FROM gen_metadata').iterate()) {
    if (!(data instanceof Uint8Array)) continue;
    const reply = bytesField(data, AGY.reply);
    const usage = reply === undefined ? undefined : bytesField(reply, AGY.usage);
    const step = packedNumbers(data, AGY.steps).at(-1);
    if (reply === undefined || usage === undefined || step === undefined) continue;
    const metadata = stepAt.get(step)?.metadata;
    const created = metadata instanceof Uint8Array ? bytesField(metadata, 1) : undefined;
    const at = created === undefined ? 0 : (numberField(created, 1) ?? 0) * 1000;
    if (at < since) continue;
    const model = bytesField(reply, AGY.model);
    add('antigravity', at, model ? Buffer.from(model).toString('utf8') : 'antigravity', folder, {
      input: count(numberField(usage, AGY.input)),
      output: count(numberField(usage, AGY.output)),
      cacheRead: count(numberField(usage, AGY.cacheRead)),
      cacheWrite: 0,
    });
  }
}

async function scanAntigravity(scan: OutsideUsageScan, add: Add): Promise<void> {
  const dir = join(scan.userHome, '.gemini', 'antigravity-cli', 'conversations');
  for (const file of await recentFiles(dir, '.db', scan.since)) {
    withDatabase(file, (db) => agyReplies(db, scan.since, add));
    await yieldToLoop();
  }
}

const READERS = {
  claude: scanClaude,
  codex: scanCodex,
  opencode: scanOpenCode,
  antigravity: scanAntigravity,
} as const;

export async function scanOutsideUsage(
  scan: OutsideUsageScan,
  onError: (tool: string, error: unknown) => void,
): Promise<OutsideUsageRow[]> {
  const sums = new Map<string, OutsideUsageRow>();
  const projects = new Map<string, string>();
  const add: Add = (tool, at, model, folder, counts) => {
    if (!(at >= scan.since) || ownedByCairn(folder, scan.cairnDirs)) return;
    if (counts.input + counts.output + counts.cacheRead + counts.cacheWrite === 0) return;
    const date = hostDay(at);
    const project = projects.get(folder) ?? usageProjectName(folder, scan.userHome);
    projects.set(folder, project);
    const key = JSON.stringify([tool, date, model, project]);
    const row = sums.get(key) ?? {
      tool,
      date,
      model,
      project,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    };
    row.input += counts.input;
    row.output += counts.output;
    row.cacheRead += counts.cacheRead;
    row.cacheWrite += counts.cacheWrite;
    sums.set(key, row);
  };
  for (const [tool, read] of Object.entries(READERS)) {
    try {
      await read(scan, add);
    } catch (error) {
      onError(tool, error);
    }
  }
  return [...sums.values()];
}
