import { chiefDigestThreadId } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  build,
  chiefThread,
  chiefTurnUsage,
  provider as providerTable,
  todo,
  tokenUsage,
} from '../src/db/schema.js';
import { dailyUsage } from '../src/services/providers/usage-daily.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

const SG = 'Asia/Singapore';
const at = (iso: string) => Date.parse(iso);
const NOW = at('2026-11-16T10:00:00+08:00');
const YESTERDAY = at('2026-11-15T10:00:00+08:00');

interface Tokens {
  model: string;
  input: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

const u = (model: string, input: number): Tokens => ({ model, input });

let turnSeq = 0;

function addTokens(buildId: string, u: Tokens): void {
  const prior = H.s.db
    .select()
    .from(tokenUsage)
    .where(and(eq(tokenUsage.buildId, buildId), eq(tokenUsage.model, u.model)))
    .get();
  const next = {
    input: (prior?.input ?? 0) + u.input,
    output: (prior?.output ?? 0) + (u.output ?? 0),
    cacheRead: (prior?.cacheRead ?? 0) + (u.cacheRead ?? 0),
    cacheWrite: (prior?.cacheWrite ?? 0) + (u.cacheWrite ?? 0),
  };
  H.s.db
    .insert(tokenUsage)
    .values({ buildId, model: u.model, ...next })
    .onConflictDoUpdate({
      target: [tokenUsage.buildId, tokenUsage.model, tokenUsage.accountId],
      set: next,
    })
    .run();
}

// Mirrors `recordStepUsage` without the dropped step tables: every reported
// token lands in `token_usage`, and a Coordinator turn is also mirrored into
// `chief_turn_usage` (the per-turn ledger `dailyUsage` treats as authoritative).
function reportChiefTurn(threadId: string, reportedAt: number, usage: Tokens[]): void {
  for (const entry of usage) {
    addTokens(threadId, entry);
    H.s.db
      .insert(chiefTurnUsage)
      .values({
        stepId: `turn-${turnSeq++}`,
        threadId,
        model: entry.model,
        input: entry.input,
        output: entry.output ?? 0,
        cacheRead: entry.cacheRead ?? 0,
        cacheWrite: entry.cacheWrite ?? 0,
        createdAt: reportedAt,
        firstReportAt: reportedAt,
      })
      .run();
  }
}

function addBuild(id: string, createdAt: number) {
  H.s.db
    .insert(todo)
    .values({
      id: `todo-${id}`,
      teamId: H.teamId,
      projectId: H.projectId,
      title: 't',
      phase: 'building',
      phaseAt: createdAt,
      seqNum: Math.floor(Math.random() * 1e6),
      latestBuildId: id,
    })
    .run();
  H.s.db
    .insert(build)
    .values({
      id,
      todoId: `todo-${id}`,
      withPlan: false,
      prevPhase: 'todo',
      triggerSource: 'user',
      createdAt,
    })
    .run();
}

function addChiefThread(id: string, createdAt: number, projectId: string | null = null) {
  H.s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId: H.chiefId,
      userId: H.userId,
      teamId: H.teamId,
      projectId,
      title: 't',
      createdAt,
      updatedAt: createdAt,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: createdAt,
      toolDefHashes: {},
      toolResultHashes: {},
    })
    .run();
}

const daily = (days: number, tz = SG, now = NOW) =>
  dailyUsage(H.s.db, H.teamId, { days, tz, now }).days.map(({ date, coordinator, tasks }) => ({
    date,
    coordinator,
    tasks,
  }));

