import { ASK_USER_QUESTION_KIND, quickRepliesRowId, transcriptPromptRowId } from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  coordinatorInput,
  machine,
  message,
  session,
  todo,
  tokenUsage,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newestMessagePage } from '../src/services/conversations/message-page.js';
import { channelUsageSummary } from '../src/services/coordinator/coordinator-context.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { listTasks } from '../src/services/tasks/tasks.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { ownershipOf } from '../src/system/owner-state.js';
import { bootServer, insertMachine, postProject, type TestServer } from './helpers.js';

function seedThread(
  s: TestServer,
  id: string,
  opts: { archivedAt?: number | null; projectId?: string | null } = {},
): string {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: opts.projectId ?? null,
      title: `Thread ${id}`,
      createdAt: now,
      updatedAt: now,
      archivedAt: opts.archivedAt ?? null,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
  return chiefRow.id;
}

function trackSqliteReads<T>(fn: () => T): {
  result: T;
  queries: Array<{ sql: string; rows: number }>;
} {
  const queries: Array<{ sql: string; rows: number }> = [];
  const origPrepare = Database.prototype.prepare;
  const spy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
    this: Database.Database,
    sqlText: string,
  ) {
    const stmt = origPrepare.call(this, sqlText);
    const origAll = stmt.all;
    const origGet = stmt.get;
    stmt.all = ((...args: unknown[]) => {
      const out = Reflect.apply(origAll, stmt, args);
      queries.push({ sql: String(sqlText), rows: Array.isArray(out) ? out.length : 0 });
      return out;
    }) as typeof stmt.all;
    stmt.get = ((...args: unknown[]) => {
      const out = Reflect.apply(origGet, stmt, args);
      queries.push({ sql: String(sqlText), rows: out === undefined ? 0 : 1 });
      return out;
    }) as typeof stmt.get;
    return stmt;
  });
  try {
    const result = fn();
    return { result, queries };
  } finally {
    spy.mockRestore();
  }
}

