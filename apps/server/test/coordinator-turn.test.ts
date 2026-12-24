import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CHIEF_TURN_ERROR_KIND } from '@cairn/shared';
import Database from 'better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { type Db, MIGRATIONS_FOLDER, openMemoryDb } from '../src/db/client.js';
import {
  chiefMessage,
  chiefThread,
  team,
  coordinatorInput as turnTable,
} from '../src/db/schema.js';
import {
  consumeCoordinatorInput,
  pullCoordinatorInput,
} from '../src/services/coordinator/coordinator-inputs.js';
import {
  ASK_PARK_MS,
  createOrGetQuestion,
  holdForQuestion,
} from '../src/services/coordinator/coordinator-questions.js';
import {
  answerChiefQuestion,
  retryFailedChiefTurns,
  sendChiefMessage,
} from '../src/services/coordinator/service.js';
import { createScheduler } from '../src/services/schedules/scheduler.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { bootServer, req } from './helpers.js';
import { migrateAll, migrateUpTo } from './migrate-helpers.js';
import { seedOwnerMessage } from './owner-message.js';

const DAY = 86_400_000;

function snapshotWorld() {
  const db = openMemoryDb();
  db.insert(team)
    .values([
      { id: 'a', name: 'A', createdAt: 0 },
      { id: 'b', name: 'B', createdAt: 0 },
    ])
    .run();
  return db;
}

function putSnapshot(db: Db, id: string, capturedAt = 1, teamId = 'a', payload = '{}') {
  db.run(sql`INSERT INTO coordinator_turn_snapshot
    (turnId, teamId, sourceTraceId, schemaVersion, outcome, capturedAt, expiresAt,
     status, reason, redactionCount, payloadBytes, digest, payload)
    VALUES (${id}, ${teamId}, ${id.padEnd(32, '0')}, 1, 'success', ${capturedAt}, ${capturedAt + 30 * DAY},
      'sealed', NULL, 0, ${Buffer.byteLength(payload)},
      ${'a'.repeat(64)}, ${payload})`);
}

function snapshotIds(db: Db) {
  return db
    .all<{ turnId: string }>(sql`SELECT turnId FROM coordinator_turn_snapshot ORDER BY turnId`)
    .map((row) => row.turnId);
}