describe('dailyUsage groups tokens by local calendar day', () => {
  test('a midnight DST start keeps the previous evening out of the first day', () => {
    const tz = 'America/Havana';
    reportChiefTurn(H.threadId, at('2026-03-08T04:30:00Z'), [u('m', 7)]);
    reportChiefTurn(H.threadId, at('2026-03-08T05:30:00Z'), [u('m', 11)]);
    expect(daily(1, tz, at('2026-03-08T16:00:00Z'))).toEqual([
      { date: '2026-03-08', coordinator: 11, tasks: 0 },
    ]);
    expect(daily(2, tz, at('2026-03-08T16:00:00Z')).map((d) => d.date)).toEqual([
      '2026-03-07',
      '2026-03-08',
    ]);
  });

  test('rows on both sides of local midnight land on their own days in a half-hour zone', () => {
    const tz = 'America/St_Johns';
    reportChiefTurn(H.threadId, at('2026-11-15T23:50:00-03:30'), [u('m', 3)]);
    reportChiefTurn(H.threadId, at('2026-11-16T00:10:00-03:30'), [u('m', 5)]);
    expect(daily(3, tz, at('2026-11-16T12:00:00-03:30'))).toEqual([
      { date: '2026-11-15', coordinator: 3, tasks: 0 },
      { date: '2026-11-16', coordinator: 5, tasks: 0 },
    ]);
  });

  test('legacy non-Pi and digest usage lands on its thread creation day, once', () => {
    const digest = chiefDigestThreadId(H.chiefId);
    addChiefThread(digest, at('2026-11-10T09:00:00+08:00'));
    H.s.db
      .update(chiefThread)
      .set({ createdAt: at('2026-11-12T09:00:00+08:00') })
      .where(eq(chiefThread.id, H.threadId))
      .run();
    reportChiefTurn(H.threadId, at('2026-11-14T09:00:00+08:00'), [u('m', 70)]);
    addTokens(H.threadId, u('m', 20));
    addTokens(digest, u('m', 5));
    reportChiefTurn(H.threadId, NOW, [u('m', 8)]);
    expect(daily(30)).toEqual([
      { date: '2026-11-10', coordinator: 5, tasks: 0 },
      { date: '2026-11-12', coordinator: 20, tasks: 0 },
      { date: '2026-11-14', coordinator: 70, tasks: 0 },
      { date: '2026-11-16', coordinator: 8, tasks: 0 },
    ]);
  });

  test('task usage lands on its build creation day', () => {
    addBuild('build-1', at('2026-11-14T09:00:00+08:00'));
    addTokens('build-1', u('m', 300));
    addTokens('build-1', u('m', 50));
    expect(daily(7)).toEqual([{ date: '2026-11-14', coordinator: 0, tasks: 350 }]);
  });

  test('a day splits by model, project, task and token type, priced only when every model has rates', () => {
    H.s.db
      .insert(providerTable)
      .values({
        id: 'prov-usage',
        teamId: H.teamId,
        providerId: 'gw',
        label: 'Gateway',
        baseUrl: 'http://127.0.0.1:9/v1',
        api: 'openai-completions',
        compat: {},
        models: [
          {
            id: 'big',
            name: 'Big Model',
            cost: { input: 2, output: 10, cacheRead: 1, cacheWrite: 0 },
          },
        ],
        createdBy: 'u',
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
    addBuild('build-1', NOW);
    addTokens('build-1', {
      model: 'gw/big',
      input: 1e6,
      output: 1e5,
      cacheRead: 3e6,
      cacheWrite: 0,
    });
    reportChiefTurn(H.threadId, NOW, [{ model: 'gw/big', input: 2e5, cacheWrite: 5e4 }]);
    reportChiefTurn(H.threadId, YESTERDAY, [u('claude-code/claude-haiku-5-5', 700)]);
    const usage = dailyUsage(H.s.db, H.teamId, { days: 7, tz: SG, now: NOW });
    expect(usage.days).toEqual([
      {
        date: '2026-11-15',
        coordinator: 700,
        tasks: 0,
        outside: 0,
        input: 700,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        models: { 'claude-code/claude-haiku-5-5': 700 },
        projects: {},
        machines: {},
        todos: [],
        cost: null,
      },
      {
        date: '2026-11-16',
        coordinator: 250_000,
        tasks: 4_100_000,
        outside: 0,
        input: 1_200_000,
        output: 100_000,
        cacheRead: 3_000_000,
        cacheWrite: 50_000,
        models: { 'gw/big': 4_350_000 },
        projects: { [H.projectId]: 4_100_000 },
        machines: {},
        todos: ['todo-build-1'],
        cost: 2.4 + 1 + 3,
      },
    ]);
    expect(usage.models).toEqual([
      { key: 'claude-code/claude-haiku-5-5', name: 'claude-haiku-5-5', provider: 'Claude Code' },
      { key: 'gw/big', name: 'Big Model', provider: 'Gateway' },
    ]);
    expect(usage.projects).toEqual([{ id: H.projectId, name: 'demo' }]);
  });

  test('another team sees nothing', () => {
    reportChiefTurn(H.threadId, NOW, [u('m', 100)]);
    expect(dailyUsage(H.s.db, 'team-other', { days: 7, tz: SG, now: NOW }).days).toEqual([]);
  });

  test('project-channel Coordinator usage is attributed to its project in daily usage', () => {
    const channelId = 'chief-project-usage';
    addChiefThread(channelId, NOW, H.projectId);
    reportChiefTurn(channelId, NOW, [u('claude-code/claude-opus-5-5', 4_200)]);
    const usage = dailyUsage(H.s.db, H.teamId, { days: 7, tz: SG, now: NOW });
    expect(usage.days).toEqual([
      expect.objectContaining({
        date: '2026-11-16',
        coordinator: 4_200,
        tasks: 0,
        projects: { [H.projectId]: 4_200 },
      }),
    ]);
    expect(usage.projects).toEqual([{ id: H.projectId, name: 'demo' }]);
  });

  test('preserves priced model cost on a day that also uses an unpriced model', () => {
    H.s.db
      .insert(providerTable)
      .values({
        id: 'prov-gw-mix',
        teamId: H.teamId,
        providerId: 'gw',
        label: 'Gateway',
        baseUrl: 'http://127.0.0.1:9/v1',
        api: 'openai-completions',
        compat: {},
        models: [
          {
            id: 'big',
            name: 'Big Model',
            cost: { input: 2, output: 10, cacheRead: 1, cacheWrite: 0 },
          },
        ],
        createdBy: 'u',
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
    reportChiefTurn(H.threadId, NOW, [
      { model: 'gw/big', input: 500_000, output: 100_000 },
      u('gemini-4-hydrogen', 1_200_000),
    ]);
    const usage = dailyUsage(H.s.db, H.teamId, { days: 7, tz: SG, now: NOW });
    expect(usage.days).toHaveLength(1);
    expect(usage.days[0]?.cost).toBeCloseTo(2);
  });
});

describe('GET /api/teams/:id/usage/daily', () => {
  const url = (q: string, team = H.teamId) => `/api/teams/${team}/usage/daily${q}`;

  test('returns the days and rejects a bad time zone, an out-of-range window and another team', async () => {
    const now = at('2026-11-16T10:00:00+08:00');
    vi.setSystemTime(now);
    reportChiefTurn(H.threadId, now, [u('m', 12)]);
    const ok = await req(H.s.app, 'GET', url('?days=7&tz=Asia/Singapore'));
    expect(ok.status).toBe(200);
    expect(
      ((await ok.json()) as { days: { coordinator: number }[] }).days.at(-1)?.coordinator,
    ).toBe(12);
    expect((await req(H.s.app, 'GET', url('?days=7&tz=Mars/Base'))).status).toBe(400);
    expect((await req(H.s.app, 'GET', url('?days=0&tz=UTC'))).status).toBe(400);
    expect((await req(H.s.app, 'GET', url('?days=372&tz=UTC'))).status).toBe(400);
    expect((await req(H.s.app, 'GET', url('?days=7&tz=UTC', 'team-other'))).status).toBe(404);
    const defaults = await req(H.s.app, 'GET', url(''));
    expect(defaults.status).toBe(200);
    const defaultDays = ((await defaults.json()) as { days: { coordinator: number }[] }).days;
    expect(defaultDays.at(-1)?.coordinator).toBe(12);
  });
});
