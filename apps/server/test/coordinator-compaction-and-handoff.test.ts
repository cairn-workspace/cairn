import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineAccountEntry, MachineVendorAccounts } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { buildAccountQuotaRecap } from '../src/accounts/providers/quota-usage-recap.js';
import { openDbWithHandle } from '../src/db/client.js';
import {
  chiefThread,
  chiefTurnUsage,
  machine,
  project,
  session,
  team,
  workerUsageMinute,
} from '../src/db/schema.js';
import { shouldForceCoordinatorCompactionHandoff } from '../src/runtime/coordinator/coordinator-compaction-routing.js';
import { buildWorkerHandoffContinuationBrief } from '../src/runtime/oar/oar-session-handoff.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';

const NOW = 1_750_000_000_000;

function makeAccount(
  id: string,
  overrides: Partial<MachineAccountEntry> = {},
): MachineAccountEntry {
  return {
    id,
    label: id,
    state: 'signed-in',
    paused: false,
    weight: 1,
    ...overrides,
  };
}

function makeUsage(usedPercent: number) {
  return {
    updatedAt: NOW - 5_000,
    windows: [
      {
        name: '5h',
        id: '5h',
        usedPercent,
        resetsAt: new Date(NOW + 3_600_000).toISOString(),
      },
    ],
  };
}

describe('coordinator compaction rerouting', () => {
  const scope = { vendor: 'claude' as const, model: 'claude-sonnet-4-6' };

  test('keeps native compaction when current account is healthy', () => {
    const pool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [
        makeAccount('a1', { usage: makeUsage(25) }),
        makeAccount('a2', { usage: makeUsage(20) }),
      ],
    };
    expect(
      shouldForceCoordinatorCompactionHandoff({
        pool,
        currentAccountId: 'a1',
        now: NOW,
        scope,
      }),
    ).toEqual({ forceHandoff: false });
  });

  test('forces handoff when stressed >= 90%, paused/cooled, or skewed behind weight pool', () => {
    const stressedPool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [
        makeAccount('a1', { usage: makeUsage(92) }),
        makeAccount('a2', { usage: makeUsage(15) }),
      ],
    };
    expect(
      shouldForceCoordinatorCompactionHandoff({
        pool: stressedPool,
        currentAccountId: 'a1',
        now: NOW,
        scope,
      }),
    ).toEqual({ forceHandoff: true, reason: 'stressed_quota' });

    const pausedPool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [makeAccount('a1', { paused: true }), makeAccount('a2', { usage: makeUsage(10) })],
    };
    expect(
      shouldForceCoordinatorCompactionHandoff({
        pool: pausedPool,
        currentAccountId: 'a1',
        now: NOW,
        scope,
      }),
    ).toEqual({ forceHandoff: true, reason: 'cooldown_or_paused' });

    const weightPool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [
        makeAccount('a1', { weight: 1, usage: makeUsage(50) }),
        makeAccount('a2', { weight: 5, usage: makeUsage(20) }),
      ],
    };
    expect(
      shouldForceCoordinatorCompactionHandoff({
        pool: weightPool,
        currentAccountId: 'a1',
        now: NOW,
        scope,
      }),
    ).toEqual({ forceHandoff: true, reason: 'capacity_advantage' });
  });

  test('respects manualPinnedAccountId and keeps native compaction when pinned', () => {
    const stressedPool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [
        makeAccount('a1', { weight: 1, usage: makeUsage(95) }),
        makeAccount('a2', { weight: 5, usage: makeUsage(10) }),
      ],
    };
    expect(
      shouldForceCoordinatorCompactionHandoff({
        pool: stressedPool,
        currentAccountId: 'a1',
        now: NOW,
        scope,
        manualPinnedAccountId: 'a1',
      }),
    ).toEqual({ forceHandoff: false });
  });
});

