import {
  ACCOUNT_SWITCHED_KIND,
  accountSwitchedContentSchema,
  type MachineCapabilities,
  QUOTA_EXHAUSTED_KIND,
  quotaExhaustedContentSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  machine,
  project,
  session,
  todo,
  tokenUsage,
} from '../src/db/schema.js';
import {
  writeCoordinatorAccountSwitchedNotice,
  writeCoordinatorQuotaExhaustedNotice,
} from '../src/services/providers/account-switch-effects.js';
import {
  buildAccountQuotaRecap,
  formatQuotaRecapNotificationSnippet,
} from '../src/services/providers/quota-usage-recap.js';
import { applyOarQuotaWait } from '../src/services/providers/quota-wait.js';
import { bootServer } from './helpers.js';

const HOUR = 3_600_000;
const NOW = Date.now();

function seedMachineWithAccounts(s: ReturnType<typeof bootServer>) {
  const capabilities: MachineCapabilities = {
    mcpServers: [],
    skills: [],
    accounts: {
      claude: {
        activeAccountId: 'acct-backup',
        accounts: [
          {
            id: 'acct-work',
            label: 'alice-work',
            identity: 'alice-work@example.com',
            state: 'limited',
            paused: false,
            usage: {
              updatedAt: NOW,
              windows: [
                {
                  name: '5h',
                  durationMs: 5 * HOUR,
                  usedPercent: 100,
                  resetsAt: '2026-12-23T14:20:00.000Z',
                },
                {
                  name: '7d',
                  durationMs: 7 * 24 * HOUR,
                  usedPercent: 62,
                  resetsAt: '2026-12-27T00:00:00.000Z',
                },
              ],
            },
          },
          {
            id: 'acct-backup',
            label: 'alice-backup',
            identity: 'alice-backup@example.com',
            state: 'signed-in',
            paused: false,
            usage: {
              updatedAt: NOW,
              windows: [
                {
                  name: '5h',
                  durationMs: 5 * HOUR,
                  usedPercent: 18,
                  resetsAt: '2026-12-23T15:05:00.000Z',
                },
              ],
            },
          },
        ],
      },
    },
  };
  s.db
    .insert(machine)
    .values({
      id: 'm1',
      teamId: s.team.id,
      name: 'Mac mini',
      tokenHash: 'hash-m1',
      online: true,
      capabilities,
      lastSeenAt: NOW,
      createdAt: NOW - 10 * HOUR,
    })
    .run();
  return s.db.select().from(machine).where(eq(machine.id, 'm1')).get()!;
}

