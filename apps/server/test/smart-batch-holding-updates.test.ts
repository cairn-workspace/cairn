import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  project,
  todo,
} from '../src/db/schema.js';
import { setCoordinatorWake } from '../src/services/coordinator/coordinator-context.js';
import {
  ACTIVE_CHAT_QUIET_WINDOW_MS,
  clearSmartPresenceAndHolding,
  enrichFlushedWakePrompt,
  evaluateSmartPresence,
  flushHeldUpdatesNow,
  getThreadHoldingUpdates,
  isStepHeldBySmartBatch,
  PRESENCE_AWAY_THRESHOLD_MS,
} from '../src/services/coordinator/holding-updates.js';
import { formatHeldUpdatesSummary } from '../src/services/coordinator/holding-updates-summary.js';
import {
  addChiefWatch,
  ensureChief,
  sendChiefMessageFromComposer,
} from '../src/services/coordinator/service.js';
import {
  clearWorkerWakeCoalesceTimers,
  enqueueCoalescedWorkerWake,
} from '../src/services/oar/oar-worker-wake-coalesce.js';
import { recordClientPresence } from '../src/services/tasks/thread-presence.js';
import { bootServer, req, seedRoute, type TestServer } from './helpers.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearWorkerWakeCoalesceTimers();
  setCoordinatorWake(() => {});
  while (cleanups.length > 0) cleanups.pop()?.();
});

function setupThread(server: TestServer, threadId: string) {
  seedRoute(server, 'coordinator', { provider: 'anthropic', modelId: 'claude-sonnet-4-6' });
  const chiefRow = ensureChief(server.svc, server.team.id);
  const projectId = `proj-${threadId}`;
  const now = Date.now();
  server.db
    .insert(project)
    .values({
      id: projectId,
      teamId: server.team.id,
      name: 'Smart Batch Repo',
      repoKind: 'local',
      localPath: '/tmp/smart-batch',
      createdAt: now,
    } as typeof project.$inferInsert)
    .onConflictDoNothing()
    .run();
  server.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: server.user.id,
      teamId: server.team.id,
      projectId,
      title: 'Smart batch test',
      sessionId: `sess-${threadId}`,
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  return { chiefRow, projectId };
}

function seedWatchedTodo(
  server: TestServer,
  opts: {
    id: string;
    projectId: string;
    threadId: string;
    title: string;
    phase: 'building' | 'done' | 'failed' | 'needs_input' | 'waiting_merge';
    seqNum: number;
  },
) {
  const now = Date.now();
  server.db
    .insert(todo)
    .values({
      id: opts.id,
      teamId: server.team.id,
      projectId: opts.projectId,
      title: opts.title,
      phase: opts.phase,
      phaseAt: now,
      seqNum: opts.seqNum,
      latestBuildId: `sess-${opts.id}`,
    })
    .run();
  addChiefWatch(server.svc, {
    teamId: server.team.id,
    todo: server.db.select().from(todo).where(eq(todo.id, opts.id)).get() as never,
    projectName: 'Smart Batch Repo',
    threadId: opts.threadId,
  });
}

function pendingInitialRows(server: TestServer, threadId: string) {
  return server.db
    .select()
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.threadId, threadId),
        eq(coordinatorInput.kind, 'initial'),
        eq(coordinatorInput.state, 'pending'),
      ),
    )
    .all();
}

