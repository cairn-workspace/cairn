import { CHIEF_TURN_ERROR_KIND, type MachineAccountEntry } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import { chiefMessage, chiefThread, coordinatorInput } from '../src/db/schema.js';
import { selectCoordinatorAccount } from '../src/runtime/coordinator/coordinator-account.js';
import { sweepCoordinatorQuotaRetries } from '../src/runtime/coordinator/coordinator-quota-resume.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { bootServer, insertMachine, req, seedRoute, type TestServer } from './helpers.js';

const MIN = 60_000;
const HOUR = 60 * MIN;

function window(id: string, usedPercent: number, resetsAt?: number) {
  return {
    name: id,
    id,
    usedPercent,
    ...(resetsAt !== undefined ? { resetsAt: new Date(resetsAt).toISOString() } : {}),
  };
}

function stuckLimitedAccount(
  now: number,
  extra: Partial<MachineAccountEntry> = {},
): MachineAccountEntry {
  return {
    id: 'acct-a',
    label: 'Antigravity',
    state: 'limited',
    paused: true,
    usage: {
      updatedAt: now - 45 * MIN,
      windows: [
        window('gemini-weekly', 87.9, now + 4 * 24 * HOUR),
        window('gemini-5h', 100, now - 10 * MIN),
        window('3p-weekly', 100, now + 4 * 24 * HOUR),
        window('3p-5h', 0),
      ],
    },
    ...extra,
  };
}

function seedCoordinator(s: TestServer, account: MachineAccountEntry): void {
  seedRoute(s, 'coordinator', { provider: 'antigravity', modelId: 'gemini-4-hydrogen' });
  insertMachine(s, {
    name: 'tw-dev',
    kind: 'local',
    capabilities: {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      antigravity: { installed: true, authenticated: true },
      accounts: { antigravity: { activeAccountId: account.id, accounts: [account] } },
    },
  });
}

function seedFailedTurn(
  s: TestServer,
  threadId: string,
  failedAt: number,
  failure: { message: string; provider: string; model: string } = {
    message: 'Coordinator quota exhausted on every account',
    provider: 'antigravity',
    model: 'gemini-4-hydrogen',
  },
): string {
  const chiefRow = ensureChief(s.svc, s.team.id);
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'stuck',
      createdAt: failedAt - 10_000,
      updatedAt: failedAt - 10_000,
      sessionId: 'sess-old',
      sessionOpenedAt: failedAt - 10_000,
      activeRun: null,
    })
    .run();
  const userMsgId = `msg-${threadId}`;
  s.db
    .insert(chiefMessage)
    .values({
      id: userMsgId,
      threadId,
      role: 'user',
      content: '继续刚才的事',
      createdAt: failedAt - 5_000,
    })
    .run();
  const stepId = `step-${threadId}`;
  s.db
    .insert(coordinatorInput)
    .values({
      id: `inp-${threadId}`,
      threadId,
      stepId,
      kind: 'initial',
      content: '继续刚才的事',
      ownerMessageIds: [userMsgId],
      state: 'consumed',
      entryId: `entry-${threadId}`,
      createdAt: failedAt - 4_000,
    })
    .run();
  s.db
    .insert(chiefMessage)
    .values({
      id: `chief-err-${stepId}`,
      threadId,
      role: 'system',
      content: JSON.stringify({
        kind: CHIEF_TURN_ERROR_KIND,
        ...failure,
      }),
      createdAt: failedAt,
    })
    .run();
  return stepId;
}