describe('quota-usage-recap', () => {
  test('aggregates top 3 consumers for target accountId inside 5h window and isolates other accounts', () => {
    const s = bootServer();
    try {
      const m = seedMachineWithAccounts(s);
      s.db
        .insert(project)
        .values({
          id: 'p1',
          teamId: s.team.id,
          name: 'cairn',
          createdAt: NOW - 10 * HOUR,
          updatedAt: NOW - 10 * HOUR,
        })
        .run();

      s.db
        .insert(chiefThread)
        .values({
          id: 'coord-1',
          teamId: s.team.id,
          chiefId: 'coord-1',
          userId: s.user.id,
          title: 'Coordinator',
          createdAt: NOW - 4 * HOUR,
          updatedAt: NOW - HOUR,
          sessionId: 'coord-1',
          sessionOpenedAt: NOW - 4 * HOUR,
        })
        .run();

      s.db
        .insert(chiefTurnUsage)
        .values([
          {
            stepId: 'step-1',
            threadId: 'coord-1',
            model: 'claude/claude-sonnet-4-6',
            accountId: 'acct-work',
            input: 41_000,
            output: 19_000,
            cacheRead: 182_000,
            cacheWrite: 0,
            createdAt: NOW - HOUR,
            firstReportAt: NOW - HOUR,
          },
          {
            stepId: 'step-old',
            threadId: 'coord-1',
            model: 'claude/claude-sonnet-4-6',
            accountId: 'acct-work',
            input: 999_000,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            createdAt: NOW - 6 * HOUR,
            firstReportAt: NOW - 6 * HOUR,
          },
          {
            stepId: 'step-other',
            threadId: 'coord-1',
            model: 'claude/claude-opus-4-6',
            accountId: 'acct-backup',
            input: 500_000,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            createdAt: NOW - HOUR,
            firstReportAt: NOW - HOUR,
          },
        ])
        .run();

      s.db
        .insert(session)
        .values([
          {
            id: 'sess-1',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            status: 'active',
            machineId: 'm1',
            projectId: 'p1',
            epochCursors: {},
            createdAt: NOW - 2 * HOUR,
            updatedAt: NOW - 30 * 60_000,
          },
          {
            id: 'sess-2',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            status: 'active',
            machineId: 'm1',
            projectId: 'p1',
            epochCursors: {},
            createdAt: NOW - 2 * HOUR,
            updatedAt: NOW - 20 * 60_000,
          },
          {
            id: 'sess-old',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            status: 'disposed',
            machineId: 'm1',
            projectId: 'p1',
            epochCursors: {},
            createdAt: NOW - 8 * HOUR,
            updatedAt: NOW - 7 * HOUR,
          },
        ])
        .run();

      s.db
        .insert(todo)
        .values([
          {
            id: 't1',
            teamId: s.team.id,
            projectId: 'p1',
            title: '通知和授权回跳',
            seqNum: 6045,
            latestBuildId: 'sess-1',
            section: 'working',
            phase: 'building',
            phaseAt: NOW - HOUR,
            createdAt: NOW - 2 * HOUR,
          },
          {
            id: 't2',
            teamId: s.team.id,
            projectId: 'p1',
            title: 'macOS 预览包构建',
            seqNum: 6064,
            latestBuildId: 'sess-2',
            section: 'working',
            phase: 'building',
            phaseAt: NOW - HOUR,
            createdAt: NOW - 2 * HOUR,
          },
        ])
        .run();

      s.db
        .insert(tokenUsage)
        .values([
          {
            buildId: 'sess-1',
            model: 'claude/claude-opus-4-6',
            accountId: 'acct-work',
            input: 118_000,
            output: 42_000,
            cacheRead: 606_000,
            cacheWrite: 0,
          },
          {
            buildId: 'sess-1',
            model: 'claude/claude-opus-4-6',
            accountId: 'acct-backup',
            input: 300_000,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          {
            buildId: 'sess-2',
            model: 'claude/claude-opus-4-6',
            accountId: 'acct-work',
            input: 64_000,
            output: 28_000,
            cacheRead: 320_000,
            cacheWrite: 0,
          },
          {
            buildId: 'sess-old',
            model: 'claude/claude-opus-4-6',
            accountId: 'acct-work',
            input: 800_000,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
        ])
        .run();

      const nextAccount = m.capabilities?.accounts?.claude?.accounts[1] ?? null;
      const recap = buildAccountQuotaRecap(s.db, {
        teamId: s.team.id,
        vendor: 'claude',
        accountIds: ['acct-work'],
        machineRow: m,
        nextAccount,
        now: NOW,
      });

      expect(recap.windowHours).toBe(5);
      expect(recap.totalTokens).toBe(1_420_000);
      expect(recap.turns).toBe(3);
      expect(recap.nextAccountLabel).toBe('alice-backup');
      expect(recap.nextAccountLeftPercent).toBe(82);
      expect(recap.accounts).toEqual([
        {
          accountId: 'acct-work',
          label: 'alice-work',
          identity: 'alice-work@example.com',
          windowLabel: '5h',
          usedPercent: 100,
          resetsAt: '2026-12-23T14:20:00.000Z',
          weeklyLeftPercent: 38,
        },
      ]);
      expect(
        recap.topConsumers.map((c) => [c.title, c.totalTokens, c.sharePercent, c.model]),
      ).toEqual([
        ['通知和授权回跳', 766_000, 54, 'claude-opus-4-6'],
        ['macOS 预览包构建', 412_000, 29, 'claude-opus-4-6'],
        ['Coordinator', 242_000, 17, 'claude-sonnet-4-6'],
      ]);
      expect(formatQuotaRecapNotificationSnippet(recap)).toBe(
        '主要消耗：通知和授权回跳 (54%)、macOS 预览包构建 (29%)',
      );
    } finally {
      s.dispose();
    }
  });

  test('writes recap on automatic account_switched and deduplicates quota_exhausted notices', () => {
    const s = bootServer();
    try {
      const m = seedMachineWithAccounts(s);
      s.db
        .insert(project)
        .values({
          id: 'p1',
          teamId: s.team.id,
          name: 'cairn',
          createdAt: NOW - 10 * HOUR,
          updatedAt: NOW - 10 * HOUR,
        })
        .run();
      s.db
        .insert(session)
        .values([
          {
            id: 'sess-1',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            status: 'active',
            machineId: 'm1',
            projectId: 'p1',
            epochCursors: {},
            createdAt: NOW - HOUR,
            updatedAt: NOW - 10 * 60_000,
          },
          {
            id: 'sess-2',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            status: 'active',
            machineId: 'm1',
            projectId: 'p1',
            epochCursors: {},
            createdAt: NOW - HOUR,
            updatedAt: NOW - 5 * 60_000,
          },
        ])
        .run();
      s.db
        .insert(todo)
        .values([
          {
            id: 't1',
            teamId: s.team.id,
            projectId: 'p1',
            title: 'Task One',
            seqNum: 1,
            latestBuildId: 'sess-1',
            section: 'working',
            phase: 'building',
            phaseAt: NOW - HOUR,
            createdAt: NOW - HOUR,
          },
          {
            id: 't2',
            teamId: s.team.id,
            projectId: 'p1',
            title: 'Task Two',
            seqNum: 2,
            latestBuildId: 'sess-2',
            section: 'working',
            phase: 'building',
            phaseAt: NOW - HOUR,
            createdAt: NOW - HOUR,
          },
        ])
        .run();
      s.db
        .insert(tokenUsage)
        .values({
          buildId: 'sess-1',
          model: 'claude/claude-opus-4-6',
          accountId: 'acct-work',
          input: 1000,
          output: 500,
          cacheRead: 0,
          cacheWrite: 0,
        })
        .run();

      const nextAccount = m.capabilities?.accounts?.claude?.accounts[1] ?? null;
      writeCoordinatorAccountSwitchedNotice(
        { db: s.db, hub: s.hub, user: s.user },
        {
          teamId: s.team.id,
          machineId: m.id,
          machineName: m.name,
          vendor: 'claude',
          fromLabel: 'alice-work',
          toLabel: 'alice-backup',
          automatic: true,
          moved: 2,
          fromAccountId: 'acct-work',
          machineRow: m,
          nextAccount,
        },
      );

      const sysRows = s.db.select().from(chiefMessage).where(eq(chiefMessage.role, 'system')).all();
      const switched = sysRows
        .map((r) => (typeof r.content === 'string' ? JSON.parse(r.content) : r.content))
        .find((c) => c?.kind === ACCOUNT_SWITCHED_KIND);
      const parsedSwitch = accountSwitchedContentSchema.parse(switched);
      expect(parsedSwitch.recap?.totalTokens).toBe(1500);
      expect(parsedSwitch.recap?.topConsumers[0]?.title).toBe('Task One');

      const quotaDeps = { db: s.db, hub: s.hub, user: s.user };
      applyOarQuotaWait(quotaDeps, {
        sessionId: 'sess-1',
        teamId: s.team.id,
        resetsAt: NOW + 2 * HOUR,
        block: { kind: 'quota', providerId: 'claude', reason: 'rate_limit' },
      });
      applyOarQuotaWait(quotaDeps, {
        sessionId: 'sess-2',
        teamId: s.team.id,
        resetsAt: NOW + 2 * HOUR,
        block: { kind: 'quota', providerId: 'claude', reason: 'rate_limit' },
      });

      const exhaustedRows = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.role, 'system'))
        .all()
        .map((r) => (typeof r.content === 'string' ? JSON.parse(r.content) : r.content))
        .filter((c) => c?.kind === QUOTA_EXHAUSTED_KIND);
      expect(exhaustedRows).toHaveLength(1);
      const parsedExhausted = quotaExhaustedContentSchema.parse(exhaustedRows[0]);
      expect(parsedExhausted.recap.totalTokens).toBe(1500);
      expect(parsedExhausted.recap.accounts).toHaveLength(2);

      const insertedAgain = writeCoordinatorQuotaExhaustedNotice(
        { db: s.db, hub: s.hub, user: s.user },
        {
          teamId: s.team.id,
          vendor: 'claude',
          pausedTasks: 2,
          recap: parsedExhausted.recap,
        },
      );
      expect(insertedAgain).toBe(false);
    } finally {
      s.dispose();
    }
  });
});
