import type { OutsideUsageRow } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { storeOutsideUsage } from '../src/accounts/providers/outside-usage.js';
import { dailyUsage } from '../src/accounts/providers/usage-daily.js';
import { machine, outsideUsage, project } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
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
    cost: expect.any(Number),
  });
  expect(usage.machines.map((entry) => entry.name).sort()).toEqual(['MacBook', 'tw-dev']);
  expect(usage.projects.map((entry) => entry.name).sort()).toEqual(['Cairn', 'notes']);
  expect(usage.models.map((entry) => entry.key)).toEqual([
    'antigravity:gemini-4-neon',
    'claude:claude-opus-5-5',
  ]);
});

test('a newer report corrects a day downward or after offline backfill, and an older report cannot overwrite it', () => {
  const id = insertMachine(s, { name: 'tw-dev' });
  storeOutsideUsage(s.db, id, [row(), row({ project: 'site' })], NOW);
  storeOutsideUsage(s.db, id, [row({ output: 105 }), row({ project: 'site' })], NOW + 1_000);
  expect(read().days[0]?.outside).toBe(300);
  // Corrected downward on a fresh rescan.
  storeOutsideUsage(s.db, id, [row({ output: 40 })], NOW + 2_000);
  expect(read().days[0]?.outside).toBe(135);
  // An offline machine returning with an older snapshot cannot raise it back.
  storeOutsideUsage(s.db, id, [row(), row({ project: 'site' })], NOW + 1_000);
  expect(read().days[0]?.outside).toBe(135);
});

test('reports without a reportedAt timestamp keep the non-shrinking guard against legacy callers', () => {
  const id = insertMachine(s, { name: 'tw-dev' });
  storeOutsideUsage(s.db, id, [row(), row({ project: 'site' })]);
  storeOutsideUsage(s.db, id, [row({ output: 105 }), row({ project: 'site' })]);
  expect(read().days[0]?.outside).toBe(300);
  storeOutsideUsage(s.db, id, [row({ output: 105 })]);
  expect(read().days[0]?.outside).toBe(300);
  // A legacy report without timestamp also cannot overwrite a timestamped report.
  storeOutsideUsage(s.db, id, [row()], NOW);
  storeOutsideUsage(s.db, id, [row(), row({ project: 'site' })]);
  expect(read().days[0]?.outside).toBe(100);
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
  expect((await send({ rows: [row()], reportedAt: NOW })).status).toBe(200);
  expect(read().days[0]?.machines).toEqual({ [id]: 100 });
  expect((await send({ rows: [row({ input: 1 })], reportedAt: NOW + 10_000 })).status).toBe(200);
  expect(read().days[0]?.outside).toBe(91);
  expect((await send({ rows: [row({ input: 500 })], reportedAt: NOW - 10_000 })).status).toBe(200);
  expect(read().days[0]?.outside).toBe(91);
  expect(dailyUsage(s.db, 'other-team', { days: 30, tz: 'UTC', now: NOW }).days).toEqual([]);
  expect(s.db.select().from(machine).all()).toHaveLength(1);
});

test('same model id from Claude Code and Antigravity stays separate by source provider', () => {
  const id = insertMachine(s, { name: 'tw-dev' });
  storeOutsideUsage(s.db, id, [
    row({
      tool: 'claude',
      provider: 'claude',
      model: 'claude-opus-5-5',
      input: 300,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    }),
    row({
      tool: 'antigravity',
      provider: 'antigravity',
      model: 'claude-opus-5-5',
      input: 500,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    }),
    row({
      tool: 'opencode',
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      input: 200,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    }),
    row({
      tool: 'opencode',
      provider: 'opencode',
      model: 'hungerg-free',
      input: 100,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    }),
  ]);
  const usage = read();
  expect(usage.days[0]?.models).toEqual({
    'claude:claude-opus-5-5': 300,
    'antigravity:claude-opus-5-5': 500,
    'opencode-go:deepseek-v4.1-flash': 200,
    'opencode:hungerg-free': 100,
  });
  expect(usage.models).toEqual([
    { key: 'antigravity:claude-opus-5-5', name: 'claude-opus-5-5', provider: 'antigravity' },
    { key: 'claude:claude-opus-5-5', name: 'claude-opus-5-5', provider: 'claude' },
    {
      key: 'opencode-go:deepseek-v4.1-flash',
      name: 'deepseek-v4.1-flash',
      provider: 'opencode-go',
    },
    { key: 'opencode:hungerg-free', name: 'hungerg-free', provider: 'opencode' },
  ]);
});