describe('M2b F9: query amplification remediation across tasks, ownership, message-page, usage, and OAR append', () => {
  test('listTasks filters pending standalone ask_user_question cards in SQL without deserializing historical assistant messages or crashing on corrupt rows', () => {
    const s = bootServer();
    seedThread(s, 'thread-ask-sql');
    const base = 1_700_000_000_000;

    for (let i = 0; i < 200; i += 1) {
      s.db
        .insert(chiefMessage)
        .values({
          id: `msg-normal-${i}`,
          threadId: 'thread-ask-sql',
          role: 'assistant',
          content: `Regular assistant answer #${i} mentioning pending work and ask_user_question in prose.`,
          createdAt: base + i,
        })
        .run();
    }

    for (let i = 0; i < 20; i += 1) {
      s.db
        .insert(chiefMessage)
        .values({
          id: `msg-answered-${i}`,
          threadId: 'thread-ask-sql',
          role: 'assistant',
          content: JSON.stringify({
            kind: ASK_USER_QUESTION_KIND,
            requestId: `answered-${i}`,
            status: i % 2 === 0 ? 'answered' : 'cancelled',
            answers: null,
            questions: [
              {
                header: 'Old pending item',
                question: 'Is this pending?',
                options: [{ label: 'Yes' }],
              },
            ],
          }),
          createdAt: base + 1000 + i,
        })
        .run();
    }

    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-forwarded-pending',
        threadId: 'thread-ask-sql',
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'req-forwarded',
          status: 'pending',
          answers: null,
          forwardedFrom: { todoId: 'todo-1', buildId: 'build-1', requestId: 'req-1' },
          questions: [{ header: 'Forwarded', question: 'Forward?', options: [{ label: 'Ok' }] }],
        }),
        createdAt: base + 2000,
      })
      .run();

    s.db.run(
      sql`INSERT INTO chief_message (id, threadId, role, content, createdAt) VALUES (${'msg-corrupt-raw'}, ${'thread-ask-sql'}, ${'assistant'}, ${'"{not-valid-json pending ask_user_question'}, ${base + 2050})`,
    );

    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-standalone-1',
        threadId: 'thread-ask-sql',
        role: 'assistant',
        content: JSON.stringify({
          kind: ASK_USER_QUESTION_KIND,
          requestId: 'req-standalone-1',
          status: 'pending',
          answers: null,
          questions: [{ header: 'First', question: 'Pick A?', options: [{ label: 'A' }] }],
        }),
        createdAt: base + 3000,
      })
      .run();

    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-standalone-2',
        threadId: 'thread-ask-sql',
        role: 'assistant',
        content: JSON.stringify({
          status: 'pending',
          answers: null,
          questions: [{ header: 'Second', question: 'Pick B?', options: [{ label: 'B' }] }],
          requestId: 'req-standalone-2',
          kind: ASK_USER_QUESTION_KIND,
        }),
        createdAt: base + 3001,
      })
      .run();

    const { result, queries } = trackSqliteReads(() =>
      listTasks(s.svc, s.team.id, { sectionedOnly: true }),
    );

    const chiefMsgRowsRead = queries
      .filter((q) => /from\s+"?chief_message"?\b/i.test(q.sql))
      .reduce((sum, q) => sum + q.rows, 0);
    expect(chiefMsgRowsRead).toBe(2);

    const questionIds = result.entries
      .filter((entry) => entry.kind === 'question')
      .map((entry) => entry.requestId);
    expect(questionIds).toEqual(['req-standalone-1', 'req-standalone-2']);
  });

  test('listTasks batches ownershipsOf, deduplicates activeOrchestrationTodoIds, and calls liveOwnershipWakes at most once per failed todo', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app, 'Ownership Batching');
    seedThread(s, 'thread-ownership');
    const machineId = insertMachine(s, { name: 'runner-own' });
    const now = 1_750_000_000_000;

    for (let i = 0; i < 15; i += 1) {
      const sid = `worker-own-${i}`;
      s.db
        .insert(session)
        .values({
          id: sid,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          machineId,
          status: 'active',
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          createdAt: now - 1000,
          updatedAt: now - 500,
        })
        .run();
      const created = createTodo(s.svc, {
        teamId: s.team.id,
        projectId,
        title: `Worker ${i}`,
        spec: 'spec',
        createdBy: s.user.id,
        ownerId: s.user.id,
      });
      s.db
        .update(todo)
        .set({
          phase: i === 0 ? 'needs_input' : 'building',
          latestBuildId: sid,
          phaseAt: now - 500,
        })
        .where(eq(todo.id, created.id))
        .run();
      if (i === 1) {
        s.db
          .insert(message)
          .values({
            id: 'worker-q-1',
            conversationId: sid,
            role: 'assistant',
            content: {
              kind: ASK_USER_QUESTION_KIND,
              requestId: 'wq-1',
              status: 'pending',
              answers: null,
              questions: [{ header: 'Need', question: 'Confirm?', options: [] }],
            },
            createdAt: now - 100,
          })
          .run();
      }
    }

    const failedTodo = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Failed Todo',
      spec: 'spec',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const failedSid = 'worker-failed-settled';
    s.db
      .insert(session)
      .values({
        id: failedSid,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        machineId,
        status: 'failed',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        createdAt: now - 2000,
        updatedAt: now - 1000,
      })
      .run();
    const failedPhaseAt = now - 1000;
    s.db
      .update(todo)
      .set({
        phase: 'failed',
        latestBuildId: failedSid,
        phaseAt: failedPhaseAt,
        coordinatorTurn: {
          stepId: 'ended-wake-step',
          workKey: `failed:${failedSid}:${failedPhaseAt}`,
        },
      })
      .where(eq(todo.id, failedTodo.id))
      .run();

    const orchestratingTodo = createTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Starting Todo',
      spec: 'spec',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'orch-input-1',
        threadId: 'thread-ownership',
        stepId: 'orch-step-1',
        kind: 'initial',
        ownerMessageIds: [],
        content: `Run task\n\n编排请求：[${orchestratingTodo.id}]`,
        state: 'pending',
        createdAt: now - 200,
      })
      .run();

    const { result, queries } = trackSqliteReads(() =>
      listTasks(s.svc, s.team.id, { sectionedOnly: true, now }),
    );

    const pendingQuestionQueries = queries.filter(
      (q) =>
        /from\s+"?chief_message"?\b/i.test(q.sql) &&
        /json_extract/i.test(q.sql) &&
        !/forwardedFrom/i.test(q.sql),
    );
    const watchWakeQueries = queries.filter(
      (q) =>
        /from\s+"?coordinator_input"?\b/i.test(q.sql) &&
        /like/i.test(q.sql) &&
        !/inner join/i.test(q.sql),
    );
    const orchestrationQueries = queries.filter(
      (q) =>
        /from\s+"?coordinator_input"?\b/i.test(q.sql) &&
        /inner join\s+"?chief_thread"?\b/i.test(q.sql),
    );

    expect(pendingQuestionQueries.length).toBe(1);
    expect(watchWakeQueries.length).toBe(1);
    expect(orchestrationQueries.length).toBe(1);

    const rowsById = new Map(
      s.db
        .select()
        .from(todo)
        .all()
        .map((row) => [row.id, row]),
    );
    for (const entry of result.entries) {
      if (entry.kind !== 'todo') continue;
      const rawRow = rowsById.get(entry.id);
      expect(rawRow).toBeDefined();
      expect(entry.owner).toBe(ownershipOf(s.db, rawRow!, now)?.owner ?? null);
    }
    const failedEntry = result.entries.find(
      (entry) => entry.kind === 'todo' && entry.id === failedTodo.id,
    );
    expect(failedEntry?.kind === 'todo' ? failedEntry.owner : null).toBe('owner');
  });

  test('newestMessagePage bounds coordinator_input reads while preserving straddling, quick-reply, exact-boundary, and pending turns', () => {
    const s = bootServer();
    seedThread(s, 'thread-page-bound');

    for (let i = 1; i <= 300; i += 1) {
      s.db
        .insert(coordinatorInput)
        .values({
          id: `old-ci-${i}`,
          threadId: 'thread-page-bound',
          stepId: `old-step-${i}`,
          kind: 'initial',
          ownerMessageIds: [],
          content: `[trigger:user] Old historical prompt #${i}`,
          state: 'released',
          createdAt: i,
        })
        .run();
    }

    s.db
      .insert(coordinatorInput)
      .values([
        {
          id: 'ci-straddle',
          threadId: 'thread-page-bound',
          stepId: 'straddle-turn',
          kind: 'initial',
          ownerMessageIds: [],
          content: '[trigger:user] Straddling turn',
          state: 'released',
          createdAt: 995,
        },
        {
          id: 'ci-qr',
          threadId: 'thread-page-bound',
          stepId: 'qr-turn',
          kind: 'initial',
          ownerMessageIds: [],
          content: '[trigger:user] Quick replies turn',
          state: 'released',
          createdAt: 990,
        },
        {
          id: 'ci-exact-no-msg',
          threadId: 'thread-page-bound',
          stepId: 'exact-no-msg',
          kind: 'initial',
          ownerMessageIds: [],
          content: '[trigger:user] Exact boundary without message',
          state: 'released',
          createdAt: 1000,
        },
        {
          id: 'ci-in-range',
          threadId: 'thread-page-bound',
          stepId: 'in-range-turn',
          kind: 'initial',
          ownerMessageIds: [],
          content: '[trigger:user] In range turn',
          state: 'released',
          createdAt: 1010,
        },
        {
          id: 'ci-pending-future',
          threadId: 'thread-page-bound',
          stepId: 'pending-future',
          kind: 'initial',
          ownerMessageIds: [],
          content: '[trigger:user] Pending future turn',
          state: 'pending',
          createdAt: 1050,
        },
      ])
      .run();

    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'straddle-turn-work',
          threadId: 'thread-page-bound',
          role: 'assistant',
          content: 'work output from straddling turn',
          createdAt: 1000,
        },
        {
          id: quickRepliesRowId('qr-turn'),
          threadId: 'thread-page-bound',
          role: 'assistant',
          content: 'quick replies',
          createdAt: 1005,
        },
        {
          id: 'in-range-turn-reply',
          threadId: 'thread-page-bound',
          role: 'assistant',
          content: 'reply in range',
          createdAt: 1020,
        },
      ])
      .run();

    const { result: latestPage, queries: latestQueries } = trackSqliteReads(() =>
      newestMessagePage(s.db, chiefMessage, 'thread-page-bound', {
        limit: 10,
        hasExplicitLimit: true,
      }),
    );

    const ciRowsLatest = latestQueries
      .filter((q) => /from\s+"?coordinator_input"?\b/i.test(q.sql))
      .reduce((sum, q) => sum + q.rows, 0);
    expect(ciRowsLatest).toBeLessThanOrEqual(10);

    const latestIds = latestPage.messages.map((m) => m.id);
    expect(latestIds).toContain(transcriptPromptRowId('straddle-turn'));
    expect(latestIds).toContain(transcriptPromptRowId('qr-turn'));
    expect(latestIds).toContain(transcriptPromptRowId('in-range-turn'));
    expect(latestIds).toContain(transcriptPromptRowId('pending-future'));
    expect(latestIds).not.toContain(transcriptPromptRowId('exact-no-msg'));
    expect(latestIds).not.toContain(transcriptPromptRowId('old-step-1'));

    const { result: beforePage, queries: beforeQueries } = trackSqliteReads(() =>
      newestMessagePage(s.db, chiefMessage, 'thread-page-bound', {
        before: 'in-range-turn-reply',
        limit: 10,
        hasExplicitLimit: true,
      }),
    );

    const ciRowsBefore = beforeQueries
      .filter((q) => /from\s+"?coordinator_input"?\b/i.test(q.sql))
      .reduce((sum, q) => sum + q.rows, 0);
    expect(ciRowsBefore).toBeLessThanOrEqual(10);

    const beforeIds = beforePage.messages.map((m) => m.id);
    expect(beforeIds).toContain(transcriptPromptRowId('straddle-turn'));
    expect(beforeIds).toContain(transcriptPromptRowId('qr-turn'));
    expect(beforeIds).not.toContain(transcriptPromptRowId('pending-future'));
    expect(beforeIds).not.toContain(transcriptPromptRowId('exact-no-msg'));
  });

  test('channelUsageSummary aggregates chief_turn_usage in SQL with exact engine order, model dedup, and empty-thread parity', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app, 'Empty Usage Channel');
    const chiefId = seedThread(s, 'thread-usage-active');
    seedThread(s, 'thread-usage-archived', { archivedAt: 100 });
    seedThread(s, 'thread-usage-empty', { projectId });
    const chiefRow = { id: chiefId, teamId: s.team.id };

    const turnEntries = [
      {
        stepId: 'st-1',
        threadId: 'thread-usage-active',
        model: 'anthropic/claude-haiku-4-5',
        createdAt: 10,
      },
      {
        stepId: 'st-2',
        threadId: 'thread-usage-active',
        model: 'swe-2',
        createdAt: 15,
      },
      {
        stepId: 'st-3',
        threadId: 'thread-usage-archived',
        model: 'claude-code/claude-opus-5-5',
        createdAt: 20,
      },
      {
        stepId: 'st-4',
        threadId: 'thread-usage-active',
        model: 'devin/swe-2',
        createdAt: 25,
      },
      {
        stepId: 'st-5',
        threadId: 'thread-usage-active',
        model: 'anthropic/claude-haiku-4-5',
        createdAt: 30,
      },
    ];
    for (let i = 0; i < 195; i += 1) {
      turnEntries.push({
        stepId: `st-bulk-${i}`,
        threadId: i % 2 === 0 ? 'thread-usage-active' : 'thread-usage-archived',
        model: i % 2 === 0 ? 'anthropic/claude-haiku-4-5' : 'claude-code/claude-opus-5-5',
        createdAt: 12 + (i % 10),
      });
    }
    s.db
      .insert(chiefTurnUsage)
      .values(
        turnEntries.map((entry) => ({
          ...entry,
          input: 100,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          firstReportAt: entry.createdAt,
        })),
      )
      .run();

    s.db
      .insert(tokenUsage)
      .values({
        buildId: 'thread-usage-active',
        model: 'openai/gpt-5',
        input: 500,
        output: 200,
      })
      .run();

    expect(channelUsageSummary(s.db, chiefRow, 'thread-usage-empty')).toBeNull();

    const { result: teamUsage, queries } = trackSqliteReads(() =>
      channelUsageSummary(s.db, chiefRow),
    );
    const turnUsageRowsRead = queries
      .filter((q) => /from\s+"?chief_turn_usage"?\b/i.test(q.sql))
      .reduce((sum, q) => sum + q.rows, 0);
    expect(turnUsageRowsRead).toBeLessThanOrEqual(5);

    expect(teamUsage).not.toBeNull();
    expect(teamUsage?.turns).toBe(200);
    expect(teamUsage?.engines).toEqual(['Cairn', 'Claude Code', 'Devin']);
    expect(teamUsage?.latest?.engine).toBe('Cairn');
    expect(teamUsage?.latest?.model?.raw).toBe('anthropic/claude-haiku-4-5');
    expect(teamUsage?.models?.map((m) => m.raw)).toEqual([
      'anthropic/claude-haiku-4-5',
      'devin/swe-2',
      'claude-code/claude-opus-5-5',
      'openai/gpt-5',
    ]);
    expect(teamUsage?.rows).toHaveLength(1);

    const singleUsage = channelUsageSummary(s.db, chiefRow, 'thread-usage-active');
    expect(singleUsage?.turns).toBe(102);
    expect(singleUsage?.engines).toEqual(['Cairn', 'Devin']);
  });

  test('POST /api/machine/oar/sessions/:id/append hoists sessionRow outside acceptedRecords loop and respects stopping status', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'runner-append-hoist' });
    const token = 'machine-token-hoist';
    s.db
      .update(machine)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machine.id, machineId))
      .run();

    const store = oarStreamStoreOf(s.ctx);
    const created = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      machineId,
    });
    s.db.update(session).set({ status: 'active' }).where(eq(session.id, created.id)).run();

    const batch = Array.from({ length: 25 }, (_, index) => ({
      oarSeq: index,
      at: Date.now() + index,
      kind: 'assistant' as const,
      payload: { text: `chunk-${index}` },
    }));

    const prepareSpy = vi.spyOn(Database.prototype, 'prepare');
    const res = await s.app.request(`/api/machine/oar/sessions/${created.id}/append`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: created.id,
        runEpoch: 1,
        records: batch,
      }),
    });
    const sqlCalls = prepareSpy.mock.calls.map(([sqlText]) => String(sqlText));
    prepareSpy.mockRestore();

    expect(res.status).toBe(200);
    const sessionSelects = sqlCalls.filter((q) => /select[\s\S]*from\s+"?session"?\b/i.test(q));
    expect(sessionSelects.length).toBeLessThanOrEqual(3);

    s.db.update(session).set({ status: 'stopping' }).where(eq(session.id, created.id)).run();
    const stopSpy = vi.spyOn(Database.prototype, 'prepare');
    const stopRes = await s.app.request(`/api/machine/oar/sessions/${created.id}/append`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: created.id,
        runEpoch: 1,
        records: [
          {
            oarSeq: 25,
            at: Date.now() + 100,
            kind: 'lifecycle',
            payload: {
              event: 'input_delivery',
              clientMessageId: 'cm-stopped',
              outcome: 'landed',
            },
          },
        ],
      }),
    });
    const stopSqlCalls = stopSpy.mock.calls.map(([sqlText]) => String(sqlText));
    stopSpy.mockRestore();

    expect(stopRes.status).toBe(200);
    const followupQueries = stopSqlCalls.filter((q) => /oar_followup/i.test(q));
    expect(followupQueries).toEqual([]);
  });
});
