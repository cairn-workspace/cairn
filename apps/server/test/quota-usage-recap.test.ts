import {
  ACCOUNT_SWITCHED_KIND,
  accountSwitchedContentSchema,
  type MachineCapabilities,
  QUOTA_EXHAUSTED_KIND,
  quotaExhaustedContentSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  machine,
  project,
  session,
  team,
  todo,
  tokenUsage,
  workerUsageMinute,
} from '../src/db/schema.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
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
const WORK_RESETS_AT = new Date(NOW + 2 * HOUR).toISOString();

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
                  resetsAt: WORK_RESETS_AT,
                },
                {
                  name: '7d',
                  durationMs: 7 * 24 * HOUR,
                  usedPercent: 62,
                  resetsAt: new Date(NOW + 80 * HOUR).toISOString(),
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
                  resetsAt: new Date(NOW + 3 * HOUR).toISOString(),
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
      online: true,
      capabilities,
      lastSeenAt: NOW,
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
            phase: 'building',
            phaseAt: NOW - HOUR,
          },
          {
            id: 't2',
            teamId: s.team.id,
            projectId: 'p1',
            title: 'macOS 预览包构建',
            seqNum: 6064,
            latestBuildId: 'sess-2',
            phase: 'building',
            phaseAt: NOW - HOUR,
          },
        ])
        .run();

      s.db
        .insert(workerUsageMinute)
        .values([
          {
            sessionId: 'sess-1',
            minuteAt: NOW - HOUR,
            model: 'claude/claude-opus-4-6',
            accountId: 'acct-work',
            input: 118_000,
            output: 42_000,
            cacheRead: 606_000,
            cacheWrite: 0,
          },
          {
            sessionId: 'sess-1',
            minuteAt: NOW - HOUR,
            model: 'claude/claude-opus-4-6',
            accountId: 'acct-backup',
            input: 300_000,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          {
            sessionId: 'sess-2',
            minuteAt: NOW - HOUR,
            model: 'claude/claude-opus-4-6',
            accountId: 'acct-work',
            input: 64_000,
            output: 28_000,
            cacheRead: 320_000,
            cacheWrite: 0,
          },
          {
            sessionId: 'sess-old',
            minuteAt: NOW - 6 * HOUR,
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
      expect(recap.consumerCount).toBe(3);
      expect(recap.nextAccountLabel).toBe('alice-backup');
      expect(recap.nextAccountLeftPercent).toBe(82);
      expect(recap.accounts).toEqual([
        {
          accountId: 'acct-work',
          label: 'alice-work',
          identity: 'alice-work@example.com',
          windowName: '5h',
          windowDurationMs: 5 * HOUR,
          usedPercent: 100,
          resetsAt: WORK_RESETS_AT,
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
      expect(formatQuotaRecapNotificationSnippet(recap, 'zh')).toBe(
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
            phase: 'building',
            phaseAt: NOW - HOUR,
          },
          {
            id: 't2',
            teamId: s.team.id,
            projectId: 'p1',
            title: 'Task Two',
            seqNum: 2,
            latestBuildId: 'sess-2',
            phase: 'building',
            phaseAt: NOW - HOUR,
          },
        ])
        .run();
      s.db
        .insert(workerUsageMinute)
        .values({
          sessionId: 'sess-1',
          minuteAt: NOW - HOUR,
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
          machineId: 'm1',
          pausedTasks: 2,
          recap: parsedExhausted.recap,
        },
      );
      expect(insertedAgain).toBe(false);
    } finally {
      s.dispose();
    }
  });

  const account = (id: string, usedPercent: number, resetsInHours: number, extra = {}) => ({
    id,
    label: id,
    state: usedPercent >= 100 ? ('limited' as const) : ('signed-in' as const),
    paused: false,
    usage: {
      updatedAt: Date.now(),
      windows: [
        {
          name: '5h',
          durationMs: 5 * HOUR,
          usedPercent,
          resetsAt: new Date(Date.now() + resetsInHours * HOUR).toISOString(),
        },
      ],
    },
    ...extra,
  });

  function parkWith(options: {
    accounts: ReturnType<typeof account>[];
    switching: boolean;
    resetsInHours: number;
  }) {
    const s = bootServer();
    try {
      s.db.update(team).set({ automaticAccountSwitching: options.switching }).run();
      for (const id of ['m1', 'm2']) {
        s.db
          .insert(machine)
          .values({
            id,
            teamId: s.team.id,
            name: id,
            online: true,
            capabilities: {
              mcpServers: [],
              skills: [],
              accounts: { claude: { activeAccountId: 'work', accounts: options.accounts } },
            },
          })
          .run();
        s.db
          .insert(session)
          .values({
            id: `on-${id}`,
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'claude',
            status: 'active',
            machineId: id,
            epochCursors: {},
            createdAt: NOW,
            updatedAt: NOW,
          })
          .run();
        applyOarQuotaWait(
          { db: s.db, hub: s.hub, user: s.user },
          {
            sessionId: `on-${id}`,
            teamId: s.team.id,
            resetsAt: Date.now() + options.resetsInHours * HOUR,
            block: { kind: 'quota', providerId: 'claude', reason: 'rate_limit' },
          },
        );
      }
      return s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.role, 'system'))
        .all()
        .map((r) =>
          quotaExhaustedContentSchema.safeParse(
            typeof r.content === 'string' ? JSON.parse(r.content) : r.content,
          ),
        )
        .flatMap((r) => (r.success ? [r.data] : []));
    } finally {
      s.dispose();
    }
  }

  const hoursUntil = (iso?: string) => Math.round((Date.parse(iso ?? '') - Date.now()) / HOUR);

  test('names only the account that ran out while another account still has quota', () => {
    const [notice] = parkWith({
      accounts: [account('work', 100, 4), account('backup', 10, 1)],
      switching: false,
      resetsInHours: 4,
    });
    expect(notice?.exhaustedAccountLabel).toBe('work');
    expect(notice?.recap.accounts.map((a) => a.accountId)).toEqual(['work']);
    expect(hoursUntil(notice?.earliestResetAt)).toBe(4);
  });

  test('a paused account with quota left does not count as used up', () => {
    const [notice] = parkWith({
      accounts: [account('work', 100, 4), account('backup', 10, 1, { paused: true })],
      switching: true,
      resetsInHours: 4,
    });
    expect(notice?.exhaustedAccountLabel).toBe('work');
  });

  test('every account used up: the earliest reset is the earliest of all accounts', () => {
    const [notice] = parkWith({
      accounts: [account('work', 100, 4), account('backup', 100, 1)],
      switching: true,
      resetsInHours: 4,
    });
    expect(notice?.exhaustedAccountLabel).toBeUndefined();
    expect(hoursUntil(notice?.earliestResetAt)).toBe(1);
  });

  test('without automatic switching the task waits for its own account', () => {
    const [notice] = parkWith({
      accounts: [account('work', 100, 4), account('backup', 100, 1)],
      switching: false,
      resetsInHours: 4,
    });
    expect(hoursUntil(notice?.earliestResetAt)).toBe(4);
  });

  test('each machine gets its own notice and counts only its own paused tasks', () => {
    const notices = parkWith({
      accounts: [account('work', 100, 4)],
      switching: true,
      resetsInHours: 4,
    });
    expect(notices.map((n) => [n.machineId, n.pausedTasks])).toEqual([
      ['m1', 1],
      ['m2', 1],
    ]);
  });

  test('a long-running task counts only the tokens it reported inside the window', async () => {
    const s = bootServer();
    const streamsDir = makeTestTempDir('quota-recap-streams');
    try {
      s.db
        .insert(session)
        .values({
          id: 'three-days',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          status: 'active',
          epochCursors: {},
          createdAt: NOW - 72 * HOUR,
          updatedAt: NOW,
        })
        .run();
      const store = new OarStreamStore({ db: s.db, streamsDir });
      store.writeSessionMetadata('three-days', { accountId: 'work' });
      const usage = (oarSeq: number, at: number, input: number) => ({
        oarSeq,
        at,
        kind: 'usage' as const,
        payload: { usage: { tokens: { input, output: 0 } } },
      });
      await store.append({
        sessionId: 'three-days',
        runEpoch: 1,
        records: [
          usage(0, NOW - 60 * HOUR, 9_000_000),
          usage(1, NOW - 6 * HOUR, 700_000),
          usage(2, NOW - HOUR, 1_000),
          usage(3, NOW - HOUR, 500),
        ],
      });
      const total = s.db.select().from(tokenUsage).all();
      expect(total.map((r) => r.input)).toEqual([9_701_500]);
      const recap = buildAccountQuotaRecap(s.db, {
        teamId: s.team.id,
        vendor: 'claude',
        accountIds: ['work'],
        now: NOW,
      });
      expect(recap.totalTokens).toBe(1_500);
    } finally {
      releaseTestTempDir(streamsDir);
      s.dispose();
    }
  });

  test('the card shows the window that ran out, and the notification stays short in both languages', () => {
    const s = bootServer();
    try {
      const weeklyOut = account('work', 40, 2);
      weeklyOut.usage.windows.push({
        name: '7d',
        durationMs: 7 * 24 * HOUR,
        usedPercent: 100,
        resetsAt: new Date(NOW + 48 * HOUR).toISOString(),
      });
      const recap = buildAccountQuotaRecap(s.db, {
        teamId: s.team.id,
        vendor: 'claude',
        accountIds: ['work'],
        machineRow: {
          id: 'm1',
          name: 'm1',
          capabilities: {
            mcpServers: [],
            skills: [],
            accounts: { claude: { activeAccountId: 'work', accounts: [weeklyOut] } },
          },
        },
      });
      expect(recap.accounts[0]).toMatchObject({ windowName: '7d', usedPercent: 100 });
      expect(recap.accounts[0]?.weeklyLeftPercent).toBeUndefined();
      const consumer = {
        kind: 'task' as const,
        id: 't',
        title: '长'.repeat(60),
        input: 1,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1,
        sharePercent: 100,
      };
      const long = { ...recap, topConsumers: [consumer] };
      expect(formatQuotaRecapNotificationSnippet(long, 'zh')).toBe(
        `主要消耗：${'长'.repeat(23)}… (100%)`,
      );
      expect(formatQuotaRecapNotificationSnippet(long, 'en')).toMatch(/^Top usage: /);
    } finally {
      s.dispose();
    }
  });
});