describe('step.ownerMessageIds and static attribution', () => {
  registerChiefHarness();

  const deps = () => ({ db: H.s.db, hub: H.s.hub, user: H.s.user, machineHub: H.s.machineHub });
  const steps = () =>
    H.s.db.select().from(turnTable).where(eq(turnTable.threadId, H.threadId)).all();
  const stepOf = (id: string) =>
    H.s.db.select().from(turnTable).where(eq(turnTable.stepId, id)).get()!;
  const owners = (id: string) => stepOf(id).ownerMessageIds;
  const QUESTIONS = [{ header: 'scope', question: 'Which pages?', options: [] }];

  function send(content: string) {
    return sendChiefMessage(deps(), H.teamId, { threadId: H.threadId, content }).message.id;
  }

  function claim(id: string) {
    H.s.db
      .update(turnTable)
      .set({ state: 'consumed', entryId: '1' })
      .where(eq(turnTable.stepId, id))
      .run();
  }

  function finish(id: string) {
    H.s.db
      .update(turnTable)
      .set({ state: 'released', entryId: null })
      .where(eq(turnTable.stepId, id))
      .run();
    H.s.db.update(chiefThread).set({ activeRun: null }).where(eq(chiefThread.id, H.threadId)).run();
  }

  function ageQuestion(requestId: string) {
    H.s.db
      .update(chiefMessage)
      .set({ createdAt: Date.now() - ASK_PARK_MS - 1 })
      .where(eq(chiefMessage.id, requestId))
      .run();
  }

  test('T1 an owner message starts a turn citing that message', () => {
    const id = send('修登录页');
    expect(owners(id)).toEqual([id]);
  });

  test('T2 native steering attributes the owner only after its exact durable receipt', () => {
    const first = send('修登录页');
    claim(first);
    const second = seedOwnerMessage(H.s.db, H.threadId, '只改 Safari');
    H.s.db
      .insert(turnTable)
      .values({
        id: second,
        threadId: H.threadId,
        stepId: first,
        kind: 'steer',
        ownerMessageIds: [second],
        content: '只改 Safari',
        state: 'pending',
        attempt: 1,
        createdAt: Date.now(),
      })
      .run();
    expect(owners(first)).toEqual([first]);
    expect(pullCoordinatorInput(H.s.db, first, 'test:2')?.id).toBe(second);
    consumeCoordinatorInput(H.s.db, second, 'test:2', '4');
    expect(owners(first)).toEqual([first, second]);
  });

  test('T3 a queued owner message becomes its own turn citing itself', () => {
    const first = send('修登录页');
    const second = send('再改 README');
    expect(owners(first)).toEqual([first]);
    expect(owners(second)).toEqual([second]);
  });

  test('T4 a retry re-runs the failed turn and still cites its owner message', () => {
    const anchor = send('修登录页');
    finish(anchor);
    H.s.db
      .insert(chiefMessage)
      .values({
        id: `chief-err-${anchor}`,
        threadId: H.threadId,
        role: 'system',
        content: JSON.stringify({ kind: CHIEF_TURN_ERROR_KIND, message: 'Request timed out.' }),
        createdAt: Date.now(),
      })
      .run();
    retryFailedChiefTurns(deps(), H.teamId, H.threadId);
    const rerun = steps().find((row) => row.stepId !== anchor)!;
    expect(owners(rerun.stepId)).toEqual([anchor]);
  });

  test('T5 an owner answer given while the asking turn runs is added to that turn', () => {
    const asker = send('修计数');
    claim(asker);
    createOrGetQuestion(
      { db: H.s.db },
      { threadId: H.threadId, requestId: 'ask-t5', questions: QUESTIONS, askedFor: [asker] },
    );
    answerChiefQuestion(deps(), H.teamId, {
      threadId: H.threadId,
      requestId: 'ask-t5',
      answers: [{ header: 'scope', text: '只改看板页' }],
    });
    expect(owners(asker)).toEqual([asker, 'ask-t5']);
  });

  test('T6 a parked answer resumes a new turn citing askedFor and the answer, after the asking step finished', async () => {
    const asker = send('修计数');
    claim(asker);
    createOrGetQuestion(
      { db: H.s.db },
      { threadId: H.threadId, requestId: 'ask-t6', questions: QUESTIONS, askedFor: [asker] },
    );
    ageQuestion('ask-t6');
    await holdForQuestion({ db: H.s.db }, { threadId: H.threadId, requestId: 'ask-t6', holdMs: 0 });
    finish(asker);
    answerChiefQuestion(deps(), H.teamId, {
      threadId: H.threadId,
      requestId: 'ask-t6',
      answers: [{ header: 'scope', text: '只改看板页' }],
    });
    const resumed = steps().find((row) => row.stepId !== asker)!;
    expect(owners(resumed.stepId)).toEqual([asker, 'ask-t6']);
  });

  test('T6 a question parked before askedFor existed resumes citing only the answer', async () => {
    const asker = send('修计数');
    claim(asker);
    createOrGetQuestion(
      { db: H.s.db },
      { threadId: H.threadId, requestId: 'ask-old', questions: QUESTIONS, askedFor: [asker] },
    );
    const row = H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-old')).get()!;
    const { askedFor: _dropped, ...legacy } = JSON.parse(String(row.content)) as Record<
      string,
      unknown
    >;
    H.s.db
      .update(chiefMessage)
      .set({ content: JSON.stringify(legacy) })
      .where(eq(chiefMessage.id, 'ask-old'))
      .run();
    ageQuestion('ask-old');
    await holdForQuestion(
      { db: H.s.db },
      { threadId: H.threadId, requestId: 'ask-old', holdMs: 0 },
    );
    finish(asker);
    answerChiefQuestion(deps(), H.teamId, {
      threadId: H.threadId,
      requestId: 'ask-old',
      answers: [{ header: 'scope', text: '只改看板页' }],
    });
    const resumed = steps().find((s) => s.stepId !== asker)!;
    expect(owners(resumed.stepId)).toEqual(['ask-old']);
  });

  test('T8 an orchestration request cites no owner message', async () => {
    const task = createTodo(H.s, {
      teamId: H.teamId,
      projectId: H.projectId,
      title: '',
      spec: '把登录页改成邮箱登录',
      createdBy: H.userId,
      ownerId: H.userId,
    });
    const res = await req(H.s.app, 'POST', `/api/todos/${task.id}/orchestrate`);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { thread: { id: string }; message: { id: string } };
    const turn = H.s.db
      .select()
      .from(turnTable)
      .where(eq(turnTable.threadId, body.thread.id))
      .all()[0]!;
    expect(turn.ownerMessageIds).toEqual([]);
  });

  test('static: every enqueueChiefStep call passes ownerMessageIds and never infers owners', () => {
    const services = join(import.meta.dirname, '../src/services');
    const sources = readdirSync(services)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => ({ f, text: readFileSync(join(services, f), 'utf8') }));

    for (const { f, text } of sources) {
      for (const match of text.matchAll(/enqueueChiefStep\(deps, [^,]+, \{([\s\S]*?)\n\s*\}\)/g)) {
        expect(match[1], f).toContain('ownerMessageIds');
      }
      expect(text, f).not.toMatch(/ASK_RESUME_STEP_PREFIX|turnAnchorMessageId|turnOwnerAnswerIds/);
      expect(text, f).not.toMatch(/answeredAt \?\? 0\) >= /);
    }
  });
});

