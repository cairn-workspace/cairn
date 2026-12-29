import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine, session as sessionTable, todo } from '../src/db/schema.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { writeSessionStatus } from '../src/services/oar/session-writers.js';
import { writeTodoPhase } from '../src/services/tasks/todo-writers.js';
import { bootServer } from './helpers.js';

const SERVER_SRC = join(import.meta.dirname, '..', 'src');

const MIGRATED_SESSION_WRITER_FILES = [
  'routes/oar-streams/approval-bridge.ts',
  'routes/oar-streams/machine-host-tools.ts',
  'routes/oar-streams/owner-control.ts',
  'services/coordinator/coordinator-step-helpers.ts',
  'services/coordinator/interaction-card-settlement.ts',
  'services/machines/runner-offline.ts',
  'services/providers/automatic-account-switch-records.ts',
  'services/providers/automatic-account-switch.ts',
  'services/providers/quota-wait.ts',
  'services/tasks/build-stop.ts',
  'services/tasks/queued-send.ts',
] as const;

describe('single-writer session status and optimistic todo phase locks (#8327)', () => {
  test('writeSessionStatus enforces allowedFromStatuses, excludedFromStatuses, and expectedRunEpoch atomically', async () => {
    const s = await bootServer();
    const now = nowMs();
    const sessionId = `sess_sw_${newRecordId()}`;
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        status: 'waiting_question',
        runEpoch: 2,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    expect(
      writeSessionStatus(s.db, {
        sessionId,
        status: 'active',
        allowedFromStatuses: ['waiting_approval'],
        updatedAt: now + 10,
      }),
    ).toBe(0);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('waiting_question');

    expect(
      writeSessionStatus(s.db, {
        sessionId,
        status: 'active',
        allowedFromStatuses: ['waiting_approval', 'waiting_question'],
        expectedRunEpoch: 99,
        updatedAt: now + 20,
      }),
    ).toBe(0);

    expect(
      writeSessionStatus(s.db, {
        sessionId,
        status: 'active',
        allowedFromStatuses: ['waiting_approval', 'waiting_question'],
        expectedRunEpoch: 2,
        updatedAt: now + 30,
      }),
    ).toBe(1);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('active');

    expect(
      writeSessionStatus(s.db, {
        sessionId,
        status: 'opening',
        excludedFromStatuses: ['active', 'disposed'],
        updatedAt: now + 40,
      }),
    ).toBe(0);

    expect(
      writeSessionStatus(s.db, {
        sessionId,
        status: 'disposed',
        excludedFromStatuses: ['disposed'],
        closedAt: now + 50,
        updatedAt: now + 50,
      }),
    ).toBe(1);
    const finalRow = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(finalRow?.status).toBe('disposed');
    expect(finalRow?.closedAt).toBe(now + 50);
  });

  test('writeTodoPhase enforces expectedVersion optimistic locking without silent overwrite', async () => {
    const s = await bootServer();
    const now = nowMs();
    const todoId = newRecordId();
    s.db
      .insert(todo)
      .values({
        id: todoId,
        teamId: s.team.id,
        seqNum: 8327,
        title: 'Optimistic lock todo',
        spec: 'verify v lock',
        phase: 'building',
        phaseAt: now,
        hasChanges: false,
        createdBy: s.user.id,
        ownerId: s.user.id,
        v: 3,
      })
      .run();

    expect(
      writeTodoPhase(s.db, {
        target: { todoId, allowedFromPhases: ['building'] },
        phase: 'needs_input',
        expectedVersion: 2,
        phaseAt: now + 10,
      }),
    ).toBe(0);
    expect(s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.v).toBe(3);

    expect(
      writeTodoPhase(s.db, {
        target: { todoId, allowedFromPhases: ['building'] },
        phase: 'needs_input',
        expectedVersion: 3,
        phaseAt: now + 20,
      }),
    ).toBe(1);
    const updated = s.db.select().from(todo).where(eq(todo.id, todoId)).get();
    expect(updated?.phase).toBe('needs_input');
    expect(updated?.v).toBe(4);
  });

  test('migrated non-oar buckets route all session.status writes through writeSessionStatus', () => {
    const directStatusWriteRe =
      /\.update\(\s*session\s*\)[\s\S]{0,260}?\.set\(\s*\{[\s\S]{0,260}?\bstatus\s*[:},]/;
    for (const rel of MIGRATED_SESSION_WRITER_FILES) {
      const src = readFileSync(join(SERVER_SRC, rel), 'utf8');
      expect(directStatusWriteRe.test(src), `direct session.status write left in ${rel}`).toBe(
        false,
      );
      expect(src, `${rel} should import writeSessionStatus`).toContain('writeSessionStatus');
    }
  });

  test('writeSessionStatus enforces sessionIds, kind, expectedMachineId, and requireQueuedAtNotNull', async () => {
    const s = await bootServer();
    const now = nowMs();
    const machineId = `mach_sw_${newRecordId()}`;
    s.db
      .insert(machine)
      .values({
        id: machineId,
        teamId: s.team.id,
        name: 'sw-test-machine',
      })
      .run();
    const helperId = `sess_sw_h_${newRecordId()}`;
    const workerId = `sess_sw_w_${newRecordId()}`;
    s.db
      .insert(sessionTable)
      .values([
        {
          id: helperId,
          teamId: s.team.id,
          kind: 'helper',
          runtime: 'claude',
          status: 'opening',
          runEpoch: 1,
          queuedAt: now,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: workerId,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'claude',
          status: 'parked_offline',
          runEpoch: 1,
          machineId: null,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    expect(writeSessionStatus(s.db, { status: 'active', updatedAt: now + 1 })).toBe(0);
    expect(writeSessionStatus(s.db, { sessionIds: [], status: 'active', updatedAt: now + 1 })).toBe(
      0,
    );

    expect(
      writeSessionStatus(s.db, {
        sessionId: workerId,
        status: 'opening',
        allowedFromStatuses: ['parked_offline'],
        expectedMachineId: 'machine-other',
        updatedAt: now + 5,
      }),
    ).toBe(0);
    expect(
      writeSessionStatus(s.db, {
        sessionId: workerId,
        status: 'opening',
        allowedFromStatuses: ['parked_offline'],
        expectedMachineId: null,
        updatedAt: now + 10,
        extra: { machineId: machineId },
      }),
    ).toBe(1);
    expect(
      writeSessionStatus(s.db, {
        sessionId: workerId,
        status: 'parked_offline',
        expectedMachineId: machineId,
        updatedAt: now + 15,
        extra: { machineId: null },
      }),
    ).toBe(1);

    expect(
      writeSessionStatus(s.db, {
        sessionId: helperId,
        status: 'interrupted',
        allowedFromStatuses: ['opening'],
        requireQueuedAtNotNull: true,
        closedAt: now + 20,
        updatedAt: now + 20,
        extra: { queuedAt: null },
      }),
    ).toBe(1);
    expect(
      writeSessionStatus(s.db, {
        sessionId: helperId,
        status: 'disposed',
        requireQueuedAtNotNull: true,
        updatedAt: now + 25,
      }),
    ).toBe(0);

    expect(
      writeSessionStatus(s.db, {
        sessionIds: [helperId, workerId],
        kind: 'worker',
        status: 'needs_attention',
        updatedAt: now + 30,
      }),
    ).toBe(1);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, workerId)).get()?.status,
    ).toBe('needs_attention');
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, helperId)).get()?.status,
    ).toBe('interrupted');
  });
});
