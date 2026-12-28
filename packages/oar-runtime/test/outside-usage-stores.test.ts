import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OutsideUsageRow } from '@cairn/shared';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { scanOutsideUsage } from '../src/usage/outside-usage.js';

const AT = new Date(2026, 11, 19, 12).getTime();
const ISO = new Date(AT).toISOString();
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'outside-stores-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const backdate = (file: string) => {
  const past = new Date(Date.now() - 60_000);
  utimesSync(file, past, past);
};

const putLines = (path: string, lines: unknown[], append = false) => {
  const file = join(home, path);
  mkdirSync(dirname(file), { recursive: true });
  const body = `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
  if (append) appendFileSync(file, body);
  else writeFileSync(file, body);
  backdate(file);
  return file;
};

const varint = (n: number): number[] =>
  n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))];
const num = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
const bytes = (field: number, value: number[] | string) => {
  const body = typeof value === 'string' ? [...Buffer.from(value)] : value;
  return [...varint(field * 8 + 2), ...varint(body.length), ...body];
};

const sumRows = (rows: readonly OutsideUsageRow[]) => ({
  input: rows.reduce((s, r) => s + r.input, 0),
  output: rows.reduce((s, r) => s + r.output, 0),
  cacheRead: rows.reduce((s, r) => s + r.cacheRead, 0),
  cacheWrite: rows.reduce((s, r) => s + r.cacheWrite, 0),
  costUsd: rows.reduce((s, r) => s + (r.costUsd ?? 0), 0),
});

async function scan(cachePath = ':memory:') {
  const failed: string[] = [];
  const rows = await scanOutsideUsage(
    {
      userHome: home,
      cachePath,
      cairnDirs: [join(home, 'custom-home')],
      since: AT - 86_400_000,
    },
    (tool) => failed.push(tool),
  );
  return { rows, failed };
}

function makeDevinDb(): { file: string; db: DatabaseSync } {
  const dir = join(home, '.local/share/devin/cli');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'sessions.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, model TEXT NOT NULL);
    CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  return { file, db };
}

const devinNode = (msgId: string, input: number, opts?: { gm?: string; iso?: string }) => ({
  message_id: msgId,
  role: 'assistant',
  metadata: {
    request_id: `req-${msgId}`,
    generation_model: opts?.gm ?? 'swe-2-flash-medium',
    created_at: opts?.iso ?? ISO,
    metrics: {
      input_tokens: input,
      output_tokens: 50,
      cache_read_tokens: 200,
      cache_creation_tokens: 20,
    },
  },
});

test('Devin dedupes repeated nodes by message id, falls back to generation_model and skips Cairn folders', async () => {
  const { file, db } = makeDevinDb();
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(
    's1',
    join(home, 'code/app'),
    'swe-2-1-xhigh',
  );
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run('s2', join(home, 'code/other'), '');
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(
    's3',
    join(home, 'custom-home/run'),
    'swe-2-max',
  );
  const insert = db.prepare('INSERT INTO message_nodes VALUES (?, ?, ?, ?)');
  const m1 = JSON.stringify(devinNode('m1', 100));
  insert.run(1, 's1', m1, Math.floor(AT / 1000));
  insert.run(2, 's1', m1, Math.floor(AT / 1000)); // duplicate node copy of same message
  insert.run(3, 's2', JSON.stringify(devinNode('m2', 200)), Math.floor(AT / 1000));
  insert.run(4, 's3', JSON.stringify(devinNode('m3', 999)), Math.floor(AT / 1000)); // Cairn-owned folder
  db.close();
  backdate(file);

  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  expect(rows.every((r) => r.tool === 'devin' && r.provider === 'devin')).toBe(true);
  expect(rows.map((r) => r.model).sort()).toEqual(['swe-2-1-xhigh', 'swe-2-flash-medium']);
  expect(sumRows(rows)).toMatchObject({ input: 300, output: 100, cacheRead: 400, cacheWrite: 40 });
  expect(new Set(rows.map((r) => r.originKey)).size).toBe(2);
});

test('Devin incremental rescan reads only new row_ids and never doubles earlier sessions', async () => {
  const cachePath = join(home, 'cache.sqlite');
  const { file, db } = makeDevinDb();
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(
    's1',
    join(home, 'code/app'),
    'swe-2-1-xhigh',
  );
  const insert = db.prepare('INSERT INTO message_nodes VALUES (?, ?, ?, ?)');
  insert.run(10, 's1', JSON.stringify(devinNode('m1', 100)), Math.floor(AT / 1000));
  db.close();
  backdate(file);

  const first = await scan(cachePath);
  expect(sumRows(first.rows.filter((r) => r.tool === 'devin'))).toMatchObject({ input: 100 });

  const reopened = new DatabaseSync(file);
  reopened
    .prepare('INSERT INTO message_nodes VALUES (?, ?, ?, ?)')
    .run(11, 's1', JSON.stringify(devinNode('m2', 40)), Math.floor(AT / 1000) + 60);
  reopened.close();
  backdate(file);

  const second = await scan(cachePath);
  expect(sumRows(second.rows.filter((r) => r.tool === 'devin'))).toMatchObject({
    input: 140,
    output: 100,
    cacheRead: 400,
    cacheWrite: 40,
  });
});

test('CodeBuddy reads providerData.usage once per message, splitting cached input out of inputTokens', async () => {
  const cbRow = (id: string, msgId: string, input: number, cached: number, out: number) => ({
    id,
    timestamp: AT + 5000,
    type: 'message',
    role: 'assistant',
    cwd: join(home, 'code/cb-proj'),
    providerData: {
      model: 'hy4-flash-free',
      messageId: msgId,
      conversationRequestId: 'turn-shared',
      usage: {
        requests: 1,
        inputTokens: input,
        outputTokens: out,
        totalTokens: input + out,
        inputTokensDetails: [{ cached_tokens: cached }],
        outputTokensDetails: [{ reasoning_tokens: 12 }],
      },
    },
  });
  putLines('.codebuddy/projects/p/sess-cb.jsonl', [
    cbRow('row1', 'msg-1', 1000, 400, 100),
    cbRow('row1', 'msg-1', 1000, 400, 100),
    cbRow('row2', 'msg-2', 2000, 500, 200),
  ]);
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  const cb = rows.filter((r) => r.tool === 'codebuddy');
  expect(cb.length).toBeGreaterThan(0);
  expect(cb.every((r) => r.provider === 'codebuddy' && r.model === 'hy4-flash-free')).toBe(true);
  expect(sumRows(cb)).toMatchObject({ input: 2100, output: 300, cacheRead: 900, cacheWrite: 0 });
  expect(cb.reduce((s, r) => s + (r.thinking ?? 0), 0)).toBe(24);
  expect(cb.every((r) => r.project === 'cb-proj')).toBe(true);
});

test('Grok reads turn_completed modelUsage, keeps reasoning inside output and converts 1e10 USD ticks', async () => {
  const sessDir = '.grok/sessions/%2FUsers%2Fxmon%2Fcode%2Fgrok-proj/sess-grok';
  mkdirSync(join(home, sessDir), { recursive: true });
  writeFileSync(
    join(home, sessDir, 'summary.json'),
    JSON.stringify({ info: { cwd: join(home, 'code/grok-proj') } }),
  );
  const line = (update: unknown) => ({
    timestamp: Math.floor(AT / 1000) + 10,
    method: '_x.ai/session/update',
    params: { sessionId: 'sess-grok', update },
    _meta: { eventId: 'evt-1', agentTimestampMs: AT + 10_000 },
  });
  putLines(`${sessDir}/updates.jsonl`, [
    line({ sessionUpdate: 'user_message_chunk', content: 'hi' }),
    line({
      sessionUpdate: 'turn_completed',
      prompt_id: 'turn-1',
      usage: {
        inputTokens: 1500,
        outputTokens: 300,
        totalTokens: 1800,
        cachedReadTokens: 500,
        cacheCreationTokens: 200,
        reasoningTokens: 120,
        costUsdTicks: 1_460_420_000,
        modelUsage: {
          'grok-4.7-build': {
            inputTokens: 1500,
            outputTokens: 300,
            cachedReadTokens: 500,
            cacheCreationTokens: 200,
            reasoningTokens: 120,
            costUsdTicks: 1_460_420_000,
          },
        },
      },
    }),
    // duplicate delivery of same completed turn prompt_id
    line({
      sessionUpdate: 'turn_completed',
      prompt_id: 'turn-1',
      usage: {
        inputTokens: 1500,
        outputTokens: 300,
        cachedReadTokens: 500,
        cacheCreationTokens: 200,
        costUsdTicks: 1_460_420_000,
        modelUsage: {
          'grok-4.7-build': {
            inputTokens: 1500,
            outputTokens: 300,
            cachedReadTokens: 500,
            cacheCreationTokens: 200,
          },
        },
      },
    }),
    line({
      sessionUpdate: 'turn_completed',
      prompt_id: 'turn-2',
      usage: {
        inputTokens: 1000,
        outputTokens: 100,
        cachedReadTokens: 0,
        cacheCreationTokens: 0,
        costUsdTicks: 5_000_000_000,
        costIsPartial: true,
        modelUsage: {
          'grok-4.7-build': {
            inputTokens: 1000,
            outputTokens: 100,
            cachedReadTokens: 0,
            cacheCreationTokens: 0,
          },
        },
      },
    }),
  ]);
  const { rows, failed } = await scan();
  expect(failed).toEqual([]);
  const grok = rows.filter((r) => r.tool === 'grok');
  expect(grok).toHaveLength(1); // same session/model/project/originKey folds into one row
  expect(grok[0]).toMatchObject({
    provider: 'grok',
    model: 'grok-4.7-build',
    project: 'grok-proj',
    input: 1800, // turn-1 (1500-500-200) + turn-2 (1000)
    output: 400, // reasoning 120 already inside turn-1 output, not added again
    cacheRead: 500,
    cacheWrite: 200,
  });
  // Only turn-1's complete cost is exact; turn-2 has costIsPartial so is never summed as exact USD.
  expect(sumRows(grok).costUsd).toBeCloseTo(0.146042, 6); // 1 USD = 1e10 ticks
  expect(grok.reduce((s, r) => s + (r.thinking ?? 0), 0)).toBe(120);
});

function insertAgyReply(
  db: DatabaseSync,
  rid: number,
  stepIdx: number,
  model: string,
  input: number,
) {
  const usage = [...num(2, input), ...num(3, 30), ...num(5, 50)];
  const reply = [...bytes(1, [...bytes(4, usage), ...bytes(19, model)]), ...bytes(2, [stepIdx])];
  db.prepare('INSERT INTO gen_metadata (rowid, data) VALUES (?, ?)').run(
    rid,
    Uint8Array.from(reply),
  );
  db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(
    stepIdx,
    Uint8Array.from(bytes(1, num(1, Math.floor(AT / 1000)))),
  );
}

function createAgySchema(db: DatabaseSync, cwd: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS gen_metadata (idx integer, data blob);
    CREATE TABLE IF NOT EXISTS steps (idx integer, metadata blob);
    CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id text, data blob)`);
  db.prepare('DELETE FROM trajectory_metadata_blob').run();
  db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
    'main',
    Uint8Array.from(bytes(1, bytes(1, `file://${cwd}`))),
  );
}

