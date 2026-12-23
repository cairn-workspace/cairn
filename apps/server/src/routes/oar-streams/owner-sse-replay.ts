import {
  CLIENT_ERROR_CODES,
  oarSessionEventsQuerySchema,
  type StreamServerEvent,
  type StreamViewCheckpoint,
  streamReadQuerySchema,
  streamServerEventSchema,
} from '@cairn/shared';
import { and, desc, eq, or } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppContext } from '../../context.js';
import { chiefThread, session } from '../../db/schema.js';
import { HttpError, notFound, parseWith } from '../../lib/errors.js';
import { openSseStream } from '../../lib/sse-headers.js';
import { compactWorkerStreamRecords } from '../../services/oar/oar-stream-compact.js';
import { oarStreamStoreOf } from '../../services/oar/oar-worker-dispatch-context.js';
import { createSerialConnection, SSE_MAX_PENDING_WRITES } from '../../services/system/events.js';
import { coordinatorRecordsQuerySchema } from './schemas.js';
import { sessionRow } from './shared.js';

export function createOwnerOarSseReplayRoutes(ctx: AppContext) {
  return new Hono()
    .get('/api/oar/coordinator/threads/:threadId/records', async (c) => {
      const threadId = c.req.param('threadId');
      const thread = ctx.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
      if (thread === undefined || thread.teamId !== ctx.team.id) {
        throw notFound(`Coordinator thread ${threadId}`);
      }
      const query = parseWith(coordinatorRecordsQuerySchema, c.req.query(), 'query');
      const hasExplicitLimit = c.req.query('limit') !== undefined;
      const coordSession = ctx.db
        .select()
        .from(session)
        .where(
          and(
            or(
              eq(session.parentChiefThreadId, threadId),
              eq(session.dispatchClientMessageId, threadId),
            ),
            eq(session.kind, 'coordinator'),
            eq(session.teamId, ctx.team.id),
          ),
        )
        .orderBy(desc(session.updatedAt))
        .get();
      if (coordSession === undefined) {
        return c.json({ threadId, records: [], hasMore: false, latestGlobalSeq: 0 });
      }
      const stream = await oarStreamStoreOf(ctx).read({
        sessionId: coordSession.id,
        viewKind: 'coordinator',
        ...(hasExplicitLimit || query.afterSeq !== undefined ? { limit: query.limit } : {}),
        ...(query.afterSeq !== undefined ? { afterSeq: query.afterSeq } : {}),
        ...(query.beforeSeq !== undefined ? { beforeSeq: query.beforeSeq } : {}),
      });
      return c.json({
        threadId,
        records: stream.records,
        hasMore:
          query.afterSeq !== undefined
            ? stream.records.length >= query.limit
            : stream.nextBeforeSeq !== null,
        latestGlobalSeq: stream.latestGlobalSeq,
      });
    })

    .get('/api/oar/sessions/:id/records', async (c) => {
      const sessionId = c.req.param('id');
      const row = sessionRow(ctx, sessionId);
      if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
      const hasExplicitLimit = c.req.query('limit') !== undefined;
      const { limit, ...restQuery } = parseWith(streamReadQuerySchema, c.req.query(), 'query');
      const store = oarStreamStoreOf(ctx);
      const response = await store.read({
        sessionId,
        ...restQuery,
        ...(hasExplicitLimit || restQuery.afterSeq !== undefined ? { limit } : {}),
      });
      const records =
        restQuery.viewKind === 'worker' && c.req.query('full') !== '1'
          ? compactWorkerStreamRecords(response.records)
          : response.records;
      return c.json({ ...response, records, summary: store.summarize(sessionId) });
    })

    .get('/api/oar/sessions/:id/records/:globalSeq', async (c) => {
      const sessionId = c.req.param('id');
      const rawSeq = c.req.param('globalSeq');
      if (!/^\d+$/.test(rawSeq)) {
        throw new HttpError(400, 'globalSeq must be a positive integer');
      }
      const globalSeq = Number.parseInt(rawSeq, 10);
      if (!Number.isSafeInteger(globalSeq) || globalSeq <= 0) {
        throw new HttpError(400, 'globalSeq must be a positive integer');
      }
      const row = sessionRow(ctx, sessionId);
      if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
      const record = oarStreamStoreOf(ctx).readRecord(sessionId, globalSeq);
      if (record === null) throw notFound(`OAR record ${sessionId}:${globalSeq}`);
      return c.json({ record });
    })

    .get('/api/oar/sessions/:id/events', async (c) => {
      const sessionId = c.req.param('id');
      const row = sessionRow(ctx, sessionId);
      if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
      const { afterSeq: queryAfterSeq, viewKind: requestedViewKind } = parseWith(
        oarSessionEventsQuerySchema,
        c.req.query(),
        'query',
      );
      const rawLastEventId =
        c.req.query('afterSeq') === undefined ? c.req.header('last-event-id') : undefined;
      const parsedLastEventId =
        rawLastEventId !== undefined && /^\d+$/.test(rawLastEventId.trim())
          ? Number.parseInt(rawLastEventId.trim(), 10)
          : undefined;
      const afterSeq = parsedLastEventId ?? queryAfterSeq;
      const viewKind = requestedViewKind ?? (row.kind === 'coordinator' ? 'coordinator' : 'worker');
      const store = oarStreamStoreOf(ctx);

      if (afterSeq > 0) {
        const head = await store.read({ sessionId, viewKind, limit: 1 });
        if (afterSeq > head.latestGlobalSeq) {
          return c.json(
            {
              error: CLIENT_ERROR_CODES.cursorExpired,
              afterSeq,
              latestGlobalSeq: head.latestGlobalSeq,
            },
            410,
          );
        }
      }

      return openSseStream(c, async (stream) => {
        let lastGlobalSeq = afterSeq;
        let overflowed = false;
        const buffered: StreamServerEvent[] = [];
        let replaying = true;
        const conn = createSerialConnection<{ data: string; id?: string }>(
          (payload) => stream.writeSSE(payload),
          { onOverflow: () => stream.abort() },
        );

        const serializeCheckpointEvent = (checkpoint: StreamViewCheckpoint): string =>
          JSON.stringify(
            streamServerEventSchema.parse({
              type: 'checkpoint',
              sessionId,
              checkpoint,
            }),
          );

        const send = (event: StreamServerEvent): void => {
          if (event.type === 'records') {
            const fresh = event.records.filter((record) => record.globalSeq > lastGlobalSeq);
            if (fresh.length === 0) return;
            lastGlobalSeq = Math.max(...fresh.map((record) => record.globalSeq));
            const wireRecords = viewKind === 'worker' ? compactWorkerStreamRecords(fresh) : fresh;
            const wire: StreamServerEvent = {
              type: 'records',
              sessionId,
              records: wireRecords,
            };
            conn.send({ data: JSON.stringify(wire), id: String(lastGlobalSeq) });
            return;
          }
          if (event.type === 'checkpoint') {
            if (event.checkpoint.viewKind !== viewKind) return;
            conn.send({ data: serializeCheckpointEvent(event.checkpoint) });
            return;
          }
          const wire = streamServerEventSchema.parse({
            type: 'gap',
            sessionId,
            afterSeq: event.afterSeq,
            expectedSeq: event.expectedSeq,
          });
          conn.send({ data: JSON.stringify(wire) });
        };

        const unsubscribe = store.subscribe(sessionId, (event) => {
          if (!replaying) {
            send(event);
            return;
          }
          if (buffered.length >= SSE_MAX_PENDING_WRITES) {
            overflowed = true;
            stream.abort();
            return;
          }
          buffered.push(event);
        });
        let release = (): void => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const timer = setInterval(() => {
          conn.send({ data: '' });
        }, 10_000);
        stream.onAbort(() => {
          clearInterval(timer);
          unsubscribe();
          release();
        });
        try {
          let cursor = afterSeq;
          let replayCheckpoint: StreamViewCheckpoint | null = null;
          for (;;) {
            const page = await store.read({
              sessionId,
              viewKind,
              afterSeq: cursor,
              limit: 1000,
            });
            if (page.checkpoint !== null) replayCheckpoint = page.checkpoint;
            if (overflowed || page.records.length === 0) break;
            send({ type: 'records', sessionId, records: page.records });
            const max = Math.max(...page.records.map((record) => record.globalSeq));
            if (max <= cursor) break;
            cursor = max;
            if (page.records.length < 1000) break;
          }
          if (!overflowed) {
            let sentReplayCheckpointSeq = 0;
            let sentReplayCheckpointCreatedAt = 0;
            let sentReplayCheckpointWire: string | null = null;
            if (
              replayCheckpoint !== null &&
              replayCheckpoint.viewKind === viewKind &&
              replayCheckpoint.globalSeq > afterSeq
            ) {
              sentReplayCheckpointSeq = replayCheckpoint.globalSeq;
              sentReplayCheckpointCreatedAt = replayCheckpoint.createdAt;
              sentReplayCheckpointWire = serializeCheckpointEvent(replayCheckpoint);
              conn.send({ data: sentReplayCheckpointWire });
            }
            let replayMatchIndex = -1;
            if (sentReplayCheckpointWire !== null) {
              for (let i = buffered.length - 1; i >= 0; i -= 1) {
                const candidate = buffered[i];
                if (
                  candidate?.type === 'checkpoint' &&
                  candidate.checkpoint.viewKind === viewKind &&
                  serializeCheckpointEvent(candidate.checkpoint) === sentReplayCheckpointWire
                ) {
                  replayMatchIndex = i;
                  break;
                }
              }
            }
            replaying = false;
            for (const [index, event] of buffered.entries()) {
              if (overflowed) break;
              if (
                event.type === 'checkpoint' &&
                event.checkpoint.viewKind === viewKind &&
                sentReplayCheckpointWire !== null
              ) {
                if (event.checkpoint.globalSeq < sentReplayCheckpointSeq) continue;
                if (event.checkpoint.globalSeq === sentReplayCheckpointSeq) {
                  const coveredByReplay =
                    replayMatchIndex >= 0
                      ? index <= replayMatchIndex
                      : event.checkpoint.createdAt < sentReplayCheckpointCreatedAt;
                  if (
                    coveredByReplay ||
                    serializeCheckpointEvent(event.checkpoint) === sentReplayCheckpointWire
                  ) {
                    continue;
                  }
                }
              }
              send(event);
            }
            await held;
          }
        } finally {
          clearInterval(timer);
          unsubscribe();
          release();
        }
      });
    });
}
