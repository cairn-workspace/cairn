import { join } from 'node:path';
import {
  GIT_RECEIPT_STREAM_TYPE,
  HAND_BACK_LABEL,
  oarSessionCreator,
  SYSTEM_INPUT,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  attachment,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  schedule,
  session,
  todo as todoTable,
} from '../src/db/schema.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { syncOarWorkerTodoStatus } from '../src/runtime/oar/worker-todo-sync-lifecycle.js';
import { bootServer, seedResearchProject, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function seedThread(s: TestServer, threadId: string): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
}

function seedPrWatch(s: TestServer, todoId: string, enabled = true): void {
  const now = Date.now();
  s.db
    .insert(schedule)
    .values({
      id: `watch-${todoId}`,
      teamId: s.team.id,
      todoId,
      kind: 'event',
      cron: null,
      at: null,
      tz: 'UTC',
      createdBy: s.user.id,
      prompt: 'Check PR CI status and fix if needed.',
      triggerSpec: {
        source: 'github',
        prSubscription: {
          repo: 'acme/repo',
          prNumber: 42,
          events: ['checks_passed'],
          maxWakes: 5,
          wakeCount: 0,
          debounceMs: 0,
        },
      },
      enabled,
      nextRunAt: now + 60_000,
      createdAt: now,
    })
    .run();
}

async function seedWorkerScenario(
  s: TestServer,
  opts: {
    id: string;
    threadId: string;
    runEpoch?: number;
    dispatchClientMessageId?: string | null;
    hasChanges?: boolean;
    activeWatch?: boolean;
    withAttachment?: boolean;
    userRecords?: Array<{
      kind?: 'user' | 'lifecycle';
      runEpoch?: number;
      payload: Record<string, unknown>;
    }>;
    assistantText: string;
    gitReceipt?: Record<string, unknown>;
    sessionShip?: { state: 'shipped'; target: string; headSha: string; at: number };
  },
) {
  const now = Date.now();
  const project = seedResearchProject(s.db, s.team.id);
  const sessionId = `sess-${opts.id}`;
  const todoId = `todo-${opts.id}`;
  const runEpoch = opts.runEpoch ?? 1;
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'codex',
      status: 'active',
      runEpoch,
      parentChiefThreadId: opts.threadId,
      dispatchClientMessageId: opts.dispatchClientMessageId ?? null,
      ...(opts.sessionShip !== undefined ? { ship: opts.sessionShip } : {}),
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: project.id,
      title: `Task ${opts.id}`,
      spec: 'Ship the pull request',
      phase: 'building',
      phaseAt: now,
      seqNum: 1,
      hasChanges: opts.hasChanges ?? true,
      latestBuildId: sessionId,
    })
    .run();
  if (opts.activeWatch !== false) {
    seedPrWatch(s, todoId, true);
  }
  if (opts.withAttachment === true) {
    s.db
      .insert(attachment)
      .values({
        id: `att-${opts.id}`,
        teamId: s.team.id,
        fileName: 'ci-log.txt',
        mimeType: 'text/plain',
        sizeBytes: 32,
        storageKey: `att-${opts.id}`,
        grantId: `grant-${opts.id}`,
        scope: 'deliverable',
        createdBy: oarSessionCreator(sessionId),
        createdAt: now,
      })
      .run();
  }
  const store = new OarStreamStore({
    db: s.db,
    streamsDir: join(s.dataDir, 'oar-streams'),
  });
  let epochSeq = -1;
  for (const rec of opts.userRecords ?? []) {
    epochSeq += 1;
    await store.append({
      sessionId,
      runEpoch: rec.runEpoch ?? runEpoch,
      records: [
        { oarSeq: epochSeq, at: now + epochSeq, kind: rec.kind ?? 'user', payload: rec.payload },
      ],
    });
  }
  if (opts.gitReceipt !== undefined) {
    epochSeq += 1;
    await store.append({
      sessionId,
      runEpoch,
      records: [
        {
          oarSeq: epochSeq,
          at: now + epochSeq,
          kind: 'tool',
          payload: {
            type: GIT_RECEIPT_STREAM_TYPE,
            ...opts.gitReceipt,
          },
        },
      ],
    });
  }
  epochSeq += 1;
  await store.append({
    sessionId,
    runEpoch,
    records: [
      {
        oarSeq: epochSeq,
        at: now + epochSeq,
        kind: 'assistant',
        payload: { text: opts.assistantText },
      },
    ],
  });
  const deps = { db: s.db, hub: s.hub, user: s.user, store };
  return { deps, sessionId, todoId, runEpoch };
}

