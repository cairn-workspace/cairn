import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OutsideUsageRow } from '@cairn/shared';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { scanOutsideUsage, usageProjectName } from '../src/usage/outside-usage.js';
import {
  OUTSIDE_USAGE_FIRST_DELAY_MS,
  OUTSIDE_USAGE_INTERVAL_MS,
  startOutsideUsageReports,
} from '../src/usage/outside-usage-reports.js';

const AT = new Date(2026, 11, 19, 12).getTime();
const ISO = new Date(AT).toISOString();
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'outside-usage-'));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

function put(path: string, lines: unknown[]): void {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n'));
}

const claude = (id: string, output: number, cwd: string, timestamp = ISO) => ({
  cwd: join(home, cwd),
  message: {
    model: 'claude-opus-5-5',
    id,
    usage: {
      input_tokens: 10,
      cache_creation_input_tokens: 3,
      cache_read_input_tokens: 7,
      output_tokens: output,
    },
  },
  type: 'assistant',
  timestamp,
});

const codex = (total: number, input: number, cached: number, output: number) => ({
  timestamp: ISO,
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: {
      total_token_usage: { total_tokens: total },
      last_token_usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: output,
      },
    },
  },
});

async function scan(since = AT - 86_400_000) {
  const failed: string[] = [];
  const rows = await scanOutsideUsage(
    { userHome: home, cairnDirs: [join(home, 'custom-home')], since },
    (tool) => failed.push(tool),
  );
  return { rows, failed };
}

test('each Claude reply counts once across copied logs, and runs Cairn started are left out', async () => {
  put('.claude/projects/p/a.jsonl', [
    claude('m1', 1, 'code/app'),
    claude('m1', 20, 'code/app'),
    claude('m2', 5, '.cairn/workspaces/x'),
    claude('m3', 5, 'custom-home/workspaces/x'),
    claude('m4', 5, 'code/app', new Date(AT - 3 * 86_400_000).toISOString()),
  ]);
  put('.claude/projects/p/copy.jsonl', [claude('m1', 20, 'code/app')]);
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  expect(rows).toEqual([
    {
      tool: 'claude',
      date: '2026-12-19',
      model: 'claude-opus-5-5',
      project: 'app',
      input: 10,
      output: 20,
      cacheRead: 7,
      cacheWrite: 3,
    },
  ]);
});

test('Codex repeats of the same running total count once and cached input is split off', async () => {
  put('.codex/sessions/2026/r.jsonl', [
    { type: 'turn_context', payload: { cwd: join(home, 'code/app'), model: 'gpt-6.3-astra' } },
    codex(110, 100, 60, 10),
    codex(110, 100, 60, 10),
    codex(150, 30, 0, 10),
  ]);
  const { rows } = await scan();
  expect(rows).toMatchObject([
    { tool: 'codex', model: 'gpt-6.3-astra', input: 70, output: 20, cacheRead: 60, cacheWrite: 0 },
  ]);
});

const varint = (n: number): number[] =>
  n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))];
const num = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
const bytes = (field: number, value: number[] | string) => {
  const body = typeof value === 'string' ? [...Buffer.from(value)] : value;
  return [...varint(field * 8 + 2), ...varint(body.length), ...body];
};

test('Antigravity replies are read from their records and dated by the step they produced', async () => {
  const dir = join(home, '.gemini/antigravity-cli/conversations');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'c.db'));
  db.exec(`CREATE TABLE gen_metadata (idx integer, data blob);
    CREATE TABLE steps (idx integer, metadata blob);
    CREATE TABLE trajectory_metadata_blob (id text, data blob)`);
  const usage = [...num(2, 300), ...num(3, 40), ...num(5, 9_000)];
  const reply = [
    ...bytes(1, [...bytes(4, usage), ...bytes(19, 'gemini-4-neon')]),
    ...bytes(2, [6, 7]),
  ];
  db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(Uint8Array.from(reply));
  db.prepare('INSERT INTO steps VALUES (7, ?)').run(
    Uint8Array.from(bytes(1, num(1, Math.floor(AT / 1000)))),
  );
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(
    Uint8Array.from(bytes(1, bytes(1, `file://${join(home, 'code/app')}`))),
  );
  db.close();
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  expect(rows).toEqual([
    {
      tool: 'antigravity',
      date: '2026-12-19',
      model: 'gemini-4-neon',
      project: 'app',
      input: 300,
      output: 40,
      cacheRead: 9_000,
      cacheWrite: 0,
    },
  ]);
});

