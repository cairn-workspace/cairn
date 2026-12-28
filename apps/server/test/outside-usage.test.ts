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
    models: { 'claude:claude-opus-5-5': 100, 'antigravity:gemini-4-neon': 100 },
    projects: { p1: 100, 'folder:notes': 100 },
    machines: { [linux]: 100, [laptop]: 100 },
    cost: null,
  });
  expect(usage.machines.map((entry) => entry.name).sort()).toEqual(['MacBook', 'tw-dev']);
  expect(usage.projects.map((entry) => entry.name).sort()).toEqual(['Cairn', 'notes']);
  expect(usage.models).toEqual([
    { key: 'antigravity:gemini-4-neon', name: 'gemini-4-neon', provider: 'antigravity' },
    { key: 'claude:claude-opus-5-5', name: 'claude-opus-5-5', provider: 'claude-code' },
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

test('same model id from Claude Code and Antigravity stays distinct and attributes to source provider even when Antigravity advertises it', () => {
  const host = insertMachine(s, {
    name: 'tw-dev',
    capabilities: {
      antigravity: {
        models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
      },
    } as never,
  });
  storeOutsideUsage(s.db, host, [
    row({ tool: 'claude', provider: 'claude', model: 'claude-opus-5-5', output: 5 }),
    row({ tool: 'antigravity', provider: 'antigravity', model: 'claude-opus-5-5', output: 105 }),
    row({ tool: 'opencode', provider: 'opencode-go', model: 'deepseek-v4.1-flash', output: 205 }),
    row({ tool: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash', output: 55 }),
  ]);

  const usage = read();
  expect(usage.days).toHaveLength(1);
  expect(usage.days[0]?.models).toEqual({
    'claude:claude-opus-5-5': 100,
    'antigravity:claude-opus-5-5': 200,
    'opencode-go:deepseek-v4.1-flash': 300,
    'opencode:deepseek-v4.1-flash': 150,
  });
  expect(usage.models).toEqual([
    { key: 'antigravity:claude-opus-5-5', name: 'Claude Opus 5.5', provider: 'antigravity' },
    { key: 'claude:claude-opus-5-5', name: 'claude-opus-5-5', provider: 'claude-code' },
    {
      key: 'opencode-go:deepseek-v4.1-flash',
      name: 'deepseek-v4.1-flash',
      provider: 'opencode-go',
    },
    { key: 'opencode:deepseek-v4.1-flash', name: 'deepseek-v4.1-flash', provider: 'opencode' },
  ]);
});

test('legacy rows without provider fall back to tool and backfill on equal-total rescan', () => {
  const host = insertMachine(s, { name: 'tw-dev' });
  storeOutsideUsage(s.db, host, [
    row({ tool: 'opencode', model: 'deepseek-v4.1-flash', output: 5 }),
  ]);
  expect(read().days[0]?.models).toEqual({ 'opencode:deepseek-v4.1-flash': 100 });
  expect(read().models).toEqual([
    { key: 'opencode:deepseek-v4.1-flash', name: 'deepseek-v4.1-flash', provider: 'opencode' },
  ]);

  storeOutsideUsage(s.db, host, [
    row({ tool: 'opencode', provider: 'opencode-go', model: 'deepseek-v4.1-flash', output: 5 }),
  ]);
  expect(read().days[0]?.models).toEqual({ 'opencode-go:deepseek-v4.1-flash': 100 });
  expect(read().models).toEqual([
    {
      key: 'opencode-go:deepseek-v4.1-flash',
      name: 'deepseek-v4.1-flash',
      provider: 'opencode-go',
    },
  ]);
});
