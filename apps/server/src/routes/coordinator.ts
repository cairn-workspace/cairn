import {
  buildSteerBodySchema,
  type ChiefSendMessageBody,
  chiefChannelOpenBodySchema,
  chiefHandoffBodySchema,
  chiefSendMessageBodySchema,
  chiefStopBodySchema,
  conversationModelBodySchema,
  isChiefAutomationThreadId,
  isChiefSideThreadId,
  nonBlankText,
  pickModelBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { conditionalGet } from '../lib/conditional-get.js';
import { notFound, parseWith } from '../lib/errors.js';
import { pairedDeviceIdOf, sameOriginPageWrite } from '../lib/token-auth.js';
import { t } from '../lib/ui.js';
import { markArtifactNotesSent } from '../services/artifacts/artifact-notes.js';
import { findClientMessage } from '../services/conversations/client-message.js';
import { readCompactionSummary } from '../services/conversations/compaction-summary.js';
import { setThreadModel } from '../services/conversations/conversation-model.js';
import { prewarmCoordinator } from '../services/coordinator/coordinator-context.js';
import { buildCoordinatorDiagnostics } from '../services/coordinator/coordinator-diagnostics.js';
import { chiefThreadEnvelope } from '../services/coordinator/coordinator-envelope.js';
import { parseAnswerBody } from '../services/coordinator/coordinator-questions.js';
import { chiefRowOf, existingCoordinatorThread } from '../services/coordinator/coordinator-rows.js';
import {
  steerChiefMessage,
  stopChiefTurn,
  withdrawChiefMessage,
} from '../services/coordinator/coordinator-turns.js';
import {
  type SettleInteractionCardDeps,
  settleInteractionCard,
} from '../services/coordinator/interaction-card-settlement.js';
import {
  chiefThreadView,
  ensureChief,
  existingProjectChannelThread,
  getChiefThread,
  handoffChiefThread,
  listChiefThreads,
  openProjectChannel,
  requireWritableThread,
  retryFailedChiefTurns,
  sendChiefMessageFromComposer,
} from '../services/coordinator/service.js';
import { isChiefConversation } from '../services/machines/machines.js';
import { pickChiefTurnModel } from '../services/providers/model-pick.js';
import { sendBuildSteer } from '../services/tasks/builds.js';
import {
  cancelQueuedMessage,
  deliverQueuedMessage,
  editQueuedMessage,
  queueTaskMessage,
} from '../services/tasks/task-message-queue.js';
import { requireTeamConversation } from '../services/tasks/tool-guards.js';
import type { AppContext } from '../system/context.js';
import { jsonBody, requireTeam, svcOf, zodJson, zodQuery } from './helpers.js';
import { syncApprovalSettlementToSession } from './oar-streams/approval-bridge.js';
import { oarWorkerDispatchOf } from './oar-streams.js';

function sendFromComposer(
  deps: Parameters<typeof sendChiefMessageFromComposer>[0],
  teamId: string,
  body: ChiefSendMessageBody,
) {
  return sendChiefMessageFromComposer(deps, teamId, body, { turnOrigin: 'typed' });
}

function chiefSendBody(raw: unknown, threadId: string | null): ChiefSendMessageBody {
  return parseWith(chiefSendMessageBodySchema, { ...(raw as object | null), threadId }, 'body');
}

const chiefThreadQuerySchema = z.object({ threadId: z.string().optional() });

export function createChiefRoutes(ctx: AppContext) {
  const svc = svcOf(ctx);
  const markNotesSent = (teamId: string, texts: readonly string[]) =>
    markArtifactNotesSent(ctx.db, { teamId, userId: ctx.user.id }, texts);
  const settlementDeps: SettleInteractionCardDeps = {
    ...svc,
    reposDir: ctx.reposDir,
    ...(ctx.dataDir !== undefined ? { dataDir: ctx.dataDir } : {}),
    ...(ctx.logger !== undefined ? { logger: ctx.logger } : {}),
    oarWorkers: () => oarWorkerDispatchOf(ctx),
    syncOarApproval: (settled) => syncApprovalSettlementToSession(ctx, settled),
    markNotesSent,
  };

  const proposalActorOf = (c: Parameters<typeof pairedDeviceIdOf>[0]) => {
    const deviceId = pairedDeviceIdOf(c);
    const interactive = sameOriginPageWrite(c, ctx.webOrigin, ctx.trustedProxies)
      ? ('page' as const)
      : undefined;
    return {
      decidedBy: deviceId === null ? ctx.user.id : `device:${deviceId}`,
      interactive,
      onProposalLog: ({ proposalId, decision }: { proposalId: string; decision: string }) => {
        ctx.logger?.info(
          {
            proposalId,
            decision,
            deviceId,
            interactive: interactive ?? null,
            secFetchSite: c.req.header('sec-fetch-site') ?? null,
            origin: c.req.header('origin') ?? null,
            userAgent: c.req.header('user-agent') ?? null,
          },
          'approval card answered',
        );
      },
    };
  };

  return new Hono()
    .get(
      '/api/teams/:id/chief',
      conditionalGet({ countdownJsonKeys: ['resumeExpiresInMs'] }),
      zodQuery(chiefThreadQuerySchema),
      (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const requestedThreadId = c.req.valid('query').threadId?.trim();
        const envelope = chiefThreadEnvelope(svc, teamId, requestedThreadId);
        if (requestedThreadId !== undefined && requestedThreadId !== '') {
          prewarmCoordinator(requestedThreadId);
        }
        return c.json(envelope);
      },
    )
    .get('/api/teams/:id/chief/diagnostics', zodQuery(chiefThreadQuerySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.valid('query').threadId;
      const supervisor = ctx.oarCoordinatorSupervisor;
      const diagDeps = {
        db: ctx.db,
        machineHub: ctx.machineHub,
        user: ctx.user,
        deployRecordPath: ctx.deployRecordPath,
        harnessReport: (tid: string) => supervisor?.harnessReport(tid) ?? null,
        ...(supervisor
          ? {
              shadowCompaction: (tid: string) => supervisor.shadowCompactionState(tid),
              ttftMetrics: (tid: string | null) => ({
                live: supervisor.getTtftMetrics(),
                persisted: supervisor.getPersistedTtftMetrics(
                  tid !== null ? { threadId: tid } : undefined,
                ),
              }),
            }
          : {}),
      };
      const base = buildCoordinatorDiagnostics(diagDeps, teamId, threadId);
      if (base.threadId !== null && supervisor) {
        const lastModelRequest = await supervisor.lastModelRequest(base.threadId);
        if (lastModelRequest !== null) {
          return c.json(
            buildCoordinatorDiagnostics({ ...diagDeps, lastModelRequest }, teamId, threadId),
          );
        }
      }
      return c.json(base);
    })
    .get('/api/teams/:id/chief/threads', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(listChiefThreads(svc, teamId));
    })
    .get('/api/teams/:id/chief/threads/:tid', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const row = getChiefThread(svc, c.req.param('tid'));
      if (
        row === undefined ||
        row.teamId !== teamId ||
        (isChiefSideThreadId(row.id) && !isChiefAutomationThreadId(row.id))
      )
        throw notFound(`chief thread ${c.req.param('tid')}`);
      const chiefRow = chiefRowOf(svc, teamId);
      if (chiefRow === undefined || row.chiefId !== chiefRow.id)
        throw notFound(`chief thread ${row.id}`);
      prewarmCoordinator(row.id);
      return c.json(chiefThreadView(svc, teamId, row));
    })
    .post('/api/teams/:id/chief/threads/:tid/model', zodJson(pickModelBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(pickChiefTurnModel(svc, teamId, c.req.param('tid'), body), 202);
    })
    .put('/api/teams/:id/chief/threads/:tid/model', zodJson(conversationModelBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(setThreadModel(svc, teamId, c.req.param('tid'), body.model));
    })
    .post(
      '/api/teams/:id/chief/threads/:tid/side-question',
      zodJson(z.object({ question: nonBlankText, model: nonBlankText.optional() })),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const tid = c.req.param('tid');
        const row = getChiefThread(svc, tid);
        if (row === undefined || row.teamId !== teamId) throw notFound(`chief thread ${tid}`);
        requireWritableThread(ctx.db, row);
        const body = c.req.valid('json');
        if (!ctx.oarCoordinatorSupervisor) {
          return c.json({ kind: 'failed' as const, reason: 'coordinator_unavailable' }, 503);
        }
        const result = await ctx.oarCoordinatorSupervisor.askSideQuestion(
          tid,
          body.question,
          body.model,
        );
        return c.json(result);
      },
    )
    .post('/api/teams/:id/chief/threads', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = chiefSendBody(await jsonBody(c), null);
      const chiefRow = ensureChief(svc, teamId);
      const globalThread = existingCoordinatorThread(svc, chiefRow);
      const replayInMain =
        globalThread !== undefined &&
        findClientMessage(svc.db, globalThread.id, body.clientMessageId) !== undefined;
      const channel =
        body.projectId == null || replayInMain
          ? null
          : existingProjectChannelThread(svc, teamId, body.projectId);
      const target =
        body.projectId == null || replayInMain || channel === null
          ? body
          : { ...body, threadId: channel.id };
      const { result, replayed } = sendFromComposer(svc, teamId, target);
      markNotesSent(teamId, [body.content]);
      if (!replayed)
        ctx.convHub?.publishMessage(
          result.thread.id,
          { ...result.message },
          undefined,
          body.clientMessageId,
        );
      return c.json(result, 201);
    })
    .post('/api/teams/:id/chief/channels/:projectId', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(chiefChannelOpenBodySchema, (await jsonBody(c)) ?? {}, 'body');
      const { thread, created } = openProjectChannel(
        svc,
        teamId,
        c.req.param('projectId'),
        body.tz,
      );
      prewarmCoordinator(thread.id);
      return c.json(thread, created ? 201 : 200);
    })
    .get('/api/teams/:id/chief/threads/:tid/compactions/:cid', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        await readCompactionSummary(
          {
            db: ctx.db,
            box: ctx.secretBox,
            logger: ctx.logger,
            summarize: ctx.compactionSummarize,
          },
          { teamId, userId: ctx.user.id, threadId: c.req.param('tid') },
          c.req.param('cid'),
        ),
      );
    })
    .post('/api/teams/:id/chief/threads/:tid/handoff', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const tid = c.req.param('tid');
      const body = parseWith(chiefHandoffBodySchema, (await jsonBody(c)) ?? {}, 'body');
      const result = handoffChiefThread(svc, teamId, {
        threadId: tid,
        focus: body.focus,
        projectId: body.projectId,
        clientMessageId: body.clientMessageId,
        tz: body.tz,
      });
      ctx.convHub?.publishMessage(
        result.thread.id,
        { ...result.message },
        undefined,
        body.clientMessageId,
      );
      return c.json(result, 201);
    })
    .post('/api/teams/:id/chief/threads/:tid/retry', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(retryFailedChiefTurns(svc, teamId, c.req.param('tid')));
    })
    .delete('/api/teams/:id/chief/threads/:tid/messages/:mid', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.param('tid');
      const messageId = c.req.param('mid');
      return c.json(await withdrawChiefMessage(svc, teamId, threadId, messageId));
    })
    .post('/api/teams/:id/chief/threads/:tid/messages/:mid/steer', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.param('tid');
      const messageId = c.req.param('mid');
      return c.json(steerChiefMessage(svc, teamId, threadId, messageId, 'interrupt'));
    })
    .post('/api/teams/:id/chief/threads/:tid/stop', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.param('tid');
      const body = parseWith(chiefStopBodySchema, (await jsonBody(c)) ?? {}, 'body');
      if (ctx.oarCoordinatorSupervisor?.hasActiveTurn(threadId)) {
        return c.json(await ctx.oarCoordinatorSupervisor.stopTurn(threadId, body.messageId));
      }
      return c.json(stopChiefTurn(svc, teamId, threadId, body.messageId));
    })
    .post('/api/teams/:id/chief/threads/:tid/questions/:requestId/answer', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.param('tid');
      const requestId = c.req.param('requestId');
      const answers = parseAnswerBody(await jsonBody(c));
      const actor = proposalActorOf(c);
      const settled = await settleInteractionCard(settlementDeps, {
        kind: 'question',
        action: 'answer',
        teamId,
        threadId,
        requestId,
        answers,
        decidedBy: actor.decidedBy,
        ...(actor.interactive !== undefined ? { interactive: actor.interactive } : {}),
        onProposalLog: actor.onProposalLog,
      });
      return c.json('content' in settled ? settled.content : null);
    })
    .post('/api/teams/:id/chief/threads/:tid/questions/:requestId/cancel', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.param('tid');
      const requestId = c.req.param('requestId');
      const actor = proposalActorOf(c);
      await settleInteractionCard(settlementDeps, {
        kind: 'question',
        action: 'cancel',
        teamId,
        threadId,
        requestId,
        cancelReason: t('http.chief.cancel_reason'),
        cancelKind: 'skipped',
        decidedBy: actor.decidedBy,
        ...(actor.interactive !== undefined ? { interactive: actor.interactive } : {}),
        onProposalLog: actor.onProposalLog,
      });
      return c.json({ ok: true as const });
    })
    .post('/api/conversations/:id/messages', async (c) => {
      const conversationId = c.req.param('id');
      requireTeamConversation(ctx.db, conversationId, ctx.team.id);
      if (!isChiefConversation(conversationId)) {
        const body = parseWith(buildSteerBodySchema, await jsonBody(c), 'body');
        const humanSvc = { ...svc, steerOptions: { human: true } };
        const result =
          body.queuedMessageId !== undefined
            ? body.cancelQueued
              ? cancelQueuedMessage(svc, conversationId, body.queuedMessageId)
              : body.editQueued
                ? editQueuedMessage(svc, conversationId, body.queuedMessageId, body.content)
                : await deliverQueuedMessage(humanSvc, conversationId, body.queuedMessageId, true)
            : body.mode === 'queue'
              ? await queueTaskMessage(
                  humanSvc,
                  conversationId,
                  body.content,
                  body.deliverAfterStop,
                  body.clientMessageId,
                )
              : await sendBuildSteer(svc, conversationId, body, { human: true });
        if (body.cancelQueued !== true) markNotesSent(ctx.team.id, [body.content]);
        return c.json(result, 201);
      }
      const raw = await jsonBody(c);
      const thread = getChiefThread(svc, conversationId);
      if (!thread) throw notFound(`conversation ${conversationId}`);
      const body = chiefSendBody(raw, conversationId);
      const chiefRow = ensureChief(svc, thread.teamId);
      const globalThread = existingCoordinatorThread(svc, chiefRow);
      const redirectsToChannel =
        thread.projectId === null &&
        body.projectId != null &&
        globalThread?.id === conversationId &&
        findClientMessage(svc.db, conversationId, body.clientMessageId) === undefined;
      const targetThreadId =
        redirectsToChannel && body.projectId != null
          ? (existingProjectChannelThread(svc, thread.teamId, body.projectId)?.id ?? conversationId)
          : conversationId;
      const target = { ...body, threadId: targetThreadId };
      const { result, replayed } = sendFromComposer(svc, thread.teamId, target);
      markNotesSent(thread.teamId, [body.content]);
      if (!replayed)
        ctx.convHub?.publishMessage(
          result.thread.id,
          { ...result.message },
          undefined,
          body.clientMessageId,
        );
      return c.json(result, 201);
    });
}
