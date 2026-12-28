import type { OutsideUsageRow } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { machine, project } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { storeOutsideUsage } from '../src/services/providers/outside-usage.js';
import { dailyUsage } from '../src/services/providers/usage-daily.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const NOW = Date.parse('2026-12-20T10:00:00Z');
let s: TestServer;
beforeEach(() => {
  s = bootServer();
});
afterEach(() => {
  s.dispose();
});

const row = (over: Partial<OutsideUsageRow> = {}): OutsideUsageRow => ({
  tool: 'claude',
  date: '2026-12-19',
  model: 'claude-opus-5-5',
  project: 'notes',
  input: 10,
  output: 5,
  cacheRead: 80,
  cacheWrite: 5,
  ...over,
});
const read = () => dailyUsage(s.db, s.team.id, { days: 30, tz: 'UTC', now: NOW });

test('usage two machines had outside Cairn joins the day, split by machine, model and project', () => {
  s.db
    .insert(project)
    .values({ id: 'p1', teamId: s.team.id, name: 'Cairn', slug: 'cairn' } as never)
    .run();
  const linux = insertMachine(s, { name: 'tw-dev' });
  const laptop = insertMachine(s, { name: 'MacBook' });
  storeOutsideUsage(s.db, linux, [row({ project: 'cairn' }), row({ date: '2025-01-01' })]);
  storeOutsideUsage(s.db, laptop, [row({ tool: 'antigravity', model: 'gemini-4-neon' })]);

  const usage = read();
  expect(usage.days).toHaveLength(1);
  expect(usage.days[0]).toMatchObject({
    date: '2026-12-19',
    coordinator: 0,
    tasks: 0,
    outside: 200,
    input: 20,
    cacheRead: 160,
    models: { 'antigravity/gemini-4-neon': 100, 'claude-code/claude-opus-5-5': 100 },
    projects: { p1: 100, 'folder:notes': 100 },
    machines: { [linux]: 100, [laptop]: 100 },
    cost: null,
  });
  expect(usage.machines.map((entry) => entry.name).sort()).toEqual(['MacBook', 'tw-dev']);
  expect(usage.projects.map((entry) => entry.name).sort()).toEqual(['Cairn', 'notes']);
  expect(usage.models).toEqual([
    { key: 'antigravity/gemini-4-neon', name: 'gemini-4-neon', provider: 'Antigravity' },
    { key: 'claude-code/claude-opus-5-5', name: 'claude-opus-5-5', provider: 'Claude Code' },
  ]);
});

test('a later report replaces the day, but one that lost pruned logs does not shrink it', () => {
  const id = insertMachine(s, { name: 'tw-dev' });
  storeOutsideUsage(s.db, id, [row(), row({ project: 'site' })]);
  storeOutsideUsage(s.db, id, [row({ output: 105 }), row({ project: 'site' })]);
  expect(read().days[0]?.outside).toBe(300);
  storeOutsideUsage(s.db, id, [row({ output: 105 })]);
  expect(read().days[0]?.outside).toBe(300);
});

test('the runner route stores its own machine rows, and another team does not see them', async () => {
  const id = insertMachine(s, { name: 'tw-dev' });
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex('tok-1') })
    .where(eq(machine.id, id))
    .run();
  const send = (body: unknown) =>
    s.app.request('/api/machine/outside-usage', {
      method: 'POST',
      headers: { authorization: 'Bearer tok-1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  expect((await send({ rows: [row({ date: 'yesterday' })] })).status).toBe(400);
  expect((await send({ rows: [row()] })).status).toBe(200);
  expect(read().days[0]?.machines).toEqual({ [id]: 100 });
  expect(dailyUsage(s.db, 'other-team', { days: 30, tz: 'UTC', now: NOW }).days).toEqual([]);
  expect(s.db.select().from(machine).all()).toHaveLength(1);
});

test('outside rows keep the provider that served them apart even for the same model', () => {
  const id = insertMachine(s, { name: 'tw-dev' });
  storeOutsideUsage(s.db, id, [
    row({ tool: 'opencode', provider: 'opencode-go', model: 'deepseek-v4.1-flash' }),
    row({ tool: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash' }),
    row({ tool: 'codex', model: 'gpt-6.1-sol', output: 10 }),
  ]);
  const usage = read();
  expect(usage.days[0]?.models).toEqual({
    'codex/gpt-6.1-sol': 105,
    'opencode-go/deepseek-v4.1-flash': 100,
    'opencode/deepseek-v4.1-flash': 100,
  });
  expect(usage.models).toEqual([
    { key: 'codex/gpt-6.1-sol', name: 'gpt-6.1-sol', provider: 'Codex' },
    {
      key: 'opencode-go/deepseek-v4.1-flash',
      name: 'deepseek-v4.1-flash',
      provider: 'OpenCode Go',
    },
    {
      key: 'opencode/deepseek-v4.1-flash',
      name: 'deepseek-v4.1-flash',
      provider: 'OpenCode',
    },
  ]);
});
