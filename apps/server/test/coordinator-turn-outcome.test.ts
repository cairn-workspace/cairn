import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { coordinatorTurnOutcome } from '../src/db/schema.js';
import { isStrictNoop } from '../src/lib/noop.js';
import { formatWakeFactText } from '../src/prompts/coordinator-wakes.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  createNoActionNeededTool,
  createReplyToOwnerTool,
} from '../src/services/coordinator/communication-tools.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import {
  listTurnOutcomes,
  NO_ACTION_REASONS,
  readTurnOutcomeKind,
  reduceTurnOutcome,
} from '../src/services/coordinator/turn-outcome.js';
import { formatCoordinatorWakeSnapshot } from '../src/services/schedules/wake-state-snapshot.js';
import { bootServer } from './helpers.js';

describe('coordinator turn outcome and closing tools (#7972)', () => {
  const disposables: Array<() => void> = [];

  afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
  });

  function boot() {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    return s;
  }

  function mountedTools(s: ReturnType<typeof bootServer>, turnId = 'turn-test-1') {
    return buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-outcome-test-session',
      threadId: 'thread-outcome-test',
      turnId: () => turnId,
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
  }

  test('OAR Coordinator mounts reply_to_owner and no_action_needed, and retires notify_owner', () => {
    const s = boot();
    const tools = mountedTools(s);
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('reply_to_owner');
    expect(names).toContain('no_action_needed');
    expect(names).not.toContain('notify_owner');
    expect(tools.find((tool) => tool.name === 'reply_to_owner')?.alwaysLoad).toBe(true);
    expect(tools.find((tool) => tool.name === 'no_action_needed')?.alwaysLoad).toBe(true);
  });

  test('reply_to_owner and no_action_needed write structured outcomes without blocking on missing evidence', async () => {
    const s = boot();
    const replyTool = mountedTools(s, 'turn-reply-a').find((t) => t.name === 'reply_to_owner');
    const silentTool = mountedTools(s, 'turn-silent-a').find((t) => t.name === 'no_action_needed');

    const replyResult = (await replyTool?.invoke({ text: '支付接口的回归已经跑完。' })) as {
      recorded: boolean;
      kind: string;
      verificationState: string;
      guidance?: string;
    };
    expect(replyResult.recorded).toBe(true);
    expect(replyResult.kind).toBe('reply');
    expect(replyResult.verificationState).toBe('reported');
    expect(replyResult.guidance).toBeTruthy();
    expect(readTurnOutcomeKind(s.db, 'turn-reply-a')).toBe('reply');

    const silentResult = (await silentTool?.invoke({ reason: 'nothing_new' })) as {
      recorded: boolean;
      kind: string;
      reason: string;
    };
    expect(silentResult).toMatchObject({
      recorded: true,
      kind: 'no_action',
      reason: 'nothing_new',
    });
    expect(readTurnOutcomeKind(s.db, 'turn-silent-a')).toBe('no_action');

    for (const reason of NO_ACTION_REASONS) {
      const tid = `turn-reason-${reason}`;
      const out = (await mountedTools(s, tid)
        .find((t) => t.name === 'no_action_needed')
        ?.invoke({ reason, evidence: ['probe: exit 0'] })) as { recorded: boolean };
      expect(out.recorded).toBe(true);
      const row = s.db
        .select()
        .from(coordinatorTurnOutcome)
        .where(eq(coordinatorTurnOutcome.turnId, tid))
        .get();
      expect(row?.reason).toBe(reason);
      expect(row?.verificationState).toBe('evidence_attached');
    }
  });

  test('enforces same-turn closing mutex, idempotent retry, and parameter validation', async () => {
    const s = boot();
    const replyTool = mountedTools(s, 'turn-mutex-1').find(
      (tool) => tool.name === 'reply_to_owner',
    );
    const silentTool = mountedTools(s, 'turn-mutex-1').find(
      (tool) => tool.name === 'no_action_needed',
    );

    await expect(Promise.resolve().then(() => replyTool?.invoke({ text: '' }))).rejects.toThrow(
      /non-empty text/,
    );
    await expect(
      Promise.resolve().then(() => silentTool?.invoke({ reason: 'lazy' })),
    ).rejects.toThrow(/reason/);
    expect(readTurnOutcomeKind(s.db, 'turn-mutex-1')).toBeNull();

    await replyTool?.invoke({ text: '结论一' });
    await expect(silentTool?.invoke({ reason: 'nothing_new' })).rejects.toThrow(/already closed/i);
    await expect(replyTool?.invoke({ text: '结论二' })).rejects.toThrow(/already closed/i);

    const retry = (await replyTool?.invoke({ text: '结论一' })) as {
      recorded: boolean;
      duplicate: boolean;
    };
    expect(retry.recorded).toBe(false);
    expect(retry.duplicate).toBe(true);
    expect(s.db.select().from(coordinatorTurnOutcome).all()).toHaveLength(1);

    const reverseSilent = mountedTools(s, 'turn-mutex-2').find(
      (tool) => tool.name === 'no_action_needed',
    );
    const reverseReply = mountedTools(s, 'turn-mutex-2').find(
      (tool) => tool.name === 'reply_to_owner',
    );
    await reverseSilent?.invoke({ reason: 'internal_only' });
    await expect(reverseReply?.invoke({ text: '迟到的回复' })).rejects.toThrow(/already closed/i);
    expect(readTurnOutcomeKind(s.db, 'turn-mutex-2')).toBe('no_action');

    const factoryTool = createReplyToOwnerTool({
      resolveTurn: () => ({ turnId: null, threadId: null }),
      record: () => ({}),
    });
    const silentFactoryTool = createNoActionNeededTool({
      resolveTurn: () => ({ turnId: null, threadId: null }),
      record: () => ({}),
    });
    await expect(Promise.resolve().then(() => factoryTool.invoke({ text: 'hi' }))).rejects.toThrow(
      /turn context/,
    );
    await expect(
      Promise.resolve().then(() => silentFactoryTool.invoke({ reason: 'nothing_new' })),
    ).rejects.toThrow(/turn context/);
  });

  test('readTurnOutcomeKind reads live SQLite without stale process cache, and reducer honors closure', () => {
    const s = boot();
    s.db
      .insert(coordinatorTurnOutcome)
      .values({
        turnId: 'turn-cache-check',
        threadId: 'thread-cache',
        kind: 'no_action',
        reason: 'internal_only',
        createdAt: 1,
      })
      .run();
    expect(readTurnOutcomeKind(s.db, 'turn-cache-check')).toBe('no_action');
    s.db
      .update(coordinatorTurnOutcome)
      .set({ kind: 'reply', text: '更新后的回复' })
      .where(eq(coordinatorTurnOutcome.turnId, 'turn-cache-check'))
      .run();
    expect(readTurnOutcomeKind(s.db, 'turn-cache-check')).toBe('reply');

    const rows = listTurnOutcomes(s.db, 'thread-cache');
    expect(reduceTurnOutcome(rows)).toEqual({ mode: 'reply', texts: ['更新后的回复'] });
    expect(
      reduceTurnOutcome([
        { kind: 'reply', text: '先发一条' },
        { kind: 'no_action', text: null },
      ]),
    ).toEqual({
      mode: 'silent',
      texts: [],
    });
    expect(reduceTurnOutcome([])).toEqual({ mode: 'none', texts: [] });
  });

  test('OAR wake prompts instruct closing tools instead of <noop/> or notify_owner', () => {
    const snapshot = formatCoordinatorWakeSnapshot({
      digest: 'abcdef0123456789',
      tasks: [],
      machines: [],
    });
    expect(snapshot).toContain('reply_to_owner');
    expect(snapshot).toContain('no_action_needed');
    expect(snapshot).toContain('silent by default');
    expect(snapshot).not.toContain('notify_owner');

    const failedFact = formatWakeFactText({
      kind: 'failed',
      ref: 'task-1',
      todoId: 'task-1',
      headlineToken: 'failed',
      ownerShapedDeliverableRule: '',
      errorMessage: 'timeout',
    });
    expect(failedFact).toContain('no_action_needed');
    expect(failedFact).not.toContain('<noop/>');
  });

  test('non-OAR isStrictNoop parsing is unchanged (regression lock)', () => {
    expect(isStrictNoop('<noop/>', { isDirectUserTurn: false })).toBe(true);
    expect(isStrictNoop('<noop/>', { isDirectUserTurn: true })).toBe(false);
    expect(isStrictNoop('正常回复', { isDirectUserTurn: false })).toBe(false);
  });
});