describe('presence-aware holding_updates smart batching', () => {
  test('Rule 1: window unfocused >30m marks away, holds background wakes, and refocusing marks back and flushes once', () => {
    vi.useFakeTimers();
    const t0 = 1_760_000_000_000;
    vi.setSystemTime(t0);

    const server = bootServer();
    cleanups.push(() => {
      clearSmartPresenceAndHolding(server.db);
      server.dispose();
    });
    const threadId = 'chief-rule1-thread';
    const { projectId } = setupThread(server, threadId);
    const wakeSpy = vi.fn();
    setCoordinatorWake(wakeSpy);

    // Start focused, then unfocus window at t0.
    recordClientPresence(server.db, {
      userId: server.user.id,
      teamId: server.team.id,
      clientId: 'mac-client-1',
      kind: 'desktop',
      focused: true,
      activeThreadId: threadId,
      screenLocked: false,
      systemIdleSec: 0,
      canNotify: true,
      seq: 1,
      automation: false,
    });
    recordClientPresence(server.db, {
      userId: server.user.id,
      teamId: server.team.id,
      clientId: 'mac-client-1',
      kind: 'desktop',
      focused: false,
      activeThreadId: threadId,
      screenLocked: false,
      systemIdleSec: 0,
      canNotify: true,
      seq: 2,
      automation: false,
    });

    // Advance 31 minutes (>30m unfocused) -> must be marked away.
    vi.setSystemTime(t0 + PRESENCE_AWAY_THRESHOLD_MS + 60_000);
    expect(evaluateSmartPresence(server.db, server.user.id, server.team.id).status).toBe('away');

    // Three background workers complete while user is away -> all held in ONE batch, 0 wakes.
    seedWatchedTodo(server, {
      id: 'todo-r1-1',
      projectId,
      threadId,
      title: 'Audit auth routes',
      phase: 'done',
      seqNum: 1,
    });
    seedWatchedTodo(server, {
      id: 'todo-r1-2',
      projectId,
      threadId,
      title: 'Fix migration test',
      phase: 'failed',
      seqNum: 2,
    });
    seedWatchedTodo(server, {
      id: 'todo-r1-3',
      projectId,
      threadId,
      title: 'Update docs',
      phase: 'done',
      seqNum: 3,
    });

    enqueueCoalescedWorkerWake(server.svc, threadId, {
      todoId: 'todo-r1-1',
      sessionId: 'sess-todo-r1-1',
      status: 'completed',
      body: 'Auth routes audited cleanly.',
    });
    enqueueCoalescedWorkerWake(server.svc, threadId, {
      todoId: 'todo-r1-2',
      sessionId: 'sess-todo-r1-2',
      status: 'failed',
      body: 'Migration test failed on column type.',
    });
    enqueueCoalescedWorkerWake(server.svc, threadId, {
      todoId: 'todo-r1-3',
      sessionId: 'sess-todo-r1-3',
      status: 'completed',
      body: 'Docs updated.',
    });

    expect(wakeSpy).toHaveBeenCalledTimes(0);
    expect(pendingInitialRows(server, threadId)).toHaveLength(1);
    const held = getThreadHoldingUpdates(server.db, threadId);
    expect(held).not.toBeNull();
    expect(held?.reason).toBe('away');
    expect(held?.presence).toBe('away');
    expect(held?.heldCount).toBe(3);
    expect(held?.doneCount).toBe(2);
    expect(held?.failedCount).toBe(1);
    expect(held?.events?.map((e) => e.todoId)).toEqual(['todo-r1-1', 'todo-r1-2', 'todo-r1-3']);
    expect(held?.presenceRule).toBe('focus_change');

    // User regains focus -> Rule 1 marks back and immediately flushes ONE catch-up summary.
    vi.setSystemTime(t0 + PRESENCE_AWAY_THRESHOLD_MS + 120_000);
    recordClientPresence(server.db, {
      userId: server.user.id,
      teamId: server.team.id,
      clientId: 'mac-client-1',
      kind: 'desktop',
      focused: true,
      activeThreadId: threadId,
      screenLocked: false,
      systemIdleSec: 0,
      canNotify: true,
      seq: 3,
      automation: false,
    });

    const presenceAfter = evaluateSmartPresence(server.db, server.user.id, server.team.id);
    expect(presenceAfter.status).toBe('active');
    expect(presenceAfter.lastTransition?.to).toBe('back');
    expect(presenceAfter.lastTransition?.rule).toBe('rule1_refocus_after_30m');
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(getThreadHoldingUpdates(server.db, threadId)).toBeNull();
    const flushedReports = server.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'system')))
      .all()
      .map(
        (r) => JSON.parse(String(r.content)) as { kind?: string; todoId?: string; phase?: string },
      )
      .filter((c) => c.kind === 'thread-report');
    expect(flushedReports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ todoId: 'todo-r1-1', phase: 'done' }),
        expect.objectContaining({ todoId: 'todo-r1-2', phase: 'failed' }),
        expect.objectContaining({ todoId: 'todo-r1-3', phase: 'done' }),
      ]),
    );
  });

  test('Rule 2: continuously focused with no activity >30m marks away, flushes at threshold cross, and holds new wakes until return', () => {
    vi.useFakeTimers();
    const t0 = 1_760_010_000_000;
    vi.setSystemTime(t0);

    const server = bootServer();
    cleanups.push(() => {
      clearSmartPresenceAndHolding(server.db);
      server.dispose();
    });
    const threadId = 'chief-rule2-thread';
    const { projectId } = setupThread(server, threadId);
    const wakeSpy = vi.fn();
    setCoordinatorWake(wakeSpy);

    // Focused with initial activity at t0.
    recordClientPresence(server.db, {
      userId: server.user.id,
      teamId: server.team.id,
      clientId: 'mac-client-2',
      kind: 'desktop',
      focused: true,
      activeThreadId: threadId,
      screenLocked: false,
      systemIdleSec: 0,
      canNotify: true,
      seq: 1,
      automation: false,
    });

    // At 29m50s, a sibling worker finishes while another sibling is still running -> held.
    vi.setSystemTime(t0 + PRESENCE_AWAY_THRESHOLD_MS - 10_000);
    seedWatchedTodo(server, {
      id: 'todo-r2-1',
      projectId,
      threadId,
      title: 'Build parser',
      phase: 'done',
      seqNum: 1,
    });
    seedWatchedTodo(server, {
      id: 'todo-r2-2',
      projectId,
      threadId,
      title: 'Run benchmark',
      phase: 'building',
      seqNum: 2,
    });
    enqueueCoalescedWorkerWake(server.svc, threadId, {
      todoId: 'todo-r2-1',
      sessionId: 'sess-todo-r2-1',
      status: 'completed',
      body: 'Parser built.',
    });
    expect(wakeSpy).toHaveBeenCalledTimes(0);
    expect(getThreadHoldingUpdates(server.db, threadId)?.heldCount).toBe(1);

    // At 30m05s, window is STILL focused with no activity (>30m) -> Rule 2 marks away and flushes held summary at threshold cross.
    vi.setSystemTime(t0 + PRESENCE_AWAY_THRESHOLD_MS + 5_000);
    recordClientPresence(server.db, {
      userId: server.user.id,
      teamId: server.team.id,
      clientId: 'mac-client-2',
      kind: 'desktop',
      focused: true,
      activeThreadId: threadId,
      screenLocked: false,
      systemIdleSec: 1_805,
      canNotify: true,
      seq: 2,
      automation: false,
    });

    const awayState = evaluateSmartPresence(server.db, server.user.id, server.team.id);
    expect(awayState.status).toBe('away');
    expect(awayState.lastTransition?.rule).toBe('rule2_focused_idle_30m');
    expect(wakeSpy).toHaveBeenCalledTimes(1);

    // Clear the first flushed input to simulate turn completion, then a new worker completes while still away.
    server.db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).run();
    server.db
      .update(chiefThread)
      .set({ activeRun: null })
      .where(eq(chiefThread.id, threadId))
      .run();
    server.db.update(todo).set({ phase: 'done' }).where(eq(todo.id, 'todo-r2-2')).run();
    server.db.update(chief).set({ watches: [] }).where(eq(chief.teamId, server.team.id)).run();

    vi.setSystemTime(t0 + PRESENCE_AWAY_THRESHOLD_MS + 300_000);
    enqueueCoalescedWorkerWake(server.svc, threadId, {
      todoId: 'todo-r2-2',
      sessionId: 'sess-todo-r2-2',
      status: 'completed',
      body: 'Benchmark finished.',
    });
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(getThreadHoldingUpdates(server.db, threadId)?.reason).toBe('away');

    // User returns with activity (systemIdleSec drops to 0) -> marks back and flushes catch-up summary.
    vi.setSystemTime(t0 + PRESENCE_AWAY_THRESHOLD_MS + 360_000);
    recordClientPresence(server.db, {
      userId: server.user.id,
      teamId: server.team.id,
      clientId: 'mac-client-2',
      kind: 'desktop',
      focused: true,
      activeThreadId: threadId,
      screenLocked: false,
      systemIdleSec: 0,
      canNotify: true,
      seq: 3,
      automation: false,
    });
    expect(evaluateSmartPresence(server.db, server.user.id, server.team.id).status).toBe('active');
    expect(wakeSpy).toHaveBeenCalledTimes(2);
    expect(getThreadHoldingUpdates(server.db, threadId)).toBeNull();
  });

  test('Rule 3 & 1-minute quiet window: user message acts as fallback back, direct reply is NEVER delayed, background wakes hold up to 60s', () => {
    vi.useFakeTimers();
    const t0 = 1_760_020_000_000;
    vi.setSystemTime(t0);

    const server = bootServer();
    cleanups.push(() => {
      clearSmartPresenceAndHolding(server.db);
      server.dispose();
    });
    const threadId = 'chief-rule3-quiet-thread';
    const { projectId } = setupThread(server, threadId);
    const wakeSpy = vi.fn();
    setCoordinatorWake(wakeSpy);

    // Put user in away state via >30m unfocused.
    recordClientPresence(server.db, {
      userId: server.user.id,
      teamId: server.team.id,
      clientId: 'mac-client-3',
      kind: 'desktop',
      focused: false,
      activeThreadId: threadId,
      screenLocked: false,
      systemIdleSec: 0,
      canNotify: true,
      seq: 1,
      automation: false,
    });
    vi.setSystemTime(t0 + PRESENCE_AWAY_THRESHOLD_MS + 10_000);
    expect(evaluateSmartPresence(server.db, server.user.id, server.team.id).status).toBe('away');

    // Rule 3: User sends a message directly -> immediate fallback back signal AND immediate wake (0ms delay).
    sendChiefMessageFromComposer(server.svc, server.team.id, {
      threadId,
      content: 'Can you summarize our API changes?',
      clientMessageId: 'msg-rule3-1',
    });
    const afterMsg = evaluateSmartPresence(server.db, server.user.id, server.team.id);
    expect(afterMsg.status).toBe('active');
    expect(afterMsg.lastTransition?.to).toBe('back');
    expect(afterMsg.lastTransition?.rule).toBe('rule3_user_message');
    expect(wakeSpy).toHaveBeenCalledTimes(1);

    // Clear completed direct user turn so thread is idle again, still inside the 60s quiet window.
    server.db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).run();
    server.db
      .update(chiefThread)
      .set({ activeRun: null })
      .where(eq(chiefThread.id, threadId))
      .run();

    // 10s after user's message: background worker finishes -> MUST be held for remaining 50s quiet window.
    const msgTime = t0 + PRESENCE_AWAY_THRESHOLD_MS + 10_000;
    vi.setSystemTime(msgTime + 10_000);
    seedWatchedTodo(server, {
      id: 'todo-q-1',
      projectId,
      threadId,
      title: 'Lint API package',
      phase: 'done',
      seqNum: 1,
    });
    const wake1 = enqueueCoalescedWorkerWake(server.svc, threadId, {
      todoId: 'todo-q-1',
      sessionId: 'sess-todo-q-1',
      status: 'completed',
      body: 'API lint passed.',
    });
    expect(wake1.deferredMs).toBe(ACTIVE_CHAT_QUIET_WINDOW_MS - 10_000);
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    const heldState = getThreadHoldingUpdates(server.db, threadId);
    expect(heldState?.reason).toBe('active_chat');
    expect(heldState?.flushAt).toBe(msgTime + ACTIVE_CHAT_QUIET_WINDOW_MS);

    // 25s after first message: user sends a second direct message -> MUST wake immediately (0ms delay)!
    vi.setSystemTime(msgTime + 25_000);
    sendChiefMessageFromComposer(server.svc, server.team.id, {
      threadId,
      content: 'Also check the OpenAPI schema.',
      clientMessageId: 'msg-rule3-2',
    });
    expect(wakeSpy).toHaveBeenCalledTimes(2);

    // Advance past quiet window expiry (<= 60s from first held wake) -> background batch flushes ONCE.
    vi.advanceTimersByTime(ACTIVE_CHAT_QUIET_WINDOW_MS);
    expect(wakeSpy).toHaveBeenCalledTimes(3);
    expect(getThreadHoldingUpdates(server.db, threadId)).toBeNull();
  });

  test('adaptive batch summary orders priority groups and switches format at 4+ items', () => {
    const small = formatHeldUpdatesSummary({
      reason: 'active_chat_quiet',
      items: [
        { todoId: 'todo-done-1', title: 'Add unit tests', group: 'done', detail: '14/14 passed' },
        {
          todoId: 'todo-need-1',
          title: 'Merge PR #6938',
          group: 'needs_you',
          detail: 'Waiting for merge approval',
        },
      ],
    });
    expect(small).toContain('[holding_updates:summary reason=active_chat_quiet total=2');
    expect(small).toContain('1–2 concise natural sentences');
    expect(small).toContain('<mark>...</mark>');
    expect(small.indexOf('[Merge PR #6938](todo:todo-need-1)')).toBeLessThan(
      small.indexOf('[Add unit tests](todo:todo-done-1)'),
    );
    expect(small.split('\n')).toHaveLength(1);

    const summary = formatHeldUpdatesSummary({
      reason: 'concurrent_workers',
      items: [
        { todoId: 'todo-done-1', title: 'Add unit tests', group: 'done', detail: '14/14 passed' },
        {
          todoId: 'todo-fail-1',
          title: 'Deploy staging',
          group: 'failed',
          detail: 'Healthcheck returned 503',
        },
        {
          todoId: 'todo-work-1',
          title: 'Build macOS bundle',
          group: 'still_working',
          detail: 'Running cargo release',
        },
        {
          todoId: 'todo-need-1',
          title: 'Merge PR #6938',
          group: 'needs_you',
          detail: 'Waiting for merge approval',
        },
      ],
    });

    expect(summary).toContain('[holding_updates:summary reason=concurrent_workers total=4');
    expect(summary).toContain('done=1 failed=1 still_working=1 needs_you=1');
    expect(summary).toContain('compact heading-free status lines in priority order');
    expect(summary).toContain('[Add unit tests](todo:todo-done-1)');
    expect(summary).toContain('[Deploy staging](todo:todo-fail-1)');
    expect(summary).toContain('[Build macOS bundle](todo:todo-work-1)');
    expect(summary).toContain('[Merge PR #6938](todo:todo-need-1)');
    expect(summary.indexOf('[Merge PR #6938](todo:todo-need-1)')).toBeLessThan(
      summary.indexOf('[Deploy staging](todo:todo-fail-1)'),
    );
    expect(summary.indexOf('[Deploy staging](todo:todo-fail-1)')).toBeLessThan(
      summary.indexOf('[Add unit tests](todo:todo-done-1)'),
    );
    expect(summary.indexOf('[Add unit tests](todo:todo-done-1)')).toBeLessThan(
      summary.indexOf('[Build macOS bundle](todo:todo-work-1)'),
    );
    expect(summary).not.toContain('## Done');
    expect(summary).not.toContain('## Failed');
    expect(summary).not.toContain('## Still working');
    expect(summary).not.toContain('## Needs you');
    expect(summary).toContain('<mark>...</mark>');
    expect(summary).toContain('<replies>[...]</replies>');
    expect(summary.split('\n')).toHaveLength(1);
  });

  test('API exposes holdingUpdates state and explicit flush endpoint drains immediately', async () => {
    vi.useFakeTimers();
    const t0 = 1_760_030_000_000;
    vi.setSystemTime(t0);

    const server = bootServer();
    cleanups.push(() => {
      clearSmartPresenceAndHolding(server.db);
      server.dispose();
    });
    const threadId = 'chief-api-flush-thread';
    const { projectId } = setupThread(server, threadId);
    const wakeSpy = vi.fn();
    setCoordinatorWake(wakeSpy);

    // Trigger active-chat quiet window so worker wake is held.
    sendChiefMessageFromComposer(server.svc, server.team.id, {
      threadId,
      content: 'Working on the release checklist.',
      clientMessageId: 'msg-api-1',
    });
    server.db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).run();
    server.db
      .update(chiefThread)
      .set({ activeRun: null })
      .where(eq(chiefThread.id, threadId))
      .run();

    vi.setSystemTime(t0 + 5_000);
    seedWatchedTodo(server, {
      id: 'todo-api-1',
      projectId,
      threadId,
      title: 'Verify changelog',
      phase: 'done',
      seqNum: 1,
    });
    enqueueCoalescedWorkerWake(server.svc, threadId, {
      todoId: 'todo-api-1',
      sessionId: 'sess-todo-api-1',
      status: 'completed',
      body: 'Changelog verified.',
    });

    // GET /api/conversations/:id/messages includes holdingUpdates.
    const msgRes = await server.app.request(`/api/conversations/${threadId}/messages`);
    expect(msgRes.status).toBe(200);
    const msgJson = (await msgRes.json()) as {
      holdingUpdates?: {
        heldCount: number;
        reason: string;
        doneCount: number;
        presenceRule?: string;
        events?: Array<{ todoId: string; title: string; status: string }>;
      } | null;
    };
    expect(msgJson.holdingUpdates).toMatchObject({
      heldCount: 1,
      doneCount: 1,
      reason: 'active_chat',
      presenceRule: 'rule3_user_message',
      events: [
        expect.objectContaining({
          todoId: 'todo-api-1',
          title: 'Verify changelog',
          status: 'completed',
        }),
      ],
    });

    const flushRes = await req(
      server.app,
      'POST',
      `/api/teams/${server.team.id}/chief/threads/${threadId}/holding-updates/flush`,
      {},
    );
    expect(flushRes.status).toBe(200);
    const flushJson = (await flushRes.json()) as { flushed: boolean };
    expect(flushJson.flushed).toBe(true);
    expect(getThreadHoldingUpdates(server.db, threadId)).toBeNull();
    expect(wakeSpy).toHaveBeenCalledTimes(2);
    expect(flushHeldUpdatesNow(server.svc, threadId, 'manual')).toBe(false);
    const afterRes = await server.app.request(`/api/conversations/${threadId}/messages`);
    const afterJson = (await afterRes.json()) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const reports = afterJson.messages
      .filter((m) => m.role === 'system')
      .map(
        (m) =>
          (typeof m.content === 'string' ? JSON.parse(m.content) : m.content) as {
            kind?: string;
            todoId?: string;
            phase?: string;
          },
      )
      .filter((c) => c.kind === 'thread-report');
    expect(reports).toContainEqual(
      expect.objectContaining({ todoId: 'todo-api-1', phase: 'done' }),
    );
  });

  test('direct user message bypasses held background wake (0ms delay) and flushed prompt carries 4-group summary', () => {
    vi.useFakeTimers();
    const t0 = 1_760_040_000_000;
    vi.setSystemTime(t0);

    const server = bootServer();
    cleanups.push(() => {
      clearSmartPresenceAndHolding(server.db);
      server.dispose();
    });
    const threadId = 'chief-priority-and-enrich-thread';
    const { projectId } = setupThread(server, threadId);
    const wakeSpy = vi.fn();
    setCoordinatorWake(wakeSpy);

    // User posts message at t0 -> quiet window active until t0 + 60s.
    sendChiefMessageFromComposer(server.svc, server.team.id, {
      threadId,
      content: 'Start working on these 4 tasks.',
      clientMessageId: 'msg-prio-1',
    });
    server.db.delete(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).run();
    server.db
      .update(chiefThread)
      .set({ activeRun: null })
      .where(eq(chiefThread.id, threadId))
      .run();

    // Seed 4 tasks across all 4 groups.
    seedWatchedTodo(server, {
      id: 'todo-p-done',
      projectId,
      threadId,
      title: 'Fix login redirect',
      phase: 'done',
      seqNum: 1,
    });
    seedWatchedTodo(server, {
      id: 'todo-p-fail',
      projectId,
      threadId,
      title: 'Run E2E checkout',
      phase: 'failed',
      seqNum: 2,
    });
    seedWatchedTodo(server, {
      id: 'todo-p-work',
      projectId,
      threadId,
      title: 'Compile Rust crate',
      phase: 'building',
      seqNum: 3,
    });
    seedWatchedTodo(server, {
      id: 'todo-p-need',
      projectId,
      threadId,
      title: 'Approve schema change',
      phase: 'needs_input',
      seqNum: 4,
    });

    // At t0 + 10s, 2 workers settle while quiet window is active -> held as ONE batch.
    vi.setSystemTime(t0 + 10_000);
    const w1 = enqueueCoalescedWorkerWake(server.svc, threadId, {
      todoId: 'todo-p-done',
      sessionId: 'sess-todo-p-done',
      status: 'completed',
      body: 'Login redirect fixed and tested.',
    });
    const w2 = enqueueCoalescedWorkerWake(server.svc, threadId, {
      todoId: 'todo-p-fail',
      sessionId: 'sess-todo-p-fail',
      status: 'failed',
      body: 'Checkout spec timed out on payment stub.',
    });
    expect(w2.folded).toBe(true);
    expect(w2.stepId).toBe(w1.stepId);
    expect(isStepHeldBySmartBatch(server.db, threadId, w1.stepId, t0 + 10_000)).toBe(true);

    // At t0 + 20s, user sends a direct question -> NOT held (0ms delay)!
    vi.setSystemTime(t0 + 20_000);
    const direct = sendChiefMessageFromComposer(server.svc, server.team.id, {
      threadId,
      content: 'Quick question: which branch are we targeting?',
      clientMessageId: 'msg-prio-2',
    });
    expect(isStepHeldBySmartBatch(server.db, threadId, direct.result.message.id, t0 + 20_000)).toBe(
      false,
    );
    expect(isStepHeldBySmartBatch(server.db, threadId, w1.stepId, t0 + 20_000)).toBe(true);

    // Flush the held batch and confirm enriched prompt contains all 4 sections.
    expect(flushHeldUpdatesNow(server.svc, threadId, 'active_chat_quiet')).toBe(true);
    const row = server.db
      .select({ content: coordinatorInput.content })
      .from(coordinatorInput)
      .where(eq(coordinatorInput.stepId, w1.stepId))
      .get();
    const enriched = enrichFlushedWakePrompt(server.db, threadId, w1.stepId, row?.content ?? '');
    expect(enriched).toContain('[holding_updates:summary reason=active_chat_quiet total=4');
    expect(enriched).toContain('[Fix login redirect](todo:todo-p-done)');
    expect(enriched).toContain('[Run E2E checkout](todo:todo-p-fail)');
    expect(enriched).toContain('[Compile Rust crate](todo:todo-p-work)');
    expect(enriched).toContain('[Approve schema change](todo:todo-p-need)');
    expect(enriched).not.toContain('## Done');
    expect(enriched).not.toContain('## Failed');
    expect(enriched).not.toContain('## Still working');
    expect(enriched).not.toContain('## Needs you');
    const reports = server.db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'system')))
      .all()
      .map(
        (r) => JSON.parse(String(r.content)) as { kind?: string; todoId?: string; phase?: string },
      )
      .filter((c) => c.kind === 'thread-report');
    expect(reports).toHaveLength(4);
    expect(reports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ todoId: 'todo-p-done', phase: 'done' }),
        expect.objectContaining({ todoId: 'todo-p-fail', phase: 'failed' }),
        expect.objectContaining({ todoId: 'todo-p-work', phase: 'working' }),
        expect.objectContaining({ todoId: 'todo-p-need', phase: 'needs-you' }),
      ]),
    );
  });
});