test('legacy rows with empty provider fall back to tool and backfill on rescan', () => {
  const id = insertMachine(s, { name: 'tw-dev' });
  s.db
    .insert(outsideUsage)
    .values({
      machineId: id,
      tool: 'opencode',
      provider: '',
      date: '2026-12-19',
      model: 'deepseek-v4.1-flash',
      project: 'notes',
      input: 100,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    })
    .run();
  expect(read().models).toEqual([
    { key: 'opencode:deepseek-v4.1-flash', name: 'deepseek-v4.1-flash', provider: 'opencode' },
  ]);
  storeOutsideUsage(s.db, id, [
    row({
      tool: 'opencode',
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      input: 100,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    }),
  ]);
  expect(read().models).toEqual([
    {
      key: 'opencode-go:deepseek-v4.1-flash',
      name: 'deepseek-v4.1-flash',
      provider: 'opencode-go',
    },
  ]);
});

test('outside rows surface tool breakdown, thinking and cache TTL split, and combine exact cost-state USD with catalog estimates', () => {
  const id = insertMachine(s, { name: 'MacBook' });
  storeOutsideUsage(
    s.db,
    id,
    [
      row({
        tool: 'claude',
        input: 1000,
        output: 500,
        cacheRead: 2000,
        cacheWrite: 1000,
        costUsd: 1.25,
        thinking: 200,
        cacheWrite5m: 400,
        cacheWrite1h: 600,
      }),
      row({
        tool: 'opencode',
        provider: 'opencode-go',
        model: 'deepseek-v4.1-flash',
        project: 'site',
        input: 1_000_000,
        output: 1_000_000,
        cacheRead: 0,
        cacheWrite: 0,
      }),
    ],
    NOW,
  );
  const day = read().days[0];
  expect(day?.tools).toEqual({ claude: 4500, opencode: 2_000_000 });
  expect(day?.thinking).toBe(200);
  expect(day?.cacheWrite5m).toBe(400);
  expect(day?.cacheWrite1h).toBe(600);
  // Exact cost 1.25 plus opencode-go estimate ($0.15/M input, $0.6/M output) = 1.25 + 0.15 + 0.6.
  expect(day?.cost).toBeCloseTo(2.0, 6);
});

test('PR5 identical originKey on two machines is deduped keeping the larger machine, while distinct origins sum', () => {
  const a = insertMachine(s, { name: 'Mac mini' });
  const b = insertMachine(s, { name: 'MacBook' });
  const common = row({
    originKey: 'origin-shared-1',
    input: 100,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
  storeOutsideUsage(s.db, a, [common], NOW);
  storeOutsideUsage(s.db, b, [{ ...common, input: 150 }], NOW + 1_000);
  storeOutsideUsage(
    s.db,
    a,
    [
      common,
      row({
        originKey: 'origin-only-a',
        model: 'gpt-5-codex',
        input: 40,
        cacheRead: 0,
        output: 0,
        cacheWrite: 0,
      }),
    ],
    NOW + 2_000,
  );
  const day = read().days.find((d) => d.date === '2026-12-19');
  // Larger machine B's 150 for shared origin, plus A's 40 for origin-only-a = 190 (not 150+100+40=290).
  expect(day?.outside).toBe(190);
  expect(day?.machines).toEqual({ [b]: 150, [a]: 40 });
});

test('PR5 hour buckets fold into the query timezone local day even outside the host-day SQL window', () => {
  const id = insertMachine(s, { name: 'Mac mini' });
  // 2026-12-19T11:00Z is 2026-12-20 01:00 in UTC+14 (Pacific/Kiritimati).
  const hourMs = Date.parse('2026-12-19T11:30:00Z');
  storeOutsideUsage(
    s.db,
    id,
    [
      row({
        date: '2026-12-19',
        originKey: 'tz-origin-1',
        input: 1000,
        output: 500,
        cacheRead: 0,
        cacheWrite: 0,
        hours: {
          [String(Date.parse('2026-12-19T11:00:00Z'))]: {
            input: 1000,
            output: 500,
            cacheRead: 0,
            cacheWrite: 0,
          },
        },
      }),
    ],
    NOW,
  );
  expect(hourMs).toBeGreaterThan(0);
  // Window covering local 2026-12-20..21 only: host date 2026-12-19 is outside shown range.
  const kiritimati = dailyUsage(s.db, s.team.id, {
    days: 2,
    tz: 'Pacific/Kiritimati',
    now: Date.parse('2026-12-20T12:00:00Z'),
  });
  expect(kiritimati.days.map((d) => d.date)).toEqual(['2026-12-20']);
  expect(kiritimati.days[0]?.outside).toBe(1500);
  expect(kiritimati.days[0]?.input).toBe(1000);
  // UTC query folds the same hour into 2026-12-19.
  const utc = dailyUsage(s.db, s.team.id, {
    days: 3,
    tz: 'UTC',
    now: Date.parse('2026-12-20T12:00:00Z'),
  });
  expect(utc.days.find((d) => d.date === '2026-12-19')?.outside).toBe(1500);
});
