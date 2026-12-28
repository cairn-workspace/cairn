import { type MachineCapabilities, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { oarSessionFollowup, session as sessionTable } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  estimateSessionContextForHandoff,
  selectHandoffCompactionTier,
} from '../src/services/oar/handoff-compaction-policy.js';
import {
  buildWorkerHandoffContinuationBrief,
  type OarHandoffSummarize,
} from '../src/services/oar/oar-session-handoff.js';
import { settleAutomaticAccountSwitchOnTurnEnd } from '../src/services/providers/automatic-account-switch.js';
import {
  bootServer,
  insertMachine,
  runnerConfirmingAccountChanges,
  type TestServer,
} from './helpers.js';

const OWNER_TOKEN = 'owner-token-handoff-7846';
const GOAL = 'Ship the event-driven Antigravity quota panel safely.';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function agyCaps(opts: { exhaustedOld?: boolean } = {}): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    antigravity: { installed: true, authenticated: true },
    accounts: {
      antigravity: {
        activeAccountId: opts.exhaustedOld ? 'acct-healthy' : 'acct-a',
        accounts: opts.exhaustedOld
          ? [
              {
                id: 'acct-exhausted',
                label: 'Old',
                state: 'limited' as const,
                paused: false,
                limitedUntil: nowMs() + 3_600_000,
              },
              { id: 'acct-healthy', label: 'Healthy', state: 'signed-in' as const, paused: false },
            ]
          : [
              { id: 'acct-a', label: 'A', state: 'signed-in' as const, paused: false },
              { id: 'acct-b', label: 'B', state: 'signed-in' as const, paused: false },
            ],
      },
    },
  };
}

async function seedSession(
  s: TestServer,
  store: ReturnType<typeof oarStreamStoreOf>,
  opts: {
    status: 'active' | 'rate_limited';
    machineId: string;
    accountId: string;
    goal?: string;
    runtime?: 'antigravity' | 'claude';
    usageSequence?: Array<{ tokens: number; window?: number }>;
    queueFollowup?: string;
  },
) {
  const { id } = await store.createSession({
    teamId: s.team.id,
    kind: 'worker',
    runtime: opts.runtime ?? 'antigravity',
  });
  s.db
    .update(sessionTable)
    .set({
      status: opts.status,
      machineId: opts.machineId,
      runEpoch: 1,
      runtimeSessionId: null,
      updatedAt: nowMs(),
    })
    .where(eq(sessionTable.id, id))
    .run();
  store.writeSessionMetadata(id, {
    accountId: opts.accountId,
    prompt: opts.goal ?? GOAL,
    workspace: {
      repoKind: 'local',
      projectId: s.team.id,
      localPath: `/tmp/agy-ho-${id}`,
      baseBranch: null,
    },
  });

  const records: Array<{
    oarSeq: number;
    at: number;
    kind: 'usage' | 'error';
    payload: Record<string, unknown>;
  }> = [];
  let seq = store.readAll(id).reduce((m, r) => Math.max(m, r.oarSeq + 1), 0);
  for (const u of opts.usageSequence ?? []) {
    records.push({
      oarSeq: seq++,
      at: nowMs(),
      kind: 'usage',
      payload: {
        tokens: { input: 1000, output: 50 },
        context: { tokens: u.tokens, contextWindow: u.window ?? 500_000 },
      },
    });
  }
  if (opts.status === 'rate_limited' || opts.status === 'active') {
    records.push({
      oarSeq: seq++,
      at: nowMs(),
      kind: 'error',
      payload: {
        event: 'turn_ended',
        outcome: 'failed',
        failure: 'quota',
        status: 429,
        reason: 'Rate limit exceeded (429 Too Many Requests): usage limit reached',
      },
    });
  }
  store.appendServerOwnedSync({ sessionId: id, runEpoch: 1, records });

  if (opts.queueFollowup !== undefined) {
    const ts = nowMs();
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: `fu-${id}`,
        sessionId: id,
        teamId: s.team.id,
        machineId: opts.machineId,
        clientMessageId: `cm-fu-${id}`,
        text: opts.queueFollowup,
        state: 'queued_offline',
        targetEpoch: null,
        userRecordEmitted: 0,
        failureStreak: 0,
        createdAt: ts,
        updatedAt: ts,
      })
      .run();
  }
  return id;
}

