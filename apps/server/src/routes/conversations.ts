import {
  CLIENT_ERROR_CODES,
  COMPACTION_ROW_KIND,
  type ConversationMessagesResponse,
  conversationMessagesQuerySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { chiefMessage, message } from '../db/schema.js';
import { conditionalGet } from '../lib/conditional-get.js';
import { notFound, parseWith } from '../lib/errors.js';
import { openSseStream } from '../lib/sse-headers.js';
import { pairedDeviceIdOf } from '../lib/token-auth.js';
import { isChiefConversation } from '../machines/machines.js';
import { deviceStreamsOf, pairedDeviceExists } from '../machines/paired-devices.js';
import { compactionMarkerOf } from '../runtime/conversations/compaction-state.js';
import { newestMessagePage } from '../runtime/conversations/message-page.js';
import { requireTeamConversation } from '../runtime/tasks/tool-guards.js';
import {
  chiefTurnStepIdOfMessage,
  chiefTurnTokenUsageByStep,
} from '../services/coordinator/coordinator-rows.js';
import { getThreadHoldingUpdates } from '../services/coordinator/holding-updates.js';
import { getChiefThread } from '../services/coordinator/service.js';
import { workspaceFileLinksOf } from '../state/projects/file-source.js';
import type { AppContext } from '../system/context.js';
import { createSerialConnection } from '../system/events.js';
import { svcOf, zodQuery } from './helpers.js';

function chiefPageContent(content: unknown): unknown {
  const marker = compactionMarkerOf(content);
  if (marker === null) return content;
  return marker.reason === 'model_change'
    ? { kind: COMPACTION_ROW_KIND, reason: 'model_change' }
    : { kind: COMPACTION_ROW_KIND };
}

function activeStepActivityOf(ctx: AppContext, conversationId: string) {
  // The claimed step row is retired with the dropped step table; the live activity hub is the
  // surviving source of per-conversation turn activity.
  return ctx.convHub?.getLastActivity(conversationId) ?? null;
}

export function createConversationRoutes(ctx: AppContext) {
  const svc = svcOf(ctx);

  return new Hono()
    .get(
      '/api/conversations/:id/messages',
      conditionalGet(),
      zodQuery(z.object({ before: z.string().optional(), limit: z.string().optional() })),
      (c) => {
        const conversationId = c.req.param('id');
        requireTeamConversation(ctx.db, conversationId, ctx.team.id);
        const rawQuery = c.req.query();
        const query = {
          ...parseWith(conversationMessagesQuerySchema, rawQuery, 'query'),
          hasExplicitLimit: rawQuery.limit !== undefined,
        };
        if (isChiefConversation(conversationId)) {
          const thread = getChiefThread(svc, conversationId);
          if (!thread) throw notFound(`conversation ${conversationId}`);
          const page = newestMessagePage(ctx.db, chiefMessage, conversationId, query);
          const usageByStep = chiefTurnTokenUsageByStep(
            ctx.db,
            conversationId,
            page.messages.filter((r) => r.role === 'assistant').map((r) => r.id),
          );
          return c.json({
            messages: page.messages.map((r) => {
              const stepId = r.role === 'assistant' ? chiefTurnStepIdOfMessage(r.id) : null;
              const tokenUsage = stepId !== null ? usageByStep.get(stepId) : undefined;
              return {
                id: r.id,
                role: r.role,
                content: chiefPageContent(r.content),
                createdAt: r.createdAt,
                projectId: r.projectId,
                origin: r.origin,
                ...(r.clientMessageId != null ? { clientMessageId: r.clientMessageId } : {}),
                ...workspaceFileLinksOf(r.fileSource, r.content, r.role),
                ...(tokenUsage !== undefined ? { tokenUsage } : {}),
              };
            }),
            chips: [],
            historyEpoch: 0,
            activeActivity:
              query.before === undefined ? activeStepActivityOf(ctx, conversationId) : null,
            activeRun: thread.activeRun,
            holdingUpdates: getThreadHoldingUpdates(ctx.db, conversationId),
            nextCursor: page.hasEarlier ? (page.messages[0]?.id ?? null) : null,
          } satisfies ConversationMessagesResponse);
        }
        const page = newestMessagePage(ctx.db, message, conversationId, query);
        return c.json({
          messages: page.messages.map((r) => ({
            id: r.id,
            role: r.role,
            content: r.content,
            createdAt: r.createdAt,
            actor: r.actor,
            origin: r.origin,
            ...(r.clientMessageId != null ? { clientMessageId: r.clientMessageId } : {}),
            ...workspaceFileLinksOf(r.fileSource, r.content, r.role),
          })),
          chips: [],
          historyEpoch: 0,
          queuedMessages: [],
          activeActivity:
            query.before === undefined ? activeStepActivityOf(ctx, conversationId) : null,
          activeRun: null,
          nextCursor: page.hasEarlier ? (page.messages[0]?.id ?? null) : null,
        } satisfies ConversationMessagesResponse);
      },
    )
    .get('/api/conversations/:id/stream', (c) => {
      const conversationId = c.req.param('id');
      requireTeamConversation(ctx.db, conversationId, ctx.team.id);
      const rawAfterSeq = c.req.query('afterSeq') ?? c.req.header('last-event-id');
      let afterSeq: number | undefined;
      if (rawAfterSeq !== undefined && rawAfterSeq.trim() !== '') {
        if (!/^\d+$/.test(rawAfterSeq.trim())) {
          return c.json({ error: 'invalid_cursor', afterSeq: rawAfterSeq }, 400);
        }
        afterSeq = Number.parseInt(rawAfterSeq.trim(), 10);
      }
      let replayEvents: ReadonlyArray<{ readonly seq: number; readonly payload: object }> = [];
      if (afterSeq !== undefined && ctx.convHub) {
        const replay = ctx.convHub.replayAfter(conversationId, afterSeq);
        if (replay.status === 'expired') {
          return c.json(
            {
              error: CLIENT_ERROR_CODES.cursorExpired,
              afterSeq,
              earliestSeq: replay.earliestSeq,
              latestSeq: replay.latestSeq,
            },
            410,
          );
        }
        replayEvents = replay.events;
      }
      return openSseStream(c, async (stream) => {
        const conn = createSerialConnection(
          (payload) => stream.writeSSE({ data: JSON.stringify(payload) }),
          { onOverflow: () => stream.abort() },
        );
        const unsubscribe = ctx.convHub?.subscribe(conversationId, conn) ?? (() => {});
        const deviceId = pairedDeviceIdOf(c);
        const timer = setInterval(() => {
          if (deviceId !== null && !pairedDeviceExists(ctx.db, deviceId)) {
            stream.abort();
            return;
          }
          void conn.send({ type: 'ping', seq: conn.nextSeq() });
        }, ctx.pingIntervalMs);
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const unbindDevice = deviceStreamsOf(ctx.db).bind(deviceId, () => stream.abort());
        stream.onAbort(() => {
          clearInterval(timer);
          unsubscribe();
          unbindDevice();
          release();
        });
        await conn.send({ type: 'ping', seq: conn.nextSeq() });
        for (const ev of replayEvents) {
          await stream.writeSSE({ data: JSON.stringify(ev.payload), id: String(ev.seq) });
        }
        await held;
      });
    });
}