test('one unreadable store does not lose the others', async () => {
  put('.local/share/opencode/opencode.db', ['not a database']);
  put('.claude/projects/p/a.jsonl', [claude('m1', 1, 'code/app')]);
  const { rows, failed } = await scan();
  expect(failed).toEqual(['opencode']);
  expect(rows).toHaveLength(1);
});

test('a folder is named after its project, never by its path', () => {
  const name = (path: string) => usageProjectName(join('/h/u', path), '/h/u');
  expect(name('Code/cairn')).toBe('cairn');
  expect(name('Code/cairn-worktrees/fix-x/apps')).toBe('cairn');
  expect(name('.cache/cairn-lanes/l2')).toBe('cairn');
  expect(name('Code/cairn/.claude/worktrees/integration/apps/web')).toBe('cairn');
  expect(name('mt/runs/mac-cc66eb8291a573536d-49249')).toBe('');
  expect(name('run/workspaces/a2J7GLhL')).toBe('');
  expect(name('')).toBe('');
  expect(usageProjectName('/tmp/private-client', '/h/u')).toBe('');
});

test('a folder inside a repository or its linked checkout is named after the repository', () => {
  mkdirSync(join(home, 'code/site/.git'), { recursive: true });
  mkdirSync(join(home, 'code/site/apps/web'), { recursive: true });
  mkdirSync(join(home, 'trees/fix-header/src'), { recursive: true });
  writeFileSync(
    join(home, 'trees/fix-header/.git'),
    `gitdir: ${join(home, 'code/site/.git/worktrees/fix-header')}\n`,
  );
  expect(usageProjectName(join(home, 'code/site/apps/web'), home)).toBe('site');
  expect(usageProjectName(join(home, 'trees/fix-header/src'), home)).toBe('site');
  expect(usageProjectName('', home)).toBe('');
});

test('the full history is sent once and kept for the next try when the server is unreachable', async () => {
  vi.useFakeTimers({ now: AT });
  const stop = new AbortController();
  const row = { tool: 'claude', date: '2026-12-19' } as OutsideUsageRow;
  const scans: number[] = [];
  const sent: number[] = [];
  let up = false;
  startOutsideUsageReports({
    scan: async (since) => {
      scans.push(Math.round((AT - since) / 86_400_000));
      return [row];
    },
    report: async (rows) => {
      if (!up) throw new Error('offline');
      sent.push(rows.length);
    },
    signal: stop.signal,
    log: () => {},
  });
  await vi.advanceTimersByTimeAsync(OUTSIDE_USAGE_FIRST_DELAY_MS);
  expect([scans, sent]).toEqual([[371], []]);
  up = true;
  await vi.advanceTimersByTimeAsync(OUTSIDE_USAGE_INTERVAL_MS);
  expect([scans, sent]).toEqual([
    [371, 2],
    [1, 1],
  ]);
  await vi.advanceTimersByTimeAsync(OUTSIDE_USAGE_INTERVAL_MS);
  expect([scans, sent]).toEqual([
    [371, 2, 2],
    [1, 1],
  ]);
  stop.abort();
  await vi.advanceTimersByTimeAsync(OUTSIDE_USAGE_INTERVAL_MS * 3);
  expect(scans).toHaveLength(3);
});