describe('Antigravity 500K handoff compaction policy', () => {
  test('selectHandoffCompactionTier exact boundaries at 500K and custom window', () => {
    expect(selectHandoffCompactionTier('antigravity', 249_999, 500_000)).toBe('direct');
    expect(selectHandoffCompactionTier('antigravity', 250_000, 500_000)).toBe(
      'resume_then_idle_compact',
    );
    expect(selectHandoffCompactionTier('antigravity', 339_999, 500_000)).toBe(
      'resume_then_idle_compact',
    );
    expect(selectHandoffCompactionTier('antigravity', 340_000, 500_000)).toBe('summary');

    expect(selectHandoffCompactionTier('antigravity', 499_999, 1_000_000)).toBe('direct');
    expect(selectHandoffCompactionTier('antigravity', 500_000, 1_000_000)).toBe(
      'resume_then_idle_compact',
    );
    expect(selectHandoffCompactionTier('antigravity', 679_999, 1_000_000)).toBe(
      'resume_then_idle_compact',
    );
    expect(selectHandoffCompactionTier('antigravity', 680_000, 1_000_000)).toBe('summary');

    expect(selectHandoffCompactionTier('antigravity', null, 500_000)).toBe('summary');
    expect(selectHandoffCompactionTier('antigravity', -5, 500_000)).toBe('summary');
    expect(selectHandoffCompactionTier('antigravity', 0, 500_000)).toBe('direct');
    expect(selectHandoffCompactionTier('antigravity', 340_000, 0)).toBe('summary');
    expect(selectHandoffCompactionTier('claude', 100_000, 500_000)).toBe('summary');
  });

  test('estimateSessionContextForHandoff uses latest context tokens after compaction, not peak', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const store = oarStreamStoreOf(s.ctx);
    const mId = insertMachine(s, { name: 'est-host', capabilities: agyCaps() });
    const sessionId = await seedSession(s, store, {
      status: 'rate_limited',
      machineId: mId,
      accountId: 'acct-a',
      usageSequence: [{ tokens: 480_000 }, { tokens: 42_000 }],
    });
    expect(estimateSessionContextForHandoff(store, sessionId).contextTokens).toBe(42_000);
    expect(
      selectHandoffCompactionTier(
        'antigravity',
        estimateSessionContextForHandoff(store, sessionId).contextTokens,
        null,
      ),
    ).toBe('direct');
  });

  test('buildWorkerHandoffContinuationBrief skips LLM below shadow threshold and summarizes at or above it with fallback', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const store = oarStreamStoreOf(s.ctx);
    const mId = insertMachine(s, { name: 'brief-host', capabilities: agyCaps() });

    const mkSummarize = (behavior: 'ok' | 'throw') => {
      const calls: Array<{ targetAccountId?: string | undefined }> = [];
      const fn: OarHandoffSummarize = async (input) => {
        calls.push({ targetAccountId: input.targetAccountId });
        if (behavior === 'throw') throw new Error('compaction channel offline');
        return 'MODEL SUMMARY BRIEF';
      };
      return { calls, fn };
    };

    for (const tokens of [120_000, 280_000]) {
      const sessionId = await seedSession(s, store, {
        status: 'rate_limited',
        machineId: mId,
        accountId: 'acct-a',
        usageSequence: [{ tokens }],
      });
      const { calls, fn } = mkSummarize('ok');
      const res = await buildWorkerHandoffContinuationBrief(
        { db: s.db, store, teamId: s.team.id, summarize: fn },
        { sessionId, targetAccountId: 'acct-b' },
      );
      expect(res.summaryKind).toBe('deterministic');
      expect(calls).toHaveLength(0);
      expect(Object.keys(res).sort()).toEqual(['brief', 'diffStat', 'summaryKind']);
      expect(res.brief).toContain(GOAL.slice(0, 20));
    }

    const bigId = await seedSession(s, store, {
      status: 'rate_limited',
      machineId: mId,
      accountId: 'acct-a',
      usageSequence: [{ tokens: 380_000 }],
    });
    const ok = mkSummarize('ok');
    const nativeRes = await buildWorkerHandoffContinuationBrief(
      { db: s.db, store, teamId: s.team.id, summarize: ok.fn },
      { sessionId: bigId, targetAccountId: 'acct-b' },
    );
    expect(nativeRes.summaryKind).toBe('native');
    expect(nativeRes.brief).toContain('MODEL SUMMARY BRIEF');
    expect(ok.calls).toEqual([{ targetAccountId: 'acct-b' }]);

    const failing = mkSummarize('throw');
    let warnCount = 0;
    const fallbackRes = await buildWorkerHandoffContinuationBrief(
      {
        db: s.db,
        store,
        teamId: s.team.id,
        summarize: failing.fn,
        logger: {
          warn: () => {
            warnCount += 1;
          },
        },
      },
      { sessionId: bigId },
    );
    expect(failing.calls).toHaveLength(1);
    expect(fallbackRes.summaryKind).toBe('deterministic');
    expect(fallbackRes.brief.length).toBeGreaterThan(50);
    expect(warnCount).toBe(1);

    const nonAgyId = await seedSession(s, store, {
      status: 'rate_limited',
      machineId: mId,
      accountId: 'acct-a',
      runtime: 'claude',
      usageSequence: [{ tokens: 100_000 }],
    });
    const claudeSum = mkSummarize('ok');
    const claudeRes = await buildWorkerHandoffContinuationBrief(
      { db: s.db, store, teamId: s.team.id, summarize: claudeSum.fn },
      { sessionId: nonAgyId },
    );
    expect(claudeSum.calls).toHaveLength(1);
    expect(claudeRes.summaryKind).toBe('native');
  });

  test('summary tier redacts secrets and prepends clipped verbatim goal within char budget', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const store = oarStreamStoreOf(s.ctx);
    const mId = insertMachine(s, { name: 'sec-host', capabilities: agyCaps() });
    const token = ['sk', 'test', '0123456789abcdef0123456789abcdef'].join('-');
    const goalText = `Ship ${token} ` + 'g'.repeat(9_000);
    const sessionId = await seedSession(s, store, {
      status: 'rate_limited',
      machineId: mId,
      accountId: 'acct-a',
      goal: goalText,
      usageSequence: [{ tokens: 380_000 }],
    });
    const longSummary = `Summary mentioning ${token} without verbatim goal. ` + 'x'.repeat(25_000);
    const res = await buildWorkerHandoffContinuationBrief(
      { db: s.db, store, teamId: s.team.id, summarize: async () => longSummary },
      { sessionId, targetAccountId: 'acct-b' },
    );
    expect(res.summaryKind).toBe('native');
    expect(res.brief.length).toBeLessThanOrEqual(20_000);
    expect(res.brief).not.toContain(token);
    expect(res.brief).toContain('Original task request:');
    expect(res.brief).toContain('Ship ');
    expect(res.brief).toContain('gggg');
  });

  test('manual handoff HTTP route avoids exhausted account, uses light origin only for pure Brief, preserves queued follow-up', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const store = oarStreamStoreOf(s.ctx);
    const mId = insertMachine(s, {
      name: 'ho-http',
      capabilities: agyCaps({ exhaustedOld: true }),
    });
    const frames: Array<Record<string, unknown>> = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, mId, (frame) => {
        frames.push(frame as unknown as Record<string, unknown>);
      }),
    );

    const s1 = await seedSession(s, store, {
      status: 'rate_limited',
      machineId: mId,
      accountId: 'acct-exhausted',
      usageSequence: [{ tokens: 100_000 }],
    });
    let summarizeCalls = 0;
    s.ctx.oarHandoffSummarize = async () => {
      summarizeCalls += 1;
      return 'SHOULD NOT RUN BELOW 250K';
    };

    const r1 = await s.app.request(`/api/oar/sessions/${s1}/handoff`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as { brief: string; summaryKind: string };
    expect(b1.summaryKind).toBe('deterministic');
    expect(summarizeCalls).toBe(0);
    const ev1 = frames.filter((f) => f.type === 'oar.worker' && f.sessionId === s1).at(-1);
    expect(ev1).toBeDefined();
    expect(ev1?.accountId).toBe('acct-healthy');
    expect(ev1?.prompt).toBe(b1.brief);
    expect(ev1?.promptOrigin).toEqual({ kind: 'automation', source: 'quota-switched' });

    const s2 = await seedSession(s, store, {
      status: 'rate_limited',
      machineId: mId,
      accountId: 'acct-exhausted',
      usageSequence: [{ tokens: 400_000 }],
      queueFollowup: '继续并检查账单明细',
    });
    const r2 = await s.app.request(`/api/oar/sessions/${s2}/handoff`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(r2.status).toBe(200);
    const b2 = (await r2.json()) as { brief: string; summaryKind: string };
    expect(b2.summaryKind).toBe('native');
    expect(summarizeCalls).toBe(1);
    expect(b2.brief).toContain('Original task request:');
    const ev2 = frames.filter((f) => f.type === 'oar.worker' && f.sessionId === s2).at(-1);
    expect(ev2).toBeDefined();
    expect(String(ev2?.prompt)).toContain('继续并检查账单明细');
    expect(ev2?.promptOrigin).toBeUndefined();
  });

  for (const c of [
    {
      name: 'small context direct tier',
      tokens: 180_000,
      mode: 'ok' as const,
      expectCalls: 0,
      marker: 'SWITCH LLM SUMMARY BRIEF',
    },
    {
      name: 'large context summary tier',
      tokens: 390_000,
      mode: 'ok' as const,
      expectCalls: 1,
      marker: 'SWITCH LLM SUMMARY BRIEF',
    },
    {
      name: 'large context summary failure falls back',
      tokens: 390_000,
      mode: 'throw' as const,
      expectCalls: 1,
      marker: 'SWITCH LLM SUMMARY BRIEF',
    },
  ]) {
    test(`automatic account switch to healthy account: ${c.name}`, async () => {
      const s = bootServer({ authToken: OWNER_TOKEN });
      disposables.push(() => s.dispose());
      const store = oarWorkerDispatchOf(s.ctx).store;
      const mId = insertMachine(s, { name: 'auto-sw', capabilities: agyCaps() });
      const { frames: sent, release } = runnerConfirmingAccountChanges(s, mId);
      disposables.push(release);

      const sessionId = await seedSession(s, store, {
        status: 'active',
        machineId: mId,
        accountId: 'acct-a',
        usageSequence: [{ tokens: c.tokens }],
      });
      s.db
        .update(sessionTable)
        .set({ status: 'rate_limited' })
        .where(eq(sessionTable.id, sessionId))
        .run();

      let summaryCalls = 0;
      s.ctx.oarHandoffSummarize = async () => {
        summaryCalls += 1;
        if (c.mode === 'throw') throw new Error('summary model unavailable');
        return 'SWITCH LLM SUMMARY BRIEF';
      };

      const baseRow = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()!;
      const result = await settleAutomaticAccountSwitchOnTurnEnd(s.ctx, {
        row: baseRow,
        runEpoch: 1,
        reportedStatus: 'rate_limited',
        store,
        dispatchDeps: oarWorkerDispatchOf(s.ctx),
        quotaDeps: { db: s.db, hub: s.hub, machineHub: s.machineHub, user: s.user, store },
        recordFailure: () => {},
      });
      expect(result?.kind).toBe('switched');
      expect(summaryCalls).toBe(c.expectCalls);

      const ev = sent
        .filter(
          (f): f is Extract<(typeof sent)[number], { type: 'oar.worker' }> =>
            f.type === 'oar.worker',
        )
        .filter((f) => f.sessionId === sessionId && f.runEpoch === 2)
        .at(-1);
      expect(ev).toBeDefined();
      expect(ev?.accountId).toBe('acct-b');
      expect(ev?.promptOrigin).toEqual({ kind: 'automation', source: 'quota-switched' });
      if (c.expectCalls === 1 && c.mode === 'ok') {
        expect(String(ev?.prompt)).toContain(c.marker);
      } else {
        expect(String(ev?.prompt)).not.toContain(c.marker);
        expect(String(ev?.prompt).length).toBeGreaterThan(40);
      }
    });
  }
});
