import type { MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { chiefThread, chiefTurnUsage, machine, session, tokenUsage } from '../src/db/schema.js';
import { channelUsageSummary } from '../src/services/coordinator/coordinator-context.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { getSubscriptionQuota } from '../src/services/providers/subscription-quota.js';
import {
  backfillTokenUsageCost,
  upsertTokenUsageWithCost,
} from '../src/services/providers/token-usage-cost.js';
import { dailyUsage } from '../src/services/providers/usage-daily.js';
import { bootServer } from './helpers.js';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);

describe('per-account usage attribution (#6341)', () => {
  test('separates token_usage and chief_turn_usage rows by accountId on mid-thread account switch and merges in read aggregations', () => {
    const s = bootServer();
    try {
      const threadId = 'thread-switch-1';
      s.db
        .insert(chiefThread)
        .values({
          id: threadId,
          teamId: s.team.id,
          chiefId: threadId,
          userId: s.user.id,
          title: 'Account switch thread',
          createdAt: NOW - HOUR,
          updatedAt: NOW - HOUR,
          sessionId: threadId,
          sessionOpenedAt: NOW - HOUR,
        })
        .run();

      upsertTokenUsageWithCost(s.db, {
        buildId: threadId,
        teamId: s.team.id,
        model: 'claude/claude-sonnet-4-6',
        accountId: 'account-a',
        delta: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5 },
      });
      upsertTokenUsageWithCost(s.db, {
        buildId: threadId,
        teamId: s.team.id,
        model: 'claude/claude-sonnet-4-6',
        accountId: 'account-a',
        delta: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
      });
      upsertTokenUsageWithCost(s.db, {
        buildId: threadId,
        teamId: s.team.id,
        model: 'claude/claude-sonnet-4-6',
        accountId: 'account-b',
        delta: { input: 200, output: 80, cacheRead: 20, cacheWrite: 0 },
      });

      const rows = s.db
        .select()
        .from(tokenUsage)
        .where(eq(tokenUsage.buildId, threadId))
        .all()
        .sort((a, b) => a.accountId.localeCompare(b.accountId));

      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        buildId: threadId,
        model: 'claude/claude-sonnet-4-6',
        accountId: 'account-a',
        input: 120,
        output: 60,
        cacheRead: 10,
        cacheWrite: 5,
      });
      expect(rows[1]).toMatchObject({
        buildId: threadId,
        model: 'claude/claude-sonnet-4-6',
        accountId: 'account-b',
        input: 200,
        output: 80,
        cacheRead: 20,
        cacheWrite: 0,
      });

      s.db
        .insert(chiefTurnUsage)
        .values([
          {
            stepId: 'step-switch',
            threadId,
            model: 'claude/claude-sonnet-4-6',
            accountId: 'account-a',
            input: 120,
            output: 60,
            cacheRead: 10,
            cacheWrite: 5,
            createdAt: NOW - HOUR,
            firstReportAt: NOW - HOUR,
          },
          {
            stepId: 'step-switch',
            threadId,
            model: 'claude/claude-sonnet-4-6',
            accountId: 'account-b',
            input: 200,
            output: 80,
            cacheRead: 20,
            cacheWrite: 0,
            createdAt: NOW - 30 * 60_000,
            firstReportAt: NOW - 30 * 60_000,
          },
        ])
        .run();

      const chiefUsage = channelUsageSummary(s.db, { id: threadId, teamId: s.team.id });
      expect(chiefUsage?.rows).toHaveLength(1);
      expect(chiefUsage?.rows[0]).toMatchObject({
        buildId: threadId,
        model: 'claude/claude-sonnet-4-6',
        input: 320,
        output: 140,
        cacheRead: 30,
        cacheWrite: 5,
      });

      const daily = dailyUsage(s.db, s.team.id, { days: 1, tz: 'UTC', now: NOW });
      expect(daily.days[0]).toMatchObject({
        input: 320,
        output: 140,
        cacheRead: 30,
        cacheWrite: 5,
      });

      backfillTokenUsageCost(s.db);
    } finally {
      s.dispose();
    }
  });

  test('isolates subscription-quota activity by accountId across coordinator turns and worker sessions', async () => {
    const s = bootServer();
    try {
      const threadId = 'thread-quota-acct';
      s.db
        .insert(chiefThread)
        .values({
          id: threadId,
          teamId: s.team.id,
          chiefId: threadId,
          userId: s.user.id,
          title: 'Quota thread',
          createdAt: NOW - 2 * HOUR,
          updatedAt: NOW - HOUR,
          sessionId: threadId,
          sessionOpenedAt: NOW - 2 * HOUR,
        })
        .run();

      s.db
        .insert(chiefTurnUsage)
        .values([
          {
            stepId: 'step-a-1',
            threadId,
            model: 'claude/claude-sonnet-4-6',
            accountId: 'acct-a',
            input: 50,
            output: 20,
            createdAt: NOW - HOUR,
            firstReportAt: NOW - HOUR,
          },
          {
            stepId: 'step-b-1',
            threadId,
            model: 'claude/claude-sonnet-4-6',
            accountId: 'acct-b',
            input: 50,
            output: 20,
            createdAt: NOW - HOUR,
            firstReportAt: NOW - HOUR,
          },
          {
            stepId: 'step-b-2',
            threadId,
            model: 'claude/claude-sonnet-4-6',
            accountId: 'acct-b',
            input: 50,
            output: 20,
            createdAt: NOW - 24 * HOUR,
            firstReportAt: NOW - 24 * HOUR,
          },
        ])
        .run();

      const workerA = 'worker-sess-a';
      const workerB = 'worker-sess-b';
      s.db
        .insert(session)
        .values([
          {
            id: workerA,
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            status: 'completed',
            epochCursors: {},
            createdAt: NOW - 2 * HOUR,
            updatedAt: NOW - 2 * HOUR,
          },
          {
            id: workerB,
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            status: 'completed',
            epochCursors: {},
            createdAt: NOW - 2 * HOUR,
            updatedAt: NOW - 2 * HOUR,
          },
        ])
        .run();

      upsertTokenUsageWithCost(s.db, {
        buildId: workerA,
        teamId: s.team.id,
        model: 'claude/claude-sonnet-4-6',
        accountId: 'acct-a',
        delta: { input: 100, output: 40, cacheRead: 0, cacheWrite: 0 },
      });
      upsertTokenUsageWithCost(s.db, {
        buildId: workerB,
        teamId: s.team.id,
        model: 'claude/claude-sonnet-4-6',
        accountId: 'acct-b',
        delta: { input: 100, output: 40, cacheRead: 0, cacheWrite: 0 },
      });

      const caps: MachineCapabilities = {
        mcpServers: [],
        skills: [],
        accounts: {
          claude: {
            activeAccountId: 'acct-a',
            accounts: [
              {
                id: 'acct-a',
                label: 'A',
                identity: 'a@example.com',
                state: 'signed-in',
                paused: false,
              },
              {
                id: 'acct-b',
                label: 'B',
                identity: 'b@example.com',
                state: 'signed-in',
                paused: false,
              },
            ],
          },
        },
      };
      s.db
        .insert(machine)
        .values({
          id: 'mach-1',
          teamId: s.team.id,
          name: 'runner-1',
          kind: 'local',
          tokenHash: 'hash-mach-1',
          lastSeenAt: NOW,
          capabilities: caps,
        })
        .run();

      const quotaA = await getSubscriptionQuota(
        { db: s.db, box: s.secretBox, fetch: vi.fn() },
        s.team.id,
        'subscription',
        'claude',
        new AbortController().signal,
        NOW,
      );
      expect(quotaA.account?.id).toBe('acct-a');
      expect(quotaA.activity.fiveHour.runs).toBe(2);
      expect(quotaA.activity.sevenDay.runs).toBe(2);

      s.db
        .update(machine)
        .set({
          capabilities: {
            ...caps,
            accounts: {
              claude: {
                activeAccountId: 'acct-b',
                accounts: caps.accounts?.claude?.accounts ?? [],
              },
            },
          },
        })
        .where(eq(machine.id, 'mach-1'))
        .run();

      const quotaB = await getSubscriptionQuota(
        { db: s.db, box: s.secretBox, fetch: vi.fn() },
        s.team.id,
        'subscription',
        'claude',
        new AbortController().signal,
        NOW,
      );
      expect(quotaB.account?.id).toBe('acct-b');
      expect(quotaB.activity.fiveHour.runs).toBe(2);
      expect(quotaB.activity.sevenDay.runs).toBe(3);
    } finally {
      s.dispose();
    }
  });

  test('persists accountId from OAR session metadata on worker token usage', async () => {
    const s = bootServer();
    const dir = makeTestTempDir('usage-account-id-');
    try {
      const store = new OarStreamStore({ db: s.db, streamsDir: dir });
      const created = await store.createSession({
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
      });
      store.writeSessionMetadata(created.id, { accountId: 'acct-worker-1' });
      await store.append({
        sessionId: created.id,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: NOW - HOUR,
            kind: 'lifecycle',
            payload: { event: 'model', model: 'claude/claude-sonnet-4-6' },
          },
          {
            oarSeq: 1,
            at: NOW - HOUR + 1000,
            kind: 'usage',
            payload: { usage: { tokens: { input: 250, output: 75 } } },
          },
        ],
      });
      const rows = s.db.select().from(tokenUsage).where(eq(tokenUsage.buildId, created.id)).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        buildId: created.id,
        model: 'claude/claude-sonnet-4-6',
        accountId: 'acct-worker-1',
        input: 250,
        output: 75,
      });
    } finally {
      releaseTestTempDir(dir);
      s.dispose();
    }
  });
});
