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

function putZst(path: string, lines: unknown[]): void {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  const body = Buffer.from(lines.map((line) => JSON.stringify(line)).join('\n'), 'utf8');
  writeFileSync(file, zstdCompressSync(body));
}

const codexRecord = (
  responseId: string,
  input: number,
  cached: number,
  output: number,
  model?: string,
  timestamp = ISO,
) => ({
  timestamp,
  type: 'token_usage_record',
  payload: {
    response_id: responseId,
    ...(model !== undefined ? { model } : {}),
    usage: {
      input_tokens: input,
      cached_input_tokens: cached,
      output_tokens: output,
    },
  },
});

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
      provider: 'claude',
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
    {
      tool: 'codex',
      provider: 'codex',
      model: 'gpt-6.3-astra',
      input: 70,
      output: 20,
      cacheRead: 60,
      cacheWrite: 0,
    },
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
      provider: 'antigravity',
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

test('Claude keeps the fullest snapshot per message id even when a smaller snapshot is read later across files', async () => {
  put('.claude/projects/p/a-main.jsonl', [
    claude('m-cross', 1829, 'code/app', new Date(AT + 5_000).toISOString()),
    claude('m-tie', 40, 'code/app', new Date(AT + 1_000).toISOString()),
  ]);
  put('.claude/projects/p/subagents/z-early.jsonl', [
    claude('m-cross', 2, 'code/app', new Date(AT + 1_000).toISOString()),
    claude('m-tie', 40, 'code/app', new Date(AT + 10_000).toISOString()),
  ]);
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  expect(rows).toEqual([
    {
      tool: 'claude',
      provider: 'claude',
      date: '2026-12-19',
      model: 'claude-opus-5-5',
      project: 'app',
      input: 20,
      output: 1869,
      cacheRead: 14,
      cacheWrite: 6,
    },
  ]);
});

test('Codex decompresses .jsonl.zst rollouts in sessions and archived_sessions with token_count fallback', async () => {
  putZst('.codex/sessions/2026/rollout-a.jsonl.zst', [
    { type: 'session_meta', payload: { cwd: join(home, 'code/app'), model: 'gpt-6.3-astra' } },
    codex(200, 180, 100, 20),
  ]);
  putZst('.codex/archived_sessions/2026/rollout-b.jsonl.zst', [
    { type: 'turn_context', payload: { cwd: join(home, 'code/app'), model: 'gpt-6.3-astra' } },
    codex(350, 120, 20, 30),
  ]);
  putZst('.codex/sessions/2026/rollout-empty.jsonl.zst', [
    { type: 'session_meta', payload: { cwd: join(home, 'code/app'), model: 'gpt-6.3-astra' } },
  ]);
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  expect(rows).toEqual([
    {
      tool: 'codex',
      provider: 'codex',
      date: '2026-12-19',
      model: 'gpt-6.3-astra',
      project: 'app',
      input: 180,
      output: 50,
      cacheRead: 120,
      cacheWrite: 0,
    },
  ]);
});

test('Codex picks token_usage_record over coexisting token_count and dedupes response_id across files', async () => {
  putZst('.codex/sessions/2026/both.jsonl.zst', [
    { type: 'session_meta', payload: { cwd: join(home, 'code/app'), model: 'gpt-6.3-astra' } },
    codexRecord('resp-1', 500, 300, 80, 'gpt-6.3-astra'),
    codex(580, 500, 300, 80),
    codexRecord('resp-2', 200, 50, 25),
    codex(805, 200, 50, 25),
  ]);
  putZst('.codex/archived_sessions/2026/both-copy.jsonl.zst', [
    { type: 'session_meta', payload: { cwd: join(home, 'code/app'), model: 'gpt-6.3-astra' } },
    codexRecord('resp-1', 500, 300, 10, 'gpt-6.3-astra'),
    codex(510, 500, 300, 10),
  ]);
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  expect(rows).toEqual([
    {
      tool: 'codex',
      provider: 'codex',
      date: '2026-12-19',
      model: 'gpt-6.3-astra',
      project: 'app',
      input: 350,
      output: 105,
      cacheRead: 350,
      cacheWrite: 0,
    },
  ]);
});

test('OpenCode records providerID per row, keeps same model distinct across providers, and skips zero-token rows', async () => {
  const dir = join(home, '.local/share/opencode');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec(`CREATE TABLE session_v2 (id text primary key, directory text);
    CREATE TABLE session_message (id text primary key, session_id text, time_created integer, data text)`);
  db.prepare('INSERT INTO session_v2 VALUES (?, ?)').run('s1', join(home, 'code/app'));
  const ins = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)');
  ins.run(
    'm1',
    's1',
    AT,
    JSON.stringify({
      model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go' },
      tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 50, write: 10 } },
    }),
  );
  ins.run(
    'm2',
    's1',
    AT,
    JSON.stringify({
      model: { id: 'deepseek-v4.1-flash', providerID: 'opencode' },
      tokens: { input: 30, output: 10, cache: { read: 0, write: 0 } },
    }),
  );
  ins.run(
    'm3',
    's1',
    AT,
    JSON.stringify({
      model: { id: 'hungerg-free' },
      tokens: { input: 15, output: 5, cache: { read: 0, write: 0 } },
    }),
  );
  ins.run(
    'm4',
    's1',
    AT,
    JSON.stringify({
      model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go' },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  );
  db.close();
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  expect(
    rows.sort((a, b) => (`${a.provider}:${a.model}` < `${b.provider}:${b.model}` ? -1 : 1)),
  ).toEqual([
    {
      tool: 'opencode',
      provider: 'opencode-go',
      date: '2026-12-19',
      model: 'deepseek-v4.1-flash',
      project: 'app',
      input: 100,
      output: 25,
      cacheRead: 50,
      cacheWrite: 10,
    },
    {
      tool: 'opencode',
      provider: 'opencode',
      date: '2026-12-19',
      model: 'deepseek-v4.1-flash',
      project: 'app',
      input: 30,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
    },
    {
      tool: 'opencode',
      provider: 'opencode',
      date: '2026-12-19',
      model: 'hungerg-free',
      project: 'app',
      input: 15,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
    },
  ]);
});