describe('the Coordinator resumes by itself once its quota window has reset', () => {
  test('no outage is reported for the stuck account and the failed turn is rerun', async () => {
    const now = Date.now();
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    seedCoordinator(s, stuckLimitedAccount(now));
    const threadId = 'thread-stuck';
    const stepId = seedFailedTurn(s, threadId, now - 5 * MIN);

    expect(
      selectCoordinatorAccount(
        { db: s.db, homeDir: undefined },
        { teamId: s.team.id, runtime: 'antigravity', model: 'gemini-4-hydrogen' },
      ).kind,
    ).toBe('selected');

    sweepCoordinatorQuotaRetries(s.svc, now);

    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `chief-err-${stepId}`))
        .get(),
    ).toBeUndefined();
    const pending = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all()
      .filter((row) => row.state === 'pending');
    expect(pending).toHaveLength(1);
    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/chief?threadId=${threadId}`);
    expect(((await res.json()) as { outage: unknown }).outage).toBeNull();
  });

  test('a plan used up at a provider with a key says so and goes on by itself', async () => {
    const now = Date.now();
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    seedRoute(s, 'coordinator', { provider: 'minimax-cn', modelId: 'MiniMax-M4' });
    const threadId = 'thread-plan-used-up';
    seedFailedTurn(s, threadId, now - 5 * MIN, {
      message:
        '429 {"type":"error","error":{"type":"rate_limit_error","message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)"}}',
      provider: 'minimax-cn',
      model: 'MiniMax-M4',
    });

    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/chief?threadId=${threadId}`);
    expect(((await res.json()) as { outage: unknown }).outage).toMatchObject({ reason: 'quota' });

    sweepCoordinatorQuotaRetries(s.svc, now);

    const inputs = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all();
    expect(inputs.filter((row) => row.state === 'pending')).toHaveLength(1);
  });

  test.each([
    [8 * MIN, 7 * MIN, 8 * MIN],
    [6 * HOUR, 29 * MIN, 30 * MIN],
  ])(
    'a chat still for %i ms is tried again after as long, at most half an hour',
    (still, tooEarly, due) => {
      const now = Date.now();
      const s = bootServer({ authToken: null });
      onTestFinished(() => s.dispose());
      seedRoute(s, 'coordinator', { provider: 'minimax-cn', modelId: 'MiniMax-M4' });
      seedFailedTurn(s, 'thread-still', now, {
        message: '已达到 Token Plan 用量上限',
        provider: 'minimax-cn',
        model: 'MiniMax-M4',
      });
      s.db
        .update(chiefMessage)
        .set({ createdAt: now - still })
        .where(eq(chiefMessage.id, 'msg-thread-still'))
        .run();
      const pending = () =>
        s.db
          .select()
          .from(coordinatorInput)
          .all()
          .filter((row) => row.state === 'pending').length;
      sweepCoordinatorQuotaRetries(s.svc, now + tooEarly);
      expect(pending()).toBe(0);
      sweepCoordinatorQuotaRetries(s.svc, now + due);
      expect(pending()).toBe(1);
    },
  );

  test('nothing is rerun while the group window is still exhausted', () => {
    const now = Date.now();
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const account = stuckLimitedAccount(now);
    seedCoordinator(s, {
      ...account,
      usage: {
        updatedAt: now,
        windows: [window('gemini-5h', 100, now + 30 * MIN), window('3p-5h', 0)],
      },
    });
    const threadId = 'thread-still-out';
    seedFailedTurn(s, threadId, now - 5 * MIN);

    sweepCoordinatorQuotaRetries(s.svc, now);

    expect(
      s.db
        .select()
        .from(coordinatorInput)
        .where(eq(coordinatorInput.threadId, threadId))
        .all()
        .filter((row) => row.state === 'pending'),
    ).toHaveLength(0);
  });

  test('a failure under a minute old is left alone so a refused turn cannot spin', () => {
    const now = Date.now();
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    seedCoordinator(s, stuckLimitedAccount(now));
    const threadId = 'thread-fresh-failure';
    seedFailedTurn(s, threadId, now - 10_000);

    sweepCoordinatorQuotaRetries(s.svc, now);

    expect(
      s.db
        .select()
        .from(coordinatorInput)
        .where(eq(coordinatorInput.threadId, threadId))
        .all()
        .filter((row) => row.state === 'pending'),
    ).toHaveLength(0);
  });
});
