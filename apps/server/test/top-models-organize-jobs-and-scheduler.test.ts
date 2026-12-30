import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SSE_EVENT_TYPES, type TopModelsOrganizeEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getActiveTopModelsOrganizeJob,
  getTopModelsOrganizeJob,
  startTopModelsOrganizeJob,
} from '../src/accounts/providers/top-models-organize-jobs.js';
import {
  runTopModelsAutoOrganizeTick,
  startTopModelsOrganizeScheduler,
} from '../src/accounts/providers/top-models-organize-scheduler.js';
import { computeTeamOrganizeContext } from '../src/accounts/providers/top-models-organizer.js';
import type { Db } from '../src/db/client.js';
import { machine, routingRule, teamTopModels } from '../src/db/schema.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitForSettled(db: Db, teamId: string) {
  return vi.waitFor(() => {
    const job = getTopModelsOrganizeJob(db, teamId);
    if (!job) throw new Error('expected job');
    expect(job.status).not.toBe('running');
    return job;
  });
}

function makeTestEnv() {
  const dataDir = mkdtempSync(join(tmpdir(), 'cairn-org-jobs-'));
  const s = bootServer({ dataDir });
  disposables.push(() => {
    s.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const now = Date.now();
  s.db.delete(routingRule).run();
  s.db
    .insert(routingRule)
    .values({
      id: 'rule-coord-org-jobs',
      teamId: s.team.id,
      use: 'coordinator',
      provider: 'antigravity',
      modelId: 'gemini-pro-orchestrator-neon',
      thinkingLevel: null,
      createdAt: now,
      updatedAt: now,
    } as never)
    .run();
  s.db
    .insert(machine)
    .values({
      id: 'mach-org-jobs',
      teamId: s.team.id,
      name: 'Mac Studio',
      kind: 'local' as const,
      tokenHash: 'hash-org-jobs',
      online: true,
      acceptsAutoDispatch: true,
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: 6,
        runtimes: [
          {
            runtime: 'antigravity',
            installState: 'available',
            version: '1.0.0',
            installable: true,
            authState: 'logged_in',
            models: [
              { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', default: true },
              { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
            ],
            probedAt: now,
          },
        ],
        antigravity: {
          installed: true,
          version: '1.0.0',
          authenticated: true,
          models: [
            { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', default: true },
            { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
          ],
        },
        accounts: {
          antigravity: {
            activeAccountId: 'ag-1',
            accounts: [
              {
                id: 'ag-1',
                label: 'Pro',
                state: 'signed-in',
                paused: false,
                usage: {
                  updatedAt: now,
                  windows: [
                    {
                      name: 'Gemini 5h',
                      id: 'gemini-5h',
                      usedPercent: 20,
                      resetsAt: new Date(now + 2 * 3600_000).toISOString(),
                      scope: { kind: 'models', name: 'Gemini models' },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
      lastSeenAt: now,
      createdAt: now,
    } as never)
    .run();
  const published: Array<{ teamId: string; event: unknown }> = [];
  const hub = {
    publish(teamId: string, build: () => unknown) {
      published.push({ teamId, event: build() });
    },
  };
  return { s, dataDir, now, published, hub };
}

const VALID_JSON = JSON.stringify({
  models: [
    {
      provider: 'antigravity',
      modelId: 'gemini-pro-orchestrator-neon',
      displayName: 'Orchestrator (Neon)',
      roleNote: 'Deep reasoning and orchestration',
    },
  ],
});

describe('top-models-organize-jobs behavioral contracts', () => {
  it('deduplicates concurrent jobs, forwards locale and skipIfUnchanged, and controls reconcile events', async () => {
    const { s, dataDir, now, published, hub } = makeTestEnv();
    const deferred = createDeferred<{ text: string; accountId: string } | null>();
    const prompts: string[] = [];

    const first = startTopModelsOrganizeJob(
      {
        db: s.db,
        dataDir,
        hub,
        now: () => now,
        oarOneShot: async (req) => {
          prompts.push(req.prompt);
          return deferred.promise;
        },
      },
      { teamId: s.team.id, locale: 'en-US', trigger: 'manual' },
    );

    expect(first.reused).toBe(false);
    expect(first.job.status).toBe('running');
    expect(getActiveTopModelsOrganizeJob(s.db, s.team.id)?.jobId).toBe(first.job.jobId);
    expect(published).toHaveLength(1);
    expect((published[0]?.event as TopModelsOrganizeEvent | undefined)?.type).toBe(
      SSE_EVENT_TYPES.topModelsOrganize,
    );
    expect(published.some((p) => (p.event as { type?: string }).type === 'reconcile')).toBe(false);

    const second = startTopModelsOrganizeJob(
      { db: s.db, dataDir, hub, now: () => now, oarOneShot: async () => null },
      { teamId: s.team.id, trigger: 'manual' },
    );
    expect(second.reused).toBe(true);
    expect(second.job.jobId).toBe(first.job.jobId);

    deferred.resolve({ text: VALID_JSON, accountId: 'ag-1' });
    const settled = await waitForSettled(s.db, s.team.id);
    expect(settled.status).toBe('completed');
    expect(settled.skippedUnchanged).toBeUndefined();
    expect(getActiveTopModelsOrganizeJob(s.db, s.team.id)).toBeNull();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('en-US');
    expect(prompts[0]).toContain('80 characters');
    expect(
      published.filter((p) => (p.event as { type?: string }).type === 'reconcile'),
    ).toHaveLength(1);

    published.length = 0;
    const oneShotAfterUnchanged = vi.fn(async () => ({ text: VALID_JSON, accountId: 'ag-1' }));
    const third = startTopModelsOrganizeJob(
      { db: s.db, dataDir, hub, now: () => now + 1000, oarOneShot: oneShotAfterUnchanged },
      { teamId: s.team.id, locale: 'en-US', trigger: 'periodic', skipIfUnchanged: true },
    );
    expect(third.reused).toBe(false);
    const settledSkipped = await waitForSettled(s.db, s.team.id);
    expect(settledSkipped.status).toBe('completed');
    expect(settledSkipped.skippedUnchanged).toBe(true);
    expect(oneShotAfterUnchanged).not.toHaveBeenCalled();
    expect(published.some((p) => (p.event as { type?: string }).type === 'reconcile')).toBe(false);
  });

  it('publishes failed status without reconcile when organizer returns error or throws unexpectedly', async () => {
    const { s, dataDir, now, published, hub } = makeTestEnv();
    startTopModelsOrganizeJob(
      { db: s.db, dataDir, hub, now: () => now, oarOneShot: async () => null },
      { teamId: s.team.id, trigger: 'manual' },
    );
    const failedReturn = await waitForSettled(s.db, s.team.id);
    expect(failedReturn.status).toBe('failed');
    expect(published.some((p) => (p.event as { type?: string }).type === 'reconcile')).toBe(false);

    published.length = 0;
    let nowCalls = 0;
    startTopModelsOrganizeJob(
      {
        db: s.db,
        dataDir,
        hub,
        now: () => {
          nowCalls += 1;
          if (nowCalls === 2) throw new Error('boom-unexpected-organizer-throw');
          return now + 5000;
        },
        oarOneShot: async () => ({ text: VALID_JSON, accountId: 'ag-1' }),
      },
      { teamId: s.team.id, trigger: 'manual' },
    );
    const failedThrow = await waitForSettled(s.db, s.team.id);
    expect(failedThrow.status).toBe('failed');
    expect(failedThrow.code).toBe('failed');
    expect(failedThrow.error).toContain('boom-unexpected-organizer-throw');
    expect(published.some((p) => (p.event as { type?: string }).type === 'reconcile')).toBe(false);
  });
});

describe('top-models-organize-scheduler behavioral contracts', () => {
  it('skips teams organized within interval and forwards resolveOarOneShot and skipIfUnchanged when due', async () => {
    const { s, dataDir, now, hub } = makeTestEnv();
    const hourMs = 60 * 60 * 1000;
    s.db
      .insert(teamTopModels)
      .values({
        teamId: s.team.id,
        models: '[]',
        updatedAt: now - 2 * hourMs,
        autoOrganize: true,
        autoOrganizeIntervalHours: 24,
        lastOrganizedAt: now - 2 * hourMs,
        lastInputFingerprint: null,
      })
      .run();

    expect(
      runTopModelsAutoOrganizeTick({
        db: s.db,
        dataDir,
        hub,
        now: () => now,
        resolveOarOneShot: () => async () => ({ text: VALID_JSON, accountId: 'ag-1' }),
      }),
    ).toEqual([]);

    s.db
      .update(teamTopModels)
      .set({ lastOrganizedAt: now - 25 * hourMs })
      .where(eq(teamTopModels.teamId, s.team.id))
      .run();

    const resolvedOneShot = vi.fn(async () => ({ text: VALID_JSON, accountId: 'ag-1' }));
    expect(
      runTopModelsAutoOrganizeTick({
        db: s.db,
        dataDir,
        hub,
        now: () => now,
        resolveOarOneShot: () => resolvedOneShot,
      }),
    ).toEqual([s.team.id]);

    const settledDue = await waitForSettled(s.db, s.team.id);
    expect(settledDue.status).toBe('completed');
    expect(settledDue.trigger).toBe('periodic');
    expect(resolvedOneShot).toHaveBeenCalledTimes(1);

    const nextNow = now + 50 * hourMs;
    const ctx = computeTeamOrganizeContext({ db: s.db, dataDir }, s.team.id, 'zh-CN', nextNow);
    s.db
      .update(teamTopModels)
      .set({ lastOrganizedAt: now, lastInputFingerprint: 'stale-fp-before-tick' })
      .where(eq(teamTopModels.teamId, s.team.id))
      .run();

    const oneShotIfNotSkipped = vi.fn(async () => ({ text: VALID_JSON, accountId: 'ag-1' }));
    expect(
      runTopModelsAutoOrganizeTick({
        db: s.db,
        dataDir,
        hub,
        now: () => nextNow,
        resolveOarOneShot: () => {
          s.db
            .update(teamTopModels)
            .set({ lastInputFingerprint: ctx.fingerprint })
            .where(eq(teamTopModels.teamId, s.team.id))
            .run();
          return oneShotIfNotSkipped;
        },
      }),
    ).toEqual([s.team.id]);

    const settledSkipCheck = await waitForSettled(s.db, s.team.id);
    expect(settledSkipCheck.status).toBe('completed');
    expect(settledSkipCheck.skippedUnchanged).toBe(true);
    expect(oneShotIfNotSkipped).not.toHaveBeenCalled();

    const handle = startTopModelsOrganizeScheduler({
      db: s.db,
      dataDir,
      hub,
      tickMs: 60_000,
      now: () => nextNow,
    });
    handle.stop();
  });
});