describe('automation watch silent completion (#9463)', () => {
  test('automation-started turn that ends still waiting on an active watch emits no Coordinator wake, no chat message, and no surfaced files', async () => {
    const s = bootServer({ authToken: 'tok-auto-silent' });
    disposables.push(() => s.dispose());
    const threadId = 'thread-auto-silent';
    seedThread(s, threadId);

    const { deps, sessionId, runEpoch } = await seedWorkerScenario(s, {
      id: 'auto-silent',
      threadId,
      withAttachment: true,
      userRecords: [
        {
          payload: {
            text: 'Fix the PR checks.',
            clientMessageId: 'req-initial-1',
            origin: { kind: 'user', source: 'coordinator' },
          },
        },
        { kind: 'lifecycle', payload: { event: 'turn_ended', outcome: 'completed' } },
        {
          payload: {
            text: 'CI check failed on PR #42; inspect and fix.',
            clientMessageId: 'schedule-watch-1-1700000000000',
            origin: { kind: 'automation', source: 'schedule' },
          },
        },
        {
          payload: {
            event: 'user_message',
            input: 'CI check failed on PR #42; inspect and fix.',
          },
        },
      ],
      gitReceipt: {
        branch: 'cairn/task-pr-42',
        headSha: 'abc1234',
        ahead: 1,
        files: ['apps/server/src/foo.ts'],
      },
      assistantText:
        'Fixed two CI failures and pushed. Waiting for checks.\n```mermaid\ngraph TD;\nA-->B;\n```',
    });

    const updated = await syncOarWorkerTodoStatus(
      deps,
      {
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runEpoch,
        parentChiefThreadId: threadId,
      },
      'completed',
      { fromStatus: 'active' },
    );

    expect(updated?.phase).toBe('waiting_merge');
    expect(
      s.db.select().from(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).all(),
    ).toHaveLength(0);
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all(),
    ).toHaveLength(0);
  });

  test('owner-started or coordinator-started turn ending with an active watch is still reported and surfaces files as before', async () => {
    const s = bootServer({ authToken: 'tok-owner-watch' });
    disposables.push(() => s.dispose());
    const threadId = 'thread-owner-watch';
    seedThread(s, threadId);

    const { deps, sessionId, runEpoch } = await seedWorkerScenario(s, {
      id: 'owner-watch',
      threadId,
      withAttachment: true,
      userRecords: [
        {
          payload: {
            text: 'Open the PR and watch CI.',
            clientMessageId: 'req-coord-1',
            origin: { kind: 'user', source: 'coordinator' },
          },
        },
      ],
      gitReceipt: {
        branch: 'cairn/task-pr-42',
        headSha: 'def5678',
        ahead: 1,
        files: ['apps/server/src/foo.ts'],
      },
      assistantText: 'Opened PR #42 and armed CI watch.',
    });

    const updated = await syncOarWorkerTodoStatus(
      deps,
      {
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runEpoch,
        parentChiefThreadId: threadId,
      },
      'completed',
      { fromStatus: 'active' },
    );

    expect(updated?.phase).toBe('waiting_merge');
    expect(
      s.db.select().from(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).all(),
    ).toHaveLength(1);
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, threadId)).all().length,
    ).toBeGreaterThan(0);
  });

  test('automation-started turn wakes Coordinator when the watch is gone, merged, needs owner, or hands work back', async () => {
    const cases: Array<{
      id: string;
      activeWatch: boolean;
      hasChanges: boolean;
      assistantText: string;
      gitReceipt?: Record<string, unknown>;
      sessionShip?: { state: 'shipped'; target: string; headSha: string; at: number };
      expectedPhase: string;
    }> = [
      {
        id: 'watch-gone',
        activeWatch: false,
        hasChanges: true,
        assistantText: 'Checks passed and watch disarmed.',
        gitReceipt: { branch: 'cairn/task-1', headSha: 'aaa1111', ahead: 1, files: ['a.ts'] },
        expectedPhase: 'waiting_merge',
      },
      {
        id: 'merged',
        activeWatch: true,
        hasChanges: true,
        assistantText: 'PR merged onto main.',
        gitReceipt: {
          branch: 'main',
          headSha: 'bbb2222',
          ahead: 0,
          pushed: true,
          files: [],
          ship: { state: 'shipped', target: 'main', headSha: 'bbb2222', at: Date.now() },
        },
        sessionShip: { state: 'shipped', target: 'main', headSha: 'bbb2222', at: Date.now() },
        expectedPhase: 'done',
      },
      {
        id: 'needs-owner',
        activeWatch: true,
        hasChanges: true,
        assistantText: 'NEEDS_OWNER: Please approve the deployment secret.',
        gitReceipt: { branch: 'cairn/task-3', headSha: 'ccc3333', ahead: 1, files: ['c.ts'] },
        expectedPhase: 'needs_input',
      },
      {
        id: 'hand-back-part',
        activeWatch: true,
        hasChanges: true,
        assistantText: `${HAND_BACK_LABEL}: Flaky CI job requires coordinator triage\nHAND_BACK_SCOPE: part`,
        gitReceipt: { branch: 'cairn/task-4', headSha: 'ddd4444', ahead: 1, files: ['d.ts'] },
        expectedPhase: 'waiting_merge',
      },
    ];

    for (const item of cases) {
      const s = bootServer({ authToken: `tok-auto-${item.id}` });
      disposables.push(() => s.dispose());
      const threadId = `thread-${item.id}`;
      seedThread(s, threadId);
      const { deps, sessionId, runEpoch } = await seedWorkerScenario(s, {
        id: item.id,
        threadId,
        activeWatch: item.activeWatch,
        hasChanges: item.hasChanges,
        userRecords: [
          {
            payload: {
              text: 'Watch fired.',
              clientMessageId: `schedule-watch-${item.id}-1700000000000`,
              origin: { kind: 'automation', source: 'schedule' },
            },
          },
        ],
        ...(item.gitReceipt !== undefined ? { gitReceipt: item.gitReceipt } : {}),
        ...(item.sessionShip !== undefined ? { sessionShip: item.sessionShip } : {}),
        assistantText: item.assistantText,
      });

      const updated = await syncOarWorkerTodoStatus(
        deps,
        {
          id: sessionId,
          teamId: s.team.id,
          kind: 'worker',
          runEpoch,
          parentChiefThreadId: threadId,
        },
        'completed',
        { fromStatus: 'active' },
      );

      expect(updated?.phase).toBe(item.expectedPhase);
      expect(
        s.db.select().from(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).all(),
      ).toHaveLength(1);
    }
  });

  test('quota auto-resume on an owner turn with an active watch still wakes Coordinator', async () => {
    const s = bootServer({ authToken: 'tok-quota-resume' });
    disposables.push(() => s.dispose());
    const threadId = 'thread-quota-resume';
    seedThread(s, threadId);

    const { deps, sessionId, runEpoch } = await seedWorkerScenario(s, {
      id: 'quota-resume',
      threadId,
      userRecords: [
        {
          payload: {
            text: 'Continue after quota.',
            clientMessageId: 'quota-resume-1',
            origin: SYSTEM_INPUT.quotaResumed,
          },
        },
      ],
      gitReceipt: {
        branch: 'cairn/task-quota',
        headSha: 'eee5555',
        ahead: 1,
        files: ['e.ts'],
      },
      assistantText: 'Finished after quota resume.',
    });

    await syncOarWorkerTodoStatus(
      deps,
      {
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runEpoch,
        parentChiefThreadId: threadId,
      },
      'completed',
      { fromStatus: 'active' },
    );

    expect(
      s.db.select().from(coordinatorInput).where(eq(coordinatorInput.threadId, threadId)).all(),
    ).toHaveLength(1);
  });
});