describe('unified worker handoff brief with git diff --stat and dual-account recap attribution', () => {
  test('includes git diff --stat and falls back deterministically when summarizer throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-handoff-7678-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'cairn-store-7678-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
      writeFileSync(join(dir, 'app.ts'), 'export const x = 1;\n');
      execFileSync('git', ['add', 'app.ts'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
      writeFileSync(join(dir, 'app.ts'), 'export const x = 2;\nexport const y = 3;\n');

      const db = openDbWithHandle(':memory:').db;
      const store = new OarStreamStore({ db, streamsDir: dataDir });
      db.insert(team)
        .values({
          id: 't1',
          name: 'Team 1',
          createdAt: NOW,
          plan: 'free',
          avatarStyle: 'notionist',
          automaticAccountSwitching: true,
        })
        .run();
      db.insert(project)
        .values({
          id: 'p1',
          teamId: 't1',
          name: 'Repo',
          repoKind: 'local',
          localPath: dir,
        })
        .run();
      db.insert(session)
        .values({
          id: 's-handoff',
          teamId: 't1',
          kind: 'worker',
          runtime: 'claude',
          status: 'rate_limited',
          runEpoch: 1,
          epochCursors: {},
          createdAt: NOW,
          updatedAt: NOW,
        })
        .run();
      store.writeSessionMetadata('s-handoff', {
        prompt: 'Implement weighted routing',
        projectId: 'p1',
        workspace: { repoKind: 'local', projectId: 'p1', localPath: dir },
        accountId: 'a1',
      });

      const res = await buildWorkerHandoffContinuationBrief(
        {
          db,
          store,
          teamId: 't1',
          summarize: async () => {
            throw new Error('compaction model unavailable');
          },
        },
        { sessionId: 's-handoff', reason: 'rate_limited' },
      );
      expect(res.summaryKind).toBe('deterministic');
      expect(res.diffStat).toContain('app.ts');
      expect(res.brief).toContain('app.ts');
      expect(res.brief).toContain('Implement weighted routing');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('scopes 5h AccountSwitchedDivider recap strictly to fromAccountId without leaking nextAccount summary tokens', () => {
    const db = openDbWithHandle(':memory:').db;
    db.insert(team)
      .values({
        id: 't1',
        name: 'Team 1',
        createdAt: NOW,
        plan: 'free',
        avatarStyle: 'notionist',
        automaticAccountSwitching: true,
      })
      .run();
    db.insert(chiefThread)
      .values({
        id: 'th1',
        chiefId: 'ch1',
        userId: 'u1',
        teamId: 't1',
        title: 'Main thread',
        sessionId: 'cs1',
        sessionOpenedAt: NOW - 10_000,
        createdAt: NOW - 10_000,
        updatedAt: NOW - 10_000,
      })
      .run();
    db.insert(session)
      .values({
        id: 's1',
        teamId: 't1',
        kind: 'worker',
        runtime: 'claude',
        status: 'warm_idle',
        runEpoch: 1,
        epochCursors: {},
        createdAt: NOW - 10_000,
        updatedAt: NOW - 10_000,
      })
      .run();
    db.insert(chiefTurnUsage)
      .values([
        {
          stepId: 'step-from',
          threadId: 'th1',
          model: 'claude-sonnet-4-6',
          accountId: 'acct-a',
          input: 1000,
          output: 500,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          createdAt: NOW - 5_000,
          firstReportAt: NOW - 5_000,
        },
        {
          stepId: 'step-post-switch-summary',
          threadId: 'th1',
          model: 'claude-sonnet-4-6',
          accountId: 'acct-b',
          input: 9000,
          output: 3000,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          createdAt: NOW - 1_000,
          firstReportAt: NOW - 1_000,
        },
      ])
      .run();
    db.insert(workerUsageMinute)
      .values([
        {
          minuteAt: Math.floor((NOW - 60_000) / 60_000) * 60_000,
          sessionId: 's1',
          model: 'claude-sonnet-4-6',
          accountId: 'acct-a',
          input: 400,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
        },
        {
          minuteAt: Math.floor(NOW / 60_000) * 60_000,
          sessionId: 's1',
          model: 'claude-sonnet-4-6',
          accountId: 'acct-b',
          input: 8000,
          output: 2000,
          cacheRead: 0,
          cacheWrite: 0,
        },
      ])
      .run();
    db.insert(machine)
      .values({
        id: 'm1',
        teamId: 't1',
        name: 'Runner',
        online: true,
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            claude: {
              activeAccountId: 'acct-a',
              accounts: [
                makeAccount('acct-a', { usage: makeUsage(100) }),
                makeAccount('acct-b', { usage: makeUsage(10) }),
              ],
            },
          },
        },
      })
      .run();

    const recap = buildAccountQuotaRecap(db, {
      teamId: 't1',
      vendor: 'claude',
      accountIds: ['acct-a'],
      nextAccount: makeAccount('acct-b', { usage: makeUsage(10) }),
      now: NOW,
    });
    expect(recap.totalTokens).toBe(2000);
    expect(recap.nextAccountLabel).toBe('acct-b');
  });
});
