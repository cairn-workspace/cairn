import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import type { OutsideUsageRow } from '@cairn/shared';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { scanOutsideUsage, usageProjectName } from '../src/usage/outside-usage.js';
import { OutsideUsageCache } from '../src/usage/parse-cache.js';

const AT = new Date(2026, 11, 19, 12).getTime();

const stripSessionMeta = (rows: OutsideUsageRow[]): OutsideUsageRow[] => {
  const folded = new Map<string, OutsideUsageRow>();
  for (const { originKey: _o, hours: _h, ...rest } of rows) {
    const key = JSON.stringify([rest.tool, rest.provider, rest.date, rest.model, rest.project]);
    const acc = folded.get(key);
    if (acc === undefined) {
      folded.set(key, { ...rest });
      continue;
    }
    acc.input += rest.input;
    acc.output += rest.output;
    acc.cacheRead += rest.cacheRead;
    acc.cacheWrite += rest.cacheWrite;
    for (const field of ['costUsd', 'thinking', 'cacheWrite5m', 'cacheWrite1h'] as const) {
      const v = rest[field];
      if (v !== undefined) acc[field] = (acc[field] ?? 0) + v;
    }
  }
  return [...folded.values()];
};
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
  expect(stripSessionMeta(rows)).toEqual([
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
  expect(stripSessionMeta(rows)).toEqual([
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
  expect(stripSessionMeta(rows)).toEqual([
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
  expect(stripSessionMeta(rows)).toEqual([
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
  expect(stripSessionMeta(rows)).toEqual([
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

test('OpenCode records data.model.providerID, skips zero-token auth-error rows, and falls back to opencode', async () => {
  const dir = join(home, '.local/share/opencode');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec(`CREATE TABLE session_v2 (id text, directory text);
    CREATE TABLE session_message (id text, session_id text, time_created integer, data text);`);
  const folder = join(home, 'code/app');
  db.prepare('INSERT INTO session_v2 VALUES (?, ?)').run('s1', folder);
  const insert = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)');
  insert.run(
    'm1',
    's1',
    AT,
    JSON.stringify({
      model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go' },
      tokens: { input: 400, output: 100, reasoning: 20, cache: { read: 50, write: 10 } },
    }),
  );
  insert.run(
    'm2',
    's1',
    AT,
    JSON.stringify({
      model: { id: 'deepseek-v4.1-flash', providerID: 'opencode' },
      tokens: { input: 200, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  );
  insert.run(
    'm3',
    's1',
    AT,
    JSON.stringify({
      model: { id: 'hungerg-free', providerID: 'opencode' },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  );
  insert.run(
    'm4',
    's1',
    AT,
    JSON.stringify({
      model: { id: 'deepseek-v4-pro' },
      tokens: { input: 30, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  );
  db.close();
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  expect(stripSessionMeta(rows)).toEqual([
    {
      tool: 'opencode',
      provider: 'opencode-go',
      date: '2026-12-19',
      model: 'deepseek-v4.1-flash',
      project: 'app',
      input: 400,
      output: 120,
      cacheRead: 50,
      cacheWrite: 10,
      thinking: 20,
    },
    {
      tool: 'opencode',
      provider: 'opencode',
      date: '2026-12-19',
      model: 'deepseek-v4.1-flash',
      project: 'app',
      input: 200,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
    },
    {
      tool: 'opencode',
      provider: 'opencode',
      date: '2026-12-19',
      model: 'deepseek-v4-pro',
      project: 'app',
      input: 30,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
    },
  ]);
});

function age(path: string): void {
  const file = join(home, path);
  const old = new Date(Date.now() - 60_000);
  utimesSync(file, old, old);
}

function restoreMtime(path: string, atime: Date, mtime: Date): void {
  utimesSync(join(home, path), atime, mtime);
}

async function scanCached(cachePath: string, since = AT - 86_400_000) {
  const failed: string[] = [];
  const rows = await scanOutsideUsage(
    { userHome: home, cairnDirs: [join(home, 'custom-home')], since, cachePath },
    (tool) => failed.push(tool),
  );
  return { rows, failed };
}

const summed = (rows: Awaited<ReturnType<typeof scanCached>>['rows']) =>
  rows.reduce(
    (total, row) => ({
      input: total.input + row.input,
      output: total.output + row.output,
      cacheRead: total.cacheRead + row.cacheRead,
      cacheWrite: total.cacheWrite + row.cacheWrite,
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );

test('a persistent cache resumes appended Claude logs, waits for a half-written line, and never double counts', async () => {
  const cachePath = join(home, 'outside-usage-cache.db');
  put('.claude/projects/p/a.jsonl', [claude('m1', 5, 'code/app')]);
  appendFileSync(join(home, '.claude/projects/p/a.jsonl'), '\n');
  age('.claude/projects/p/a.jsonl');
  expect(summed((await scanCached(cachePath)).rows).output).toBe(5);

  const second = JSON.stringify(claude('m2', 7, 'code/app'));
  appendFileSync(join(home, '.claude/projects/p/a.jsonl'), second);
  age('.claude/projects/p/a.jsonl');
  expect(summed((await scanCached(cachePath)).rows).output).toBe(12);

  appendFileSync(
    join(home, '.claude/projects/p/a.jsonl'),
    `\n${JSON.stringify(claude('m3', 9, 'code/app'))}\n`,
  );
  age('.claude/projects/p/a.jsonl');
  expect(summed((await scanCached(cachePath)).rows)).toEqual({
    input: 30,
    output: 21,
    cacheRead: 21,
    cacheWrite: 9,
  });

  const fourth = JSON.stringify(claude('m4', 11, 'code/app'));
  const halfway = Math.floor(fourth.length / 2);
  appendFileSync(join(home, '.claude/projects/p/a.jsonl'), fourth.slice(0, halfway));
  age('.claude/projects/p/a.jsonl');
  expect(summed((await scanCached(cachePath)).rows).output).toBe(21);
  appendFileSync(join(home, '.claude/projects/p/a.jsonl'), `${fourth.slice(halfway)}\n`);
  age('.claude/projects/p/a.jsonl');
  expect(summed((await scanCached(cachePath)).rows).output).toBe(32);
});

test('an unchanged cleared log is skipped, while a same-size rewrite resets through the guard hash and a truncation resets by size', async () => {
  const cachePath = join(home, 'outside-usage-cache.db');
  const path = '.claude/projects/p/a.jsonl';
  put(path, [claude('m1', 5, 'code/app')]);
  appendFileSync(join(home, path), '\n');
  age(path);
  expect(summed((await scanCached(cachePath)).rows).output).toBe(5);

  const before = statSync(join(home, path));
  writeFileSync(join(home, path), Buffer.alloc(before.size, 0x20));
  restoreMtime(path, before.atime, before.mtime);
  expect(summed((await scanCached(cachePath)).rows).output).toBe(5);

  put(path, [claude('m2', 8, 'code/app')]);
  appendFileSync(join(home, path), '\n');
  age(path);
  expect(summed((await scanCached(cachePath)).rows).output).toBe(8);

  put(path, [claude('m3', 3, 'code/app')]);
  appendFileSync(join(home, path), '\n');
  age(path);
  expect(summed((await scanCached(cachePath)).rows).output).toBe(3);
});

test('the cache continues Codex cumulative token counts across appends and swaps to records once a usage record appears', async () => {
  const cachePath = join(home, 'outside-usage-cache.db');
  const path = '.codex/sessions/s.jsonl';
  put(path, [{ ...codex(100, 60, 40, 60), timestamp: ISO }]);
  appendFileSync(join(home, path), '\n');
  age(path);
  expect(summed((await scanCached(cachePath)).rows)).toMatchObject({
    input: 20,
    output: 60,
    cacheRead: 40,
  });

  const second = {
    ...codex(150, 30, 10, 20),
    timestamp: new Date(AT + 1_000).toISOString(),
  };
  appendFileSync(join(home, path), `${JSON.stringify(second)}\n`);
  age(path);
  expect(summed((await scanCached(cachePath)).rows)).toMatchObject({
    input: 40,
    output: 80,
    cacheRead: 50,
  });

  const duplicate = {
    ...codex(150, 30, 10, 20),
    timestamp: new Date(AT + 2_000).toISOString(),
  };
  appendFileSync(join(home, path), `${JSON.stringify(duplicate)}\n`);
  age(path);
  expect(summed((await scanCached(cachePath)).rows).output).toBe(80);

  appendFileSync(
    join(home, path),
    `${JSON.stringify(codexRecord('r1', 50, 10, 5, 'gpt-5-codex'))}\n`,
  );
  age(path);
  expect(summed((await scanCached(cachePath)).rows)).toEqual({
    input: 40,
    output: 5,
    cacheRead: 10,
    cacheWrite: 0,
  });
});

test('an unchanged compressed Codex archive is skipped without decompressing it again', async () => {
  const cachePath = join(home, 'outside-usage-cache.db');
  const path = '.codex/archived_sessions/a.jsonl.zst';
  putZst(path, [codexRecord('r1', 30, 10, 12, 'gpt-5-codex')]);
  age(path);
  expect(summed((await scanCached(cachePath)).rows).output).toBe(12);

  const before = statSync(join(home, path));
  writeFileSync(join(home, path), Buffer.alloc(before.size));
  restoreMtime(path, before.atime, before.mtime);
  const { rows, failed } = await scanCached(cachePath);
  expect(failed).toEqual([]);
  expect(summed(rows).output).toBe(12);
});

test('Claude cost-state adds per-model cost without double counting tokens, and usage keeps thinking, 5m/1h split and service tier', async () => {
  const costState = (cost: number) => ({
    type: 'cost-state',
    sessionId: 'sess-1',
    totalCostUSD: cost,
    startTime: AT - 3600_000,
    modelUsage: {
      'claude-opus-5-5': {
        inputTokens: 10,
        outputTokens: 50,
        thinkingTokens: 20,
        cacheCreationEphemeral5mInputTokens: 30,
        cacheCreationEphemeral1hInputTokens: 70,
        costUSD: cost,
      },
    },
  });
  const raw = claude('m1', 50, 'code/app');
  const usage: Record<string, unknown> = {
    ...raw.message.usage,
    output_tokens_details: { thinking_tokens: 20 },
    cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 70 },
    speed: 'fast',
    service_tier: 'priority',
  };
  const msg = { ...raw, sessionId: 'sess-1', message: { ...raw.message, usage } };
  put('.claude/projects/p/a.jsonl', [costState(1.25), msg, costState(2.5)]);
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  expect(stripSessionMeta(rows)).toEqual([
    {
      tool: 'claude',
      provider: 'claude',
      date: '2026-12-19',
      model: 'claude-opus-5-5',
      project: 'app',
      input: 10,
      output: 50,
      cacheRead: 7,
      cacheWrite: 3,
      costUsd: 2.5,
      thinking: 20,
      cacheWrite5m: 30,
      cacheWrite1h: 70,
      speed: 'fast',
      serviceTier: 'priority',
    },
  ]);
});

test('PR5 attribution resolves .herdr worktrees, commondir gitdir, jobs, single-segment dirs and ssh aliases', () => {
  const name = (p: string) => usageProjectName(p, home);
  // Deleted worktree under ~/.herdr/worktrees/<repo>/<branch> still folds into the repo.
  expect(name(join(home, '.herdr/worktrees/cairn/fix-send-no-response/apps/web'))).toBe('cairn');
  // Worktree nested inside a subdir with no repo should not become "src".
  expect(name(join(home, 'scratch/src/.claude/worktrees/agent-abcdef123456'))).not.toBe('src');
  // Claude job directory never uses its hex job id or blank name.
  expect(name(join(home, '.claude/jobs/6b93ac47'))).toBe('claude-jobs');
  // Parent directory under home (~/Code) is not blank.
  expect(name(join(home, 'Code'))).toBe('Code');
  expect(
    usageProjectName(
      join(home, '.claude/worktrees/agent-aac22310-59be-4e8e-8041-71c56da535bf'),
      home,
    ),
  ).toBe('');
  expect(usageProjectName(join(home, 'evals/eval-cli-work-foo-bar-669e48-BBEwmf'), home)).toBe(
    'eval-workspaces',
  );
  expect(usageProjectName(join(home, 'swarm/swarm-runner-cpu-fix-ae288b19'), home)).toBe(
    'swarm-tasks',
  );
  // gitdir file pointing at a linked worktree gitdir whose commondir points back to main .git
  mkdirSync(join(home, 'repos/site/.git/worktrees/wt1'), { recursive: true });
  writeFileSync(join(home, 'repos/site/.git/worktrees/wt1/commondir'), '../..\n');
  mkdirSync(join(home, 'ext/wt1'), { recursive: true });
  writeFileSync(
    join(home, 'ext/wt1/.git'),
    `gitdir: ${join(home, 'repos/site/.git/worktrees/wt1')}\n`,
  );
  expect(name(join(home, 'ext/wt1/src'))).toBe('site');
  // Linked worktree outside userHome (/tmp style under a temp root) still resolves via .git
  mkdirSync(join(home, 'outside-tmp/proj/.git'), { recursive: true });
  expect(usageProjectName(join(home, 'outside-tmp/proj/sub'), home)).toBe('proj');
  // ssh config Host alias prefix is stripped so remote transcript cwd resolves by path
  mkdirSync(join(home, '.ssh'), { recursive: true });
  writeFileSync(join(home, '.ssh/config'), 'Host macmini\n  HostName 127.0.0.1\n');
  expect(name('dev@macmini:/srv/repos/remote-api/apps/server')).toBe('server');
  expect(name('macmini:~/code/cairn')).toBe('cairn');
});

test('PR5 outside rows carry per-session originKey and exact hour buckets', async () => {
  const s1 = (id: string, out: number, ts: string) => ({
    ...(claude(id, out, 'code/app', ts) as Record<string, unknown>),
    sessionId: 'sess-A',
  });
  const s2 = (id: string, out: number, ts: string) => ({
    ...(claude(id, out, 'code/app', ts) as Record<string, unknown>),
    sessionId: 'sess-B',
  });
  put('.claude/projects/p/a.jsonl', [
    s1('m1', 100, '2026-12-19T03:15:00.000Z'),
    s1('m2', 50, '2026-12-19T03:45:00.000Z'),
    s1('m3', 70, '2026-12-19T05:05:00.000Z'),
  ]);
  put('.claude/projects/p/b.jsonl', [s2('m9', 200, '2026-12-19T03:20:00.000Z')]);
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  const keys = new Set(rows.map((r) => r.originKey));
  expect(keys.size).toBe(2);
  expect(rows.every((r) => typeof r.originKey === 'string' && r.originKey.length >= 16)).toBe(true);
  const h1 = String(Date.parse('2026-12-19T03:00:00Z'));
  const h2 = String(Date.parse('2026-12-19T05:00:00Z'));
  const rowA = rows.find((r) => r.hours?.[h1]?.output === 150);
  expect(rowA?.hours?.[h2]?.output).toBe(70);
  expect(rowA?.hours?.[h1]?.input).toBe(20);
});

test('Pi sessions ingest assistant, cache_warm, and compaction usage with session-scoped dedupe, disjoint counts, thinking and exact cost', async () => {
  const cachePath = join(home, 'outside-usage-cache.db');
  const piMsg = (
    id: string,
    ts: number,
    input: number,
    output: number,
    cr: number,
    cw: number,
    thinking: number,
    cost?: number,
  ) => ({
    type: 'message',
    id,
    timestamp: new Date(ts).toISOString(),
    message: {
      role: 'assistant',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      timestamp: ts,
      usage: {
        input,
        output,
        cacheRead: cr,
        cacheWrite: cw,
        totalTokens: input + output + cr + cw,
        reasoning: thinking,
        ...(cost !== undefined
          ? { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } }
          : {}),
      },
    },
  });
  put('.pi/agent/sessions/--work-pi-alpha--/s1.jsonl', [
    { type: 'session', version: 3, id: 'pi-sess-1', timestamp: ISO, cwd: '/work/pi-alpha' },
    piMsg('short1', AT + 1000, 100, 30, 200, 10, 8, 0.0123),
    {
      type: 'usage',
      id: 'warm1',
      kind: 'cache_warm',
      timestamp: new Date(AT + 2000).toISOString(),
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      usage: {
        input: 2,
        output: 1,
        cacheRead: 50,
        cacheWrite: 0,
        totalTokens: 53,
        cost: { total: 0.0001 },
      },
    },
    {
      type: 'compaction',
      id: 'comp1',
      timestamp: new Date(AT + 3000).toISOString(),
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      usage: { input: 40, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 60 },
      summary: 'compacted',
    },
  ]);
  // Same short entry id in another session/file must not dedupe away its tokens.
  put('.pi/agent/sessions/--work-pi-beta--/s2.jsonl', [
    { type: 'session', version: 3, id: 'pi-sess-2', timestamp: ISO, cwd: '/work/pi-beta' },
    piMsg('short1', AT + 4000, 50, 10, 0, 0, 0),
  ]);
  const first = await scanCached(cachePath, AT - 1000);
  expect(first.failed).toEqual([]);
  const piRows = first.rows.filter((r) => r.tool === 'pi');
  expect(summed(piRows)).toEqual({ input: 192, output: 61, cacheRead: 250, cacheWrite: 10 });
  expect(piRows.reduce((a, r) => a + (r.thinking ?? 0), 0)).toBe(8);
  expect(piRows.reduce((a, r) => a + (r.costUsd ?? 0), 0)).toBeCloseTo(0.0124, 6);
  expect(new Set(piRows.map((r) => r.project)).size).toBe(2);

  appendFileSync(
    join(home, '.pi/agent/sessions/--work-pi-alpha--/s1.jsonl'),
    `\n${JSON.stringify(piMsg('appended1', AT + 5000, 7, 3, 11, 0, 1))}\n`,
  );
  age('.pi/agent/sessions/--work-pi-alpha--/s1.jsonl');
  const second = await scanCached(cachePath, AT - 1000);
  expect(summed(second.rows.filter((r) => r.tool === 'pi'))).toEqual({
    input: 199,
    output: 64,
    cacheRead: 261,
    cacheWrite: 10,
  });
  // Unchanged steady pass must not change totals.
  const third = await scanCached(cachePath, AT - 1000);
  expect(summed(third.rows.filter((r) => r.tool === 'pi'))).toEqual(
    summed(second.rows.filter((r) => r.tool === 'pi')),
  );
});

test('Antigravity IDE conversations in .gemini/antigravity/conversations are counted under Antigravity', async () => {
  const dir = join(home, '.gemini/antigravity/conversations');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'ide-conv-1.db'));
  db.exec(`CREATE TABLE gen_metadata (idx integer, data blob);
    CREATE TABLE steps (idx integer, metadata blob);
    CREATE TABLE trajectory_metadata_blob (id text, data blob)`);
  const usage = [...num(2, 1200), ...num(3, 80), ...num(5, 500)];
  const reply = [
    ...bytes(1, [...bytes(4, usage), ...bytes(19, 'gemini-ide-pro')]),
    ...bytes(2, [3]),
  ];
  db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(Uint8Array.from(reply));
  db.prepare('INSERT INTO steps VALUES (3, ?)').run(
    Uint8Array.from(bytes(1, num(1, Math.floor(AT / 1000)))),
  );
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(
    Uint8Array.from(bytes(1, bytes(1, `file://${join(home, 'code/ide-project')}`))),
  );
  db.close();
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  const agy = rows.filter((r) => r.tool === 'antigravity');
  expect(agy).toHaveLength(1);
  expect(agy[0]?.model).toBe('gemini-ide-pro');
  expect(agy[0]?.input).toBe(1200);
  expect(agy[0]?.output).toBe(80);
  expect(agy[0]?.cacheRead).toBe(500);
});

test('OpenCode WAL-only commits are seen even when main DB size and mtime do not change', async () => {
  const dir = join(home, '.local/share/opencode');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'opencode.db');
  const cachePath = join(home, 'outside-usage-cache.db');
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec('PRAGMA journal_mode = WAL;');
    writer.exec(
      'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT); CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);',
    );
    writer.prepare('INSERT INTO session_v2 VALUES (?, ?)').run('ocw1', join(home, 'code/oc-proj'));
    const row = (id: string, ts: number, input: number) => ({
      id,
      ts,
      input,
    });
    const ins = writer.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)');
    const putMsg = (m: { id: string; ts: number; input: number }) =>
      ins.run(
        m.id,
        'ocw1',
        m.ts,
        JSON.stringify({
          model: { providerID: 'opencode', id: 'deepseek-v4' },
          tokens: { input: m.input, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
      );
    putMsg(row('m1', AT + 1000, 100));
    // Age main DB mtime past the 2 s volatility window so scan 1 persists its fingerprint.
    const aged = new Date(Date.now() - 60_000);
    utimesSync(dbPath, aged, aged);
    // Keep writer open so checkpoint does not run on close.
    const before = statSync(dbPath);
    const s1 = await scanCached(cachePath, AT - 1000);
    expect(summed(s1.rows.filter((r) => r.tool === 'opencode')).input).toBe(100);

    putMsg(row('m2', AT + 2000, 777));
    const after = statSync(dbPath);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);

    const s2 = await scanCached(cachePath, AT - 1000);
    expect(summed(s2.rows.filter((r) => r.tool === 'opencode')).input).toBe(877);
  } finally {
    writer.close();
  }
});

test('outside usage cache adds usage_records(tool, file) index to an existing cache without wiping records', () => {
  const cachePath = join(home, 'index-upgrade-cache.db');
  const first = new OutsideUsageCache(cachePath);
  first.putRecord({
    tool: 'pi',
    dedupeKey: 's1:a',
    file: '/tmp/a.jsonl',
    at: AT,
    model: 'm',
    folder: '/w',
    provider: 'p',
    input: 5,
    output: 3,
    cacheRead: 0,
    cacheWrite: 0,
  });
  first.close();
  // Simulate a pre-index cache file: drop the new index directly, then reopen via cache class.
  const setup = new DatabaseSync(cachePath);
  setup.exec('DROP INDEX IF EXISTS usage_records_tool_file');
  setup.close();
  const reopened = new OutsideUsageCache(cachePath);
  expect(reopened.rowsSince(0).length).toBe(1);
  reopened.close();
  const verify = new DatabaseSync(cachePath, { readOnly: true });
  const names = verify
    .prepare("PRAGMA index_list('usage_records')")
    .all()
    .map((r) => String((r as { name?: unknown }).name));
  verify.close();
  expect(names).toContain('usage_records_tool_file');
});

test('outside usage also scans secondary opencode-* data directories under ~/.local/share', async () => {
  const dir = join(home, '.local', 'share', 'opencode-extra', 'opencode');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'opencode.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
  `);
  db.prepare('INSERT INTO session_v2 (id, directory) VALUES (?, ?)').run('sx1', '/Users/dev/proj');
  db.prepare(
    'INSERT INTO session_message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)',
  ).run(
    'm-extra-1',
    'sx1',
    AT,
    JSON.stringify({
      model: { providerID: 'opencode', id: 'mimo-v2.5-free' },
      tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 300, write: 10 } },
    }),
  );
  db.close();

  const { rows } = await scanCached(':memory:', AT - 1000);
  const oc = rows.filter((r) => r.tool === 'opencode');
  expect(summed(oc).input).toBe(100);
  expect(summed(oc).output).toBe(25);
  expect(summed(oc).cacheWrite).toBe(10);
  expect(summed(oc).cacheRead).toBe(300);
});

test('outside usage reads WorkBuddy project transcripts once per entry id without double counting rawUsage', async () => {
  const dir = join(home, '.workbuddy', 'projects', '-Users-dev');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'wb1.jsonl'),
    `${JSON.stringify({
      id: 'wb-entry-1',
      timestamp: AT,
      cwd: '/Users/dev',
      sessionId: 'wbs1',
      type: 'assistant',
      providerData: {
        model: 'hy4',
        usage: {
          inputTokens: 32105,
          outputTokens: 886,
          inputTokensDetails: [{ cached_tokens: 22016 }],
          outputTokensDetails: [{ reasoning_tokens: 843 }],
        },
        rawUsage: { prompt_tokens: 32105, completion_tokens: 886 },
      },
      message: { usage: { input_tokens: 32105, output_tokens: 886 } },
    })}\n`,
  );
  const { rows } = await scanCached(':memory:', AT - 1000);
  const cb = rows.filter((r) => r.tool === 'codebuddy');
  expect(summed(cb).input).toBe(32105 - 22016);
  expect(summed(cb).cacheRead).toBe(22016);
  expect(summed(cb).output).toBe(886);
});

test('outside usage skips zero-byte and tableless Antigravity DB shells without erroring every pass', async () => {
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const emptyPath = join(dir, 'empty-shell.db');
  writeFileSync(emptyPath, '');
  const tablelessPath = join(dir, 'tableless-shell.db');
  const tdb = new DatabaseSync(tablelessPath);
  tdb.exec('CREATE TABLE placeholder (id INTEGER)');
  tdb.close();
  // Age both files past VOLATILE_MTIME_MS so fingerprints persist for pass 2.
  const old = new Date(Date.now() - 60_000);
  utimesSync(emptyPath, old, old);
  utimesSync(tablelessPath, old, old);

  const errs: string[] = [];
  const cachePath = join(home, 'agy-empty-shell-cache.db');
  const opts = {
    userHome: home,
    since: AT - 1000,
    cairnDirs: [],
    cachePath,
  };
  await scanOutsideUsage(opts, (tool) => errs.push(tool));
  await scanOutsideUsage(opts, (tool) => errs.push(tool));
  expect(errs).toEqual([]);
});

test('outside usage also scans env-overridden roots (XDG, CODEX_HOME, CLAUDE_CONFIG_DIR, PI_CODING_AGENT_DIR) without double counting', async () => {
  const envKeys = [
    'XDG_DATA_HOME',
    'CODEX_HOME',
    'CLAUDE_CONFIG_DIR',
    'PI_CODING_AGENT_DIR',
  ] as const;
  const saved = new Map<string, string | undefined>(envKeys.map((k) => [k, process.env[k]]));
  try {
    const xdg = join(home, 'env-stores', 'xdg');
    const codexHome = join(home, 'env-stores', 'codex');
    const claudeDir = join(home, 'env-stores', 'claude');
    const piAgentDir = join(home, 'env-stores', 'pi-agent');
    process.env.XDG_DATA_HOME = xdg;
    process.env.CODEX_HOME = codexHome;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    process.env.PI_CODING_AGENT_DIR = piAgentDir;

    // Default Claude dir still read; shared message id across roots counted once.
    put('.claude/projects/p/default.jsonl', [
      {
        cwd: join(home, 'proj'),
        sessionId: 'cs-def',
        type: 'assistant',
        timestamp: ISO,
        message: {
          model: 'claude-opus-5-5',
          id: 'msg-shared',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
      {
        cwd: join(home, 'proj'),
        sessionId: 'cs-def',
        type: 'assistant',
        timestamp: ISO,
        message: {
          model: 'claude-opus-5-5',
          id: 'msg-default-only',
          usage: { input_tokens: 3, output_tokens: 2 },
        },
      },
    ]);
    const envClaudeFile = join(claudeDir, 'projects', 'p', 'env.jsonl');
    mkdirSync(dirname(envClaudeFile), { recursive: true });
    writeFileSync(
      envClaudeFile,
      JSON.stringify({
        cwd: join(home, 'proj'),
        sessionId: 'cs-env',
        type: 'assistant',
        timestamp: ISO,
        message: {
          model: 'claude-opus-5-5',
          id: 'msg-shared',
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      }) + '\n',
    );

    // Codex rollout in CODEX_HOME.
    const codexFile = join(codexHome, 'sessions', '2026', '12', 'rollout-env.jsonl');
    mkdirSync(dirname(codexFile), { recursive: true });
    writeFileSync(
      codexFile,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: ISO,
          payload: { id: 'csess-env', cwd: join(home, 'proj') },
        }),
        JSON.stringify({
          timestamp: ISO,
          type: 'token_usage_record',
          payload: {
            response_id: 'resp-env-1',
            model: 'gpt-6',
            usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 7 },
          },
        }),
      ].join('\n'),
    );

    // Pi sessions under PI_CODING_AGENT_DIR/sessions.
    const piFile = join(piAgentDir, 'sessions', 'p', 's1.jsonl');
    mkdirSync(dirname(piFile), { recursive: true });
    writeFileSync(
      piFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'pi-env-sess',
          timestamp: ISO,
          cwd: join(home, 'proj'),
        }),
        JSON.stringify({
          type: 'message',
          id: 'pe1',
          timestamp: ISO,
          message: {
            role: 'assistant',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            timestamp: AT,
            usage: { input: 20, output: 5, cacheRead: 3, cacheWrite: 1, totalTokens: 29 },
          },
        }),
      ].join('\n'),
    );

    // OpenCode DB in both default share dir and XDG_DATA_HOME; one shared message id.
    for (const [dir, id, input] of [
      [join(home, '.local', 'share', 'opencode'), 'om-dup', 5],
      [join(xdg, 'opencode'), 'om-dup', 5],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      const db = new DatabaseSync(join(dir, 'opencode.db'));
      db.exec(
        'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT); CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);',
      );
      db.prepare('INSERT INTO session_v2 (id, directory) VALUES (?, ?)').run(
        'os1',
        join(home, 'proj'),
      );
      db.prepare(
        'INSERT INTO session_message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)',
      ).run(
        id,
        'os1',
        AT,
        JSON.stringify({
          model: { providerID: 'opencode', id: 'm1' },
          tokens: { input, output: 1, cache: {} },
        }),
      );
      db.close();
    }
    const xdgOcDb = new DatabaseSync(join(xdg, 'opencode', 'opencode.db'));
    xdgOcDb
      .prepare(
        'INSERT INTO session_message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)',
      )
      .run(
        'om-xdg-only',
        'os1',
        AT,
        JSON.stringify({
          model: { providerID: 'opencode', id: 'm1' },
          tokens: { input: 70, output: 9, cache: {} },
        }),
      );
    xdgOcDb.close();

    const cachePath = join(home, 'env-roots-cache.db');
    const run = async () => {
      const errs: string[] = [];
      const rows = await scanOutsideUsage(
        { userHome: home, since: AT - 1000, cairnDirs: [], cachePath },
        (tool) => errs.push(tool),
      );
      expect(errs).toEqual([]);
      return rows;
    };
    for (let pass = 0; pass < 2; pass++) {
      const rows = await run();
      const sum = (tool: string) => {
        const r = rows.filter((x) => x.tool === tool);
        return summed(r);
      };
      expect(sum('claude')).toEqual({ input: 13, output: 7, cacheRead: 0, cacheWrite: 0 });
      expect(sum('pi')).toEqual({ input: 20, output: 5, cacheRead: 3, cacheWrite: 1 });
      const oc = sum('opencode');
      expect(oc.input).toBe(75); // 5 shared (once) + 70 XDG-only
      const cx = sum('codex');
      expect(cx.input + cx.output).toBe(47);
    }
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('outside usage isolates partial-schema and corrupt Antigravity DBs without interrupting sibling DB scans', async () => {
  const dir = join(home, '.gemini/antigravity-cli/conversations');
  mkdirSync(dir, { recursive: true });

  // 1. Partial DB with trajectory_metadata_blob only (missing steps & gen_metadata).
  const partialOnlyMeta = new DatabaseSync(join(dir, 'a-partial-meta.db'));
  partialOnlyMeta.exec('CREATE TABLE trajectory_metadata_blob (id text, data blob)');
  partialOnlyMeta.close();

  // 2. Partial DB with gen_metadata + steps but missing trajectory_metadata_blob -> replies still read with empty folder.
  const noMetaTable = new DatabaseSync(join(dir, 'b-no-meta.db'));
  noMetaTable.exec(`CREATE TABLE gen_metadata (idx integer, data blob);
    CREATE TABLE steps (idx integer, metadata blob)`);
  const usageNoMeta = [...num(2, 120), ...num(3, 30), ...num(5, 0)];
  const replyNoMeta = [
    ...bytes(1, [...bytes(4, usageNoMeta), ...bytes(19, 'gemini-4-helium')]),
    ...bytes(2, [1]),
  ];
  noMetaTable.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(Uint8Array.from(replyNoMeta));
  noMetaTable
    .prepare('INSERT INTO steps VALUES (1, ?)')
    .run(Uint8Array.from(bytes(1, num(1, Math.floor(AT / 1000)))));
  noMetaTable.close();

  // 3. Corrupt DB file -> isolated error, must not abort sibling valid DB.
  writeFileSync(join(dir, 'c-corrupt.db'), 'definitely-not-a-sqlite-header');

  // 4. Healthy DB after the broken ones -> must still be scanned cleanly.
  const goodDb = new DatabaseSync(join(dir, 'd-healthy.db'));
  goodDb.exec(`CREATE TABLE gen_metadata (idx integer, data blob);
    CREATE TABLE steps (idx integer, metadata blob);
    CREATE TABLE trajectory_metadata_blob (id text, data blob)`);
  const usageGood = [...num(2, 200), ...num(3, 50), ...num(5, 400)];
  const replyGood = [
    ...bytes(1, [...bytes(4, usageGood), ...bytes(19, 'gemini-4-neon')]),
    ...bytes(2, [2]),
  ];
  goodDb.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(Uint8Array.from(replyGood));
  goodDb
    .prepare('INSERT INTO steps VALUES (2, ?)')
    .run(Uint8Array.from(bytes(1, num(1, Math.floor(AT / 1000)))));
  goodDb
    .prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)")
    .run(Uint8Array.from(bytes(1, bytes(1, `file://${join(home, 'code/app')}`))));
  goodDb.close();

  // 5. Empty/tableless OpenCode and Devin DB shells -> skip cleanly with zero errors.
  const ocDir = join(home, '.local/share/opencode');
  mkdirSync(ocDir, { recursive: true });
  const ocShell = new DatabaseSync(join(ocDir, 'opencode.db'));
  ocShell.exec('CREATE TABLE placeholder (id INTEGER)');
  ocShell.close();

  const devinDir = join(home, '.local/share/devin/cli');
  mkdirSync(devinDir, { recursive: true });
  const devinShell = new DatabaseSync(join(devinDir, 'sessions.db'));
  devinShell.exec('CREATE TABLE placeholder (id INTEGER)');
  devinShell.close();

  const { rows, failed } = await scan();
  // Only the corrupt DB should report an error — partial-schema shells must skip cleanly.
  expect(failed).toEqual(['antigravity']);
  const agyRows = stripSessionMeta(rows.filter((r) => r.tool === 'antigravity'));
  expect(agyRows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ model: 'gemini-4-helium', input: 120, output: 30 }),
      expect.objectContaining({ model: 'gemini-4-neon', project: 'app', input: 200, output: 50 }),
    ]),
  );
});