test('Antigravity ACP reports under its own tool id, separate from CLI, and reads uncheckpointed WAL rows', async () => {
  const cliDir = join(home, '.gemini/antigravity-cli/conversations');
  mkdirSync(cliDir, { recursive: true });
  const cliDb = new DatabaseSync(join(cliDir, 'cli-1.db'));
  createAgySchema(cliDb, join(home, 'code/agy'));
  insertAgyReply(cliDb, 1, 1, 'gemini-4-neon', 111);
  cliDb.close();
  backdate(join(cliDir, 'cli-1.db'));

  const acpDir = join(home, '.gemini/antigravity-acp/conversations');
  mkdirSync(acpDir, { recursive: true });
  const acpFile = join(acpDir, 'acp-1.db');
  const writer = new DatabaseSync(acpFile);
  writer.exec('PRAGMA journal_mode = WAL');
  createAgySchema(writer, join(home, 'code/agy'));
  const pin = new DatabaseSync(acpFile); // hold a read mark so WAL frames are not checkpointed away
  writer.exec('BEGIN');
  insertAgyReply(writer, 1, 1, 'gemini-4-pro', 222);
  writer.exec('COMMIT');
  backdate(acpFile);
  try {
    const { rows, failed } = await scan();
    expect(failed).toEqual([]);
    const cli = rows.filter((r) => r.tool === 'antigravity');
    const acp = rows.filter((r) => r.tool === 'antigravity-acp');
    expect(cli).toHaveLength(1);
    expect(acp).toHaveLength(1);
    expect(cli[0]?.input).toBe(111);
    expect(acp[0]).toMatchObject({
      provider: 'antigravity',
      model: 'gemini-4-pro',
      input: 222,
      output: 30,
      cacheRead: 50,
      project: 'agy',
    });
  } finally {
    pin.close();
    writer.close();
  }
});
