import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { getModelRouting } from '../src/services/providers/model-routing.js';
import { getModelSources } from '../src/services/providers/providers.js';
import { listLiveModelCatalog } from '../src/services/providers/top-models.js';
import { advanceMergeQueues } from '../src/services/tasks/task-ship.js';
import { bootServer, insertMachine } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';
import { board, CLEAN_A } from './task-merge-harness.js';

const INTERNAL_JARGON =
  /\b(parked_offline|warm_idle|live_steer|followup_resume|rate_limited|waiting_approval|waiting_question|needs_attention|disposed|opening|stopping|queued|queue|waiting_merge)\b/i;

describe('dead shipping lock recovery, stop_task guidance, and exhausted-runner catalog filtering', () => {
  test('archived or dead shipping sessions self-heal on advanceMergeQueues and unblock queued merges', async () => {
    const t = await board({ repoKind: 'local' });
    await t.seedTask('note', 2);
    await t.seedTask('chip', 3);

    const from = t.sent.length;
    expect((await t.pressMerge('box')).status).toBe(202);
    await t.answerTestMerge(CLEAN_A, from, 'box');
    await expect.poll(() => t.frameAt(2, 'box')?.clientMessageId).toMatch(/^ship-/);

    expect((await t.pressMerge('note')).status).toBe(202);
    expect(t.task('note').ship).toMatchObject({ state: 'queued', target: 'main', ahead: 1 });

    t.srv.db
      .update(todo)
      .set({ phase: 'stopped', archivedAt: nowMs() })
      .where(eq(todo.id, 'todo_box'))
      .run();
    t.srv.db
      .update(session)
      .set({ status: 'needs_attention' })
      .where(eq(session.id, 'sess_box'))
      .run();

    expect(t.task('note').ship).toMatchObject({ state: 'queued', target: 'main' });
    expect(t.task('note').ship?.ahead ?? 0).toBe(0);

    const beforeAdvance = t.sent.length;
    advanceMergeQueues(oarWorkerDispatchOf(t.srv.ctx));
    expect(t.sessionRow('box')?.ship?.state).toBe('failed');

    await t.answerTestMerge(CLEAN_A, beforeAdvance, 'note');
    await expect.poll(() => t.frameAt(2, 'note')?.clientMessageId).toMatch(/^ship-/);
    expect(t.task('note').ship).toMatchObject({ state: 'shipping', target: 'main' });

    expect((await t.pressMerge('chip')).status).toBe(202);
    expect(t.task('chip').ship).toMatchObject({ state: 'queued', target: 'main', ahead: 1 });

    t.srv.db
      .update(session)
      .set({ status: 'interrupted' })
      .where(eq(session.id, 'sess_note'))
      .run();

    expect(t.task('chip').ship).toMatchObject({ state: 'queued', target: 'main' });
    expect(t.task('chip').ship?.ahead ?? 0).toBe(0);

    const beforeSecondAdvance = t.sent.length;
    advanceMergeQueues(oarWorkerDispatchOf(t.srv.ctx));
    expect(t.sessionRow('note')?.ship?.state).toBe('failed');

    await t.answerTestMerge(CLEAN_A, beforeSecondAdvance, 'chip');
    await expect.poll(() => t.frameAt(2, 'chip')?.clientMessageId).toMatch(/^ship-/);
  });

  test('stop_task on an ended waiting_merge task cancels queued merge and guides Coordinator to archive_tasks without jargon', async () => {
    const t = await board();
    t.srv.db
      .update(session)
      .set({
        status: 'disposed',
        ship: { state: 'queued', target: 'main', at: nowMs() },
      })
      .where(eq(session.id, 'sess_box'))
      .run();

    const result = (await testCoordinatorMcpTool(t.srv, 'stop_task', {
      threadId: 'chief-thread-test',
      sessionId: 'coord-session-stop-waiting-merge',
    }).invoke({ todoId: 'todo_box' })) as {
      ok: boolean;
      status: string;
      summary: string;
    };

    expect(result.ok).toBe(true);
    expect(result.status).toBe('disposed');
    expect(t.sessionRow('box')?.ship).toBeNull();
    expect(result.summary).toContain('archive_tasks');
    expect(result.summary).toContain('ship_task');
    expect(result.summary).not.toMatch(INTERNAL_JARGON);
  });

  test('exhausted runner accounts are marked unavailable/non-runnable across getModelSources, getModelRouting, and listLiveModelCatalog', () => {
    const s = bootServer();
    try {
      const futureIso = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
      const models = [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      ];
      const twDevId = insertMachine(s, {
        name: 'tw-dev',
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: { installed: true, authenticated: true, models },
          accounts: {
            antigravity: {
              activeAccountId: 'acct_tw_limited',
              accounts: [
                {
                  id: 'acct_tw_limited',
                  label: 'tw-dev Agy',
                  identity: 'alice.dev@example.com',
                  state: 'limited',
                  paused: true,
                  usage: {
                    updatedAt: Date.now(),
                    windows: [
                      {
                        id: 'gemini-weekly',
                        name: 'gemini-weekly',
                        durationMs: 604800000,
                        scope: { kind: 'models', name: 'Gemini Models' },
                        usedPercent: 100,
                        resetsAt: futureIso,
                      },
                      {
                        id: '3p-weekly',
                        name: '3p-weekly',
                        durationMs: 604800000,
                        scope: { kind: 'models', name: 'Claude and GPT models' },
                        usedPercent: 100,
                        resetsAt: futureIso,
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      });
      const macMiniId = insertMachine(s, {
        name: 'mac-mini',
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: { installed: true, authenticated: true, models },
          accounts: {
            antigravity: {
              activeAccountId: 'acct_mac_ok',
              accounts: [
                {
                  id: 'acct_mac_ok',
                  label: 'Mac mini Agy',
                  identity: 'carol.dev@example.com',
                  state: 'signed-in',
                  paused: false,
                  usage: {
                    updatedAt: Date.now(),
                    windows: [
                      {
                        id: 'gemini-weekly',
                        name: 'gemini-weekly',
                        durationMs: 604800000,
                        scope: { kind: 'models', name: 'Gemini Models' },
                        usedPercent: 65,
                        resetsAt: futureIso,
                      },
                      {
                        id: '3p-weekly',
                        name: '3p-weekly',
                        durationMs: 604800000,
                        scope: { kind: 'models', name: 'Claude and GPT models' },
                        usedPercent: 50,
                        resetsAt: futureIso,
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      });

      const sources = getModelSources({ db: s.db }, s.team.id).sources.filter(
        (src) => src.runtime === 'antigravity',
      );
      const twSrc = sources.find((src) => src.machineId === twDevId);
      const macSrc = sources.find((src) => src.machineId === macMiniId);
      expect(twSrc?.runnable).toBe(false);
      expect(twSrc?.account?.quotaAvailable).toBe(false);
      expect(macSrc?.runnable).toBe(true);
      expect(macSrc?.account?.quotaAvailable).toBe(true);

      const routing = getModelRouting(s.db, s.team.id).connections.filter(
        (c) => c.vendor === 'antigravity',
      );
      expect(routing.find((c) => c.id === `antigravity:${twDevId}`)?.available).toBe(false);
      expect(routing.find((c) => c.id === `antigravity:${macMiniId}`)?.available).toBe(true);

      const runnableCatalog = listLiveModelCatalog(s.db, s.team.id, {
        provider: 'antigravity',
        runnableOnly: true,
      });
      expect(runnableCatalog.sources.map((src) => src.machineId)).toEqual([macMiniId]);

      const partialId = insertMachine(s, {
        name: 'partial-agy',
        capabilities: {
          mcpServers: [],
          skills: [],
          antigravity: { installed: true, authenticated: true, models },
          accounts: {
            antigravity: {
              activeAccountId: 'acct_partial',
              accounts: [
                {
                  id: 'acct_partial',
                  label: 'Partial Agy',
                  identity: 'partial@example.com',
                  state: 'signed-in',
                  paused: false,
                  groupHolds: { gemini: { limitedUntil: Date.now() + 60_000 } },
                  usage: {
                    updatedAt: Date.now(),
                    windows: [
                      {
                        id: 'gemini-weekly',
                        name: 'gemini-weekly',
                        durationMs: 604800000,
                        scope: { kind: 'models', name: 'Gemini Models' },
                        usedPercent: 100,
                        resetsAt: futureIso,
                      },
                      {
                        id: '3p-weekly',
                        name: '3p-weekly',
                        durationMs: 604800000,
                        scope: { kind: 'models', name: 'Claude and GPT models' },
                        usedPercent: 50,
                        resetsAt: futureIso,
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      });
      const partialConn = getModelRouting(s.db, s.team.id).connections.find(
        (c) => c.id === `antigravity:${partialId}`,
      );
      expect(partialConn?.available).toBe(true);
      expect(partialConn?.models).toEqual(['claude-sonnet-5-5']);

      const partialCatalog = listLiveModelCatalog(s.db, s.team.id, {
        provider: 'antigravity',
        machineId: partialId,
        runnableOnly: true,
      });
      expect(partialCatalog.sources).toHaveLength(1);
      expect(partialCatalog.sources[0]?.models.map((m) => m.id)).toEqual(['claude-sonnet-5-5']);
    } finally {
      s.dispose();
    }
  });
});