describe('coordinator turn snapshots', () => {
  test('snapshot upgrade keeps payloads readable by both releases and removes the old GC event', () => {
    const directory = makeTestTempDir('snapshot-upgrade-');
    const sqlite = new Database(join(directory, 'db.sqlite'));
    try {
      migrateUpTo(sqlite, directory, '0144_github_label_isolation');
      sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('a', 'A', 0)");
      sqlite.exec("INSERT INTO project (id, teamId, name) VALUES ('p', 'a', 'Before')");
      migrateUpTo(sqlite, directory, '0145_coordinator_turn_snapshot');
      sqlite.exec(`INSERT INTO coordinator_turn_snapshot
        (turnId, teamId, sourceTraceId, schemaVersion, outcome, capturedAt, expiresAt,
         status, reason, redactionCount, payloadBytes, digest, payload)
        VALUES ('s', 'a', '${'1'.repeat(32)}', 1, 'success', 1, ${1 + 30 * DAY},
          'sealed', NULL, 0, 17, '${'a'.repeat(64)}', '{"name":"Before"}')`);
      sqlite.exec(`INSERT INTO due_event (id, kind, dueAt, intervalMs, attempts, lastError)
        VALUES ('gc:coordinator-snapshots', 'coordinator-snapshot-gc', 0, ${DAY}, 0, NULL)`);
      migrateAll(sqlite);
      sqlite.exec("UPDATE project SET name = 'After' WHERE id = 'p'; DELETE FROM project");
      expect(
        sqlite.prepare('SELECT payload, expiresAt FROM coordinator_turn_snapshot').get(),
      ).toEqual({
        payload: '{"name":"Before"}',
        expiresAt: 1 + 30 * DAY,
      });
      expect(
        sqlite
          .prepare(`EXPLAIN QUERY PLAN SELECT id FROM chief_message
          INDEXED BY chief_message_thread_insert_idx WHERE threadId = 't' AND rowid > 100 LIMIT 1`)
          .all(),
      ).toEqual([
        expect.objectContaining({ detail: expect.stringContaining('threadId=? AND rowid>?') }),
      ]);
      expect(
        sqlite.prepare("SELECT id FROM due_event WHERE id = 'gc:coordinator-snapshots'").get(),
      ).toBeUndefined();
      const { entries } = JSON.parse(
        readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
      );
      const at = entries.findIndex((entry: { tag: string }) =>
        entry.tag.endsWith('_coordinator_turn_snapshot'),
      );
      expect(at).toBeGreaterThan(0);
      expect(entries[at].idx).toBe(entries[at - 1].idx + 1);
      expect(entries[at].when).toBeGreaterThan(
        Math.max(...entries.slice(0, at).map((entry: { when: number }) => entry.when)),
      );
    } finally {
      sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('turn and trace identities are independently unique', () => {
    const db = snapshotWorld();
    putSnapshot(db, 'one');
    expect(() => putSnapshot(db, 'one')).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({
          code: expect.stringMatching(/^SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)$/),
        }),
      }),
    );
    expect(() =>
      db.run(sql`INSERT INTO coordinator_turn_snapshot
      SELECT 'two', teamId, sourceTraceId, schemaVersion, outcome, capturedAt, expiresAt,
        status, reason, redactionCount, payloadBytes, digest, payload FROM coordinator_turn_snapshot`),
    ).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({
          code: expect.stringMatching(/^SQLITE_CONSTRAINT_(UNIQUE|PRIMARYKEY)$/),
        }),
      }),
    );
    expect(snapshotIds(db)).toEqual(['one']);
  });

  test('storage rejects oversized UTF-8 payloads, invalid envelopes and inconsistent byte counts', () => {
    const db = snapshotWorld();
    expect(() => putSnapshot(db, 'big', 1, 'a', JSON.stringify('界'.repeat(700_000)))).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      }),
    );
    putSnapshot(db, 'valid');
    for (const assignment of [
      "status = 'collecting'",
      "outcome = 'pending'",
      'schemaVersion = 0',
      'redactionCount = -1',
      'payloadBytes = 1',
      "digest = 'bad'",
      'payload = NULL',
      "status = 'unusable'",
      'expiresAt = capturedAt',
    ]) {
      expect(
        () => db.run(sql.raw(`UPDATE coordinator_turn_snapshot SET ${assignment}`)),
        assignment,
      ).toThrow(
        expect.objectContaining({
          cause: expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
        }),
      );
    }
    expect(snapshotIds(db)).toEqual(['valid']);
  });

  test('unusable rows retain only bounded reason metadata and no payload', () => {
    const db = snapshotWorld();
    putSnapshot(db, 'valid');
    db.run(sql`UPDATE coordinator_turn_snapshot SET status = 'unusable', reason = 'missing_capture',
      payload = NULL, payloadBytes = 0, digest = NULL`);
    expect(db.get(sql`SELECT status, payload, digest FROM coordinator_turn_snapshot`)).toEqual({
      status: 'unusable',
      payload: null,
      digest: null,
    });
    expect(() =>
      db.run(sql`UPDATE coordinator_turn_snapshot SET reason = ${'x'.repeat(129)}`),
    ).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({ code: 'SQLITE_CONSTRAINT_CHECK' }),
      }),
    );
  });

  test('team deletion cascades snapshots without deleting another team history', () => {
    const db = snapshotWorld();
    putSnapshot(db, 'a-turn');
    putSnapshot(db, 'b-turn', 1, 'b');
    db.run(sql`DELETE FROM team WHERE id = 'a'`);
    expect(snapshotIds(db)).toEqual(['b-turn']);
  });

  test('snapshots survive a scheduler run at 256 MiB and 30 days', async () => {
    const server = bootServer();
    const payload = JSON.stringify('x'.repeat(2 * 1024 * 1024 - 2));
    const now = 3650 * DAY;
    server.db.transaction(() => {
      for (let i = 0; i < 129; i++)
        putSnapshot(
          server.db,
          `cap-${String(i).padStart(3, '0')}`,
          now - DAY,
          server.team.id,
          payload,
        );
      putSnapshot(server.db, 'ancient', 1, server.team.id);
    });
    let callback: (() => void | Promise<void>) | undefined;
    const scheduler = createScheduler(server.svc, {
      tickMs: DAY,
      clock: {
        now: () => now,
        setTimer: (cb) => {
          callback = cb;
          return cb;
        },
        clearTimer: () => {},
      },
    });
    try {
      scheduler.start();
      expect(
        server.db.get(sql`SELECT id FROM due_event WHERE kind = 'coordinator-snapshot-gc'`),
      ).toBeUndefined();
      expect(callback).toBeDefined();
      await callback?.();
      expect(snapshotIds(server.db)).toHaveLength(130);
      expect(snapshotIds(server.db)).toContain('ancient');
      expect(snapshotIds(server.db)).toContain('cap-000');
      expect(
        server.db.get(
          sql`SELECT sum(payloadBytes) AS bytes FROM coordinator_turn_snapshot WHERE teamId = ${server.team.id} AND turnId LIKE 'cap-%'`,
        ),
      ).toEqual({ bytes: 129 * Buffer.byteLength(payload) });
      scheduler.stop();
      scheduler.start();
      expect(
        server.db.get(sql`SELECT id FROM due_event WHERE kind = 'coordinator-snapshot-gc'`),
      ).toBeUndefined();
      expect(snapshotIds(server.db)).toHaveLength(130);
    } finally {
      scheduler.stop();
    }
  });

  test('scheduler never registers snapshot cleanup and old snapshots survive every due callback', async () => {
    const server = bootServer();
    let callback: (() => void | Promise<void>) | undefined;
    const now = 3650 * DAY;
    const scheduler = createScheduler(server.svc, {
      tickMs: DAY,
      clock: {
        now: () => now,
        setTimer: (cb) => {
          callback = cb;
          return cb;
        },
        clearTimer: () => {},
      },
    });
    putSnapshot(server.db, 'old', 1, server.team.id);
    try {
      scheduler.start();
      expect(
        server.db.get(sql`SELECT id FROM due_event WHERE kind = 'coordinator-snapshot-gc'`),
      ).toBeUndefined();
      await callback?.();
      expect(snapshotIds(server.db)).toEqual(['old']);
      scheduler.stop();
      server.db.run(sql`INSERT INTO due_event (id, kind, dueAt, intervalMs)
        VALUES ('gc:coordinator-snapshots', 'coordinator-snapshot-gc', ${now}, ${DAY})`);
      scheduler.start();
      expect(
        server.db.get(sql`SELECT id FROM due_event WHERE kind = 'coordinator-snapshot-gc'`),
      ).toBeUndefined();
      expect(snapshotIds(server.db)).toEqual(['old']);
    } finally {
      scheduler.stop();
    }
  });
});
