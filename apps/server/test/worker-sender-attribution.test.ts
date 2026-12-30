import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { oarSessionFollowup } from '../src/db/schema.js';
import {
  dispatchOarWorker,
  enrichLegacyUserRecordOrigin,
  relayOarWorkerInput,
} from '../src/services/oar/oar-worker-dispatch.js';
import { oarWorkerDispatchOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { resolveFollowupInputOrigin } from '../src/services/oar/worker-dispatch-followup-store.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-worker-sender-attribution';

describe('worker sender attribution (issue #7793)', () => {
  test('persists oar_session_followup.origin and stamps oar.worker.input.origin for custom clientMessageId', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'runner-attribution' });
    const sentEvents: unknown[] = [];
    const unsubscribe = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      sentEvents.push(event);
    });
    try {
      const dispatch = await s.app.request('/api/oar/worker-sessions', {
        method: 'POST',
        headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          machineId,
          prompt: 'Investigate flaky test',
          cwd: '/tmp/project',
          clientMessageId: 'dispatch-attr-1',
        }),
      });
      expect(dispatch.status).toBe(200);
      const { session } = (await dispatch.json()) as { session: { id: string } };
      const deps = oarWorkerDispatchOf(s.ctx);

      await relayOarWorkerInput(
        deps,
        session.id,
        { text: 'Coordinator steer with custom id', clientMessageId: 'custom-coord-1' },
        { origin: 'coordinator' },
      );
      await relayOarWorkerInput(
        deps,
        session.id,
        { text: 'Owner direct message', clientMessageId: 'custom-owner-1' },
        { origin: 'user' },
      );

      const rows = s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.sessionId, session.id))
        .all();
      const coordRow = rows.find((r) => r.clientMessageId === 'custom-coord-1');
      const ownerRow = rows.find((r) => r.clientMessageId === 'custom-owner-1');
      expect(coordRow?.origin).toBe('coordinator');
      expect(ownerRow?.origin).toBe('user');
      expect(resolveFollowupInputOrigin(s.db, session.id, coordRow!)).toEqual({
        kind: 'user',
        source: 'coordinator',
      });
      expect(resolveFollowupInputOrigin(s.db, session.id, ownerRow!)).toEqual({
        kind: 'user',
        source: 'owner',
      });

      const inputEvents = sentEvents.filter(
        (e): e is { type: string; clientMessageId?: string; origin?: unknown } =>
          typeof e === 'object' &&
          e !== null &&
          (e as { type?: string }).type === 'oar.worker.input',
      );
      expect(inputEvents.find((e) => e.clientMessageId === 'custom-coord-1')?.origin).toEqual({
        kind: 'user',
        source: 'coordinator',
      });
      expect(inputEvents.find((e) => e.clientMessageId === 'custom-owner-1')?.origin).toEqual({
        kind: 'user',
        source: 'owner',
      });

      const enrichedCoord = enrichLegacyUserRecordOrigin(s.db, session.id, {
        text: 'Coordinator steer with custom id',
        clientMessageId: 'custom-coord-1',
      });
      expect(enrichedCoord.origin).toEqual({ kind: 'user', source: 'coordinator' });

      const enrichedOwner = enrichLegacyUserRecordOrigin(s.db, session.id, {
        text: 'Owner direct message',
        clientMessageId: 'custom-owner-1',
      });
      expect(enrichedOwner.origin).toEqual({ kind: 'user', source: 'owner' });

      const enrichedSchedule = enrichLegacyUserRecordOrigin(s.db, session.id, {
        text: 'Scheduled trigger',
        clientMessageId: 'schedule-job-1-12345',
      });
      expect(enrichedSchedule.origin).toEqual({ kind: 'automation', source: 'schedule' });

      const enrichedShip = enrichLegacyUserRecordOrigin(s.db, session.id, {
        text: 'Ship it',
        clientMessageId: 'ship-abc',
      });
      expect(enrichedShip.origin).toEqual({ kind: 'user', source: 'coordinator' });

      const preserved = enrichLegacyUserRecordOrigin(s.db, session.id, {
        text: 'Already tagged',
        clientMessageId: 'custom-coord-1',
        origin: { kind: 'user', source: 'owner' },
      });
      expect(preserved.origin).toEqual({ kind: 'user', source: 'owner' });
    } finally {
      unsubscribe();
    }
  });

  test('stamps promptOrigin on dispatched oar.worker event for scheduled, coordinator, and owner dispatches', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const machineId = insertMachine(s, { name: 'runner-schedule-attr' });
    const sentEvents: unknown[] = [];
    const unsubscribe = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      sentEvents.push(event);
    });
    try {
      await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
        machineId,
        prompt: 'Run scheduled audit',
        promptOrigin: { kind: 'automation', source: 'schedule' },
        cwd: '/tmp/project',
        clientMessageId: 'schedule-audit-1',
      });
      await dispatchOarWorker(oarWorkerDispatchOf(s.ctx), {
        machineId,
        prompt: 'Owner direct dispatch',
        cwd: '/tmp/project',
        clientMessageId: 'owner-direct-1',
      });
      const workerEvents = sentEvents.filter(
        (e): e is { type: string; clientMessageId?: string; promptOrigin?: unknown } =>
          typeof e === 'object' && e !== null && (e as { type?: string }).type === 'oar.worker',
      );
      expect(
        workerEvents.find((e) => e.clientMessageId === 'schedule-audit-1')?.promptOrigin,
      ).toEqual({
        kind: 'automation',
        source: 'schedule',
      });
      expect(
        workerEvents.find((e) => e.clientMessageId === 'owner-direct-1')?.promptOrigin,
      ).toEqual({
        kind: 'user',
        source: 'owner',
      });
    } finally {
      unsubscribe();
    }
  });
});
