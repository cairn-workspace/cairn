import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { scanOutsideUsage, usageProjectName } from '../src/usage/outside-usage.js';

const AT = new Date(2026, 11, 19, 12).getTime();
const ISO = new Date(AT).toISOString();
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'outside-usage-'));
});
afterEach(() => {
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

const codexRecord = (responseId: string, input: number, cached: number, output: number) => ({
  timestamp: ISO,
  type: 'token_usage_record',
  payload: {
    response_id: responseId,
    usage: {
      input_tokens: input,
      cached_input_tokens: cached,
      cache_write_input_tokens: 0,
      output_tokens: output,
    },
  },
});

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

test('compressed Codex rollouts count once from their token usage records', async () => {
  const write = (path: string, lines: unknown[]) => {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      zstdCompressSync(Buffer.from(lines.map((line) => JSON.stringify(line)).join('\n'))),
    );
  };
  write('.codex/sessions/2026/12/r.jsonl.zst', [
    { type: 'turn_context', payload: { cwd: join(home, 'code/app'), model: 'gpt-6.3-astra' } },
    codexRecord('resp_1', 100, 60, 10),
    codex(110, 100, 60, 10),
    codexRecord('resp_2', 30, 0, 10),
    codex(150, 30, 0, 10),
  ]);
  write('.codex/sessions/2026/12/s.jsonl.zst', [
    { type: 'turn_context', payload: { cwd: join(home, 'code/app'), model: 'gpt-6.3-astra' } },
    codexRecord('resp_3', 10, 0, 5),
  ]);
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  expect(rows).toEqual([
    {
      tool: 'codex',
      date: '2026-12-19',
      model: 'gpt-6.3-astra',
      project: 'app',
      input: 80,
      output: 25,
      cacheRead: 60,
      cacheWrite: 0,
    },
  ]);
});

test('a fuller Claude snapshot wins for a message id in any read order', async () => {
  put('.claude/projects/p/a.jsonl', [claude('m1', 20, 'code/app'), claude('m1', 2, 'code/app')]);
  put('.claude/projects/p/z.jsonl', [claude('m1', 2, 'code/app')]);
  const { rows } = await scan();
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

test('an early subagent snapshot does not overwrite the final usage read from the session', async () => {
  put('.claude/projects/p/session.jsonl', [claude('m1', 1829, 'code/app')]);
  put('.claude/projects/p/session/subagents/agent-a.jsonl', [claude('m1', 2, 'code/app')]);
  const { rows } = await scan();
  expect(rows).toMatchObject([{ tool: 'claude', output: 1829 }]);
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
