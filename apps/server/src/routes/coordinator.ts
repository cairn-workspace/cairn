import {
  type AskUserAnswer,
  buildSteerBodySchema,
  type ChiefMemoryUsageResponse,
  type ChiefSendMessageBody,
  canonicalHarnessWireModel,
  chiefChannelOpenBodySchema,
  chiefHandoffBodySchema,
  chiefSendMessageBodySchema,
  chiefStopBodySchema,
  conversationModelBodySchema,
  decisionOfAnswer,
  isChiefSideThreadId,
  nonBlankText,
  pickModelBodySchema,
} from '@cairn/shared';
import { and, eq, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { chiefMessage, session } from '../db/schema.js';
import { conditionalGet } from '../lib/conditional-get.js';
import { HttpError, notFound, parseWith } from '../lib/errors.js';
import { pairedDeviceIdOf, sameOriginPageWrite } from '../lib/token-auth.js';
import { t } from '../lib/ui.js';
import {
  answerProposal,
  type Decision,
  dispatchActionWakes,
  proposalCardId,
} from '../services/actions/action-proposals.js';
import { markArtifactNotesSent } from '../services/artifacts/artifact-notes.js';
import { findClientMessage } from '../services/conversations/client-message.js';
import { readCompactionSummary } from '../services/conversations/compaction-summary.js';
import { setThreadModel } from '../services/conversations/conversation-model.js';
import { prewarmCoordinator } from '../services/coordinator/coordinator-context.js';
import { buildCoordinatorDiagnostics } from '../services/coordinator/coordinator-diagnostics.js';
import { chiefThreadEnvelope } from '../services/coordinator/coordinator-envelope.js';
import {
  askQuestionContentOf,
  cancelQuestion,
  proposalIdOfCard,
  publishQuestion,
  questionAnswerSent,
  readQuestion,
  writeQuestion,
} from '../services/coordinator/coordinator-question-store.js';
import {
  answerQuestion,
  assertAnswerAttachmentTeam,
  parseAnswerBody,
  validateAnswers,
} from '../services/coordinator/coordinator-questions.js';
import { chiefRowOf, existingCoordinatorThread } from '../services/coordinator/coordinator-rows.js';
import { latestChiefMemoryUsage } from '../services/coordinator/coordinator-steps.js';
import {
  steerChiefMessage,
  stopChiefTurn,
  withdrawChiefMessage,
} from '../services/coordinator/coordinator-turns.js';
import {
  answerChiefQuestion,
  chiefThreadView,
  ensureChief,
  existingProjectChannelThread,
  getChiefThread,
  handoffChiefThread,
  listChiefThreads,
  openProjectChannel,
  requireUnarchivedProject,
  requireWritableQuestionTarget,
  requireWritableThread,
  retryFailedChiefTurns,
  sendChiefMessageFromComposer,
} from '../services/coordinator/service.js';
import { isChiefConversation } from '../services/machines/machines.js';
import { listMemoryCorrections } from '../services/memory/memory-corrections.js';
import {
  QUESTION_ANSWER_FOLLOWUP_PREFIX,
  QUESTION_CANCEL_FOLLOWUP_PREFIX,
} from '../services/oar/oar-card-markers.js';
import {
  oarApprovalRefOf,
  oarQuestionAnswerText,
  oarQuestionOwnerAnswerTexts,
  oarQuestionRefOf,
  settleOarApproval,
} from '../services/oar/oar-control-plane-hooks.js';
import {
  deliverParkedQuestionOutcome,
  grantWorkerAttachments,
  reopenTodoForFollowup,
} from '../services/oar/oar-worker-dispatch.js';
import { chiefModelChoices, pickChiefTurnModel } from '../services/providers/model-pick.js';
import { sendBuildSteer } from '../services/tasks/builds.js';
import { harnessRuntimeForTeamProvider } from '../services/tasks/dispatch-eligibility.js';
import {
  cancelQueuedMessage,
  deliverQueuedMessage,
  editQueuedMessage,
  queueTaskMessage,
} from '../services/tasks/task-message-queue.js';
import { answerForwardedCard } from '../services/tasks/thread-message.js';
import { requireTeamConversation } from '../services/tasks/tool-guards.js';
import { jsonBody, requireTeam, svcOf, zodJson, zodQuery } from './helpers.js';
import { oarWorkerDispatchOf } from './oar-streams.js';

function sendFromComposer(
  deps: Parameters<typeof sendChiefMessageFromComposer>[0],
  teamId: string,
  body: ChiefSendMessageBody,
) {
  return sendChiefMessageFromComposer(deps, teamId, body, { turnOrigin: 'typed' });
}

const chiefThreadQuerySchema = z.object({ threadId: z.string().optional() });

export function createChiefRoutes(ctx: AppContext) {
  const svc = svcOf(ctx);
  const markNotesSent = (teamId: string, texts: readonly string[]) =>
    markArtifactNotesSent(ctx.db, { teamId, userId: ctx.user.id }, texts);
  const answerTexts = (answers: readonly AskUserAnswer[]) =>
    answers.flatMap((answer) => answer.attachments ?? []);

  const answerCard = (
    teamId: string,
    threadId: string,
    requestId: string,
    proposalId: string,
    decision: Decision,
    c: Parameters<typeof pairedDeviceIdOf>[0],
  ) => {
    if (requestId !== proposalCardId(proposalId)) throw notFound(`question ${requestId}`);
    const deviceId = pairedDeviceIdOf(c);
    const interactive = sameOriginPageWrite(c, ctx.webOrigin, ctx.trustedProxies)
      ? ('page' as const)
      : undefined;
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
    try {
      return answerProposal(svc, {
        proposalId,
        teamId,
        decision,
        decidedBy: deviceId === null ? ctx.user.id : `device:${deviceId}`,
        viaCard: true,
        interactive,
      });
    } finally {
      publishQuestion(svc, threadId, requestId);
      dispatchActionWakes(svc);
    }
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
      if (row === undefined || row.teamId !== teamId || isChiefSideThreadId(row.id))
        throw notFound(`chief thread ${c.req.param('tid')}`);
      const chiefRow = chiefRowOf(svc, teamId);
      if (chiefRow === undefined || row.chiefId !== chiefRow.id)
        throw notFound(`chief thread ${row.id}`);
      prewarmCoordinator(row.id);
      return c.json(chiefThreadView(svc, teamId, row));
    })
    .get('/api/teams/:id/chief/threads/:tid/model-choices', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({ models: chiefModelChoices(svc, teamId, c.req.param('tid')) });
    })
    .post('/api/teams/:id/chief/threads/:tid/model', zodJson(pickModelBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(pickChiefTurnModel(svc, teamId, c.req.param('tid'), body), 202);
    })
    .put(
      '/api/teams/:id/chief/threads/:tid/model',
      zodJson(conversationModelBodySchema),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const tid = c.req.param('tid');
        const body = c.req.valid('json');
        const saved = setThreadModel(svc, teamId, tid, body.model);
        const target = body.model ?? saved.next;
        if (target !== null && ctx.oarCoordinatorSupervisor?.hasSession(tid)) {
          const targetRuntime = harnessRuntimeForTeamProvider(ctx.db, teamId, target.provider);
          const modelStr = canonicalHarnessWireModel(
            targetRuntime,
            target.modelId,
            target.provider,
          );
          const switchResult = await ctx.oarCoordinatorSupervisor.switchModelOrEffort(tid, {
            runtime: targetRuntime,
            ...(targetRuntime === 'acp' ? { provider: target.provider } : {}),
            model: modelStr,
            ...(body.model?.thinkingLevel ? { effort: body.model.thinkingLevel } : {}),
          });
          return c.json({ ...saved, switchMode: switchResult.mode });
        }
        return c.json(saved);
      },
    )
    .get('/api/teams/:id/chief/threads/:tid/context-breakdown', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const tid = c.req.param('tid');
      const row = getChiefThread(svc, tid);
      if (row === undefined || row.teamId !== teamId) throw notFound(`chief thread ${tid}`);
      const breakdown = ctx.oarCoordinatorSupervisor
        ? await ctx.oarCoordinatorSupervisor.contextBreakdown(tid)
        : null;
      return c.json({ breakdown });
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
    .get('/api/teams/:id/chief/memory-usage', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body: ChiefMemoryUsageResponse = {
        usage: latestChiefMemoryUsage(ctx.db, teamId),
      };
      return c.json(body);
    })
    .get('/api/teams/:id/chief/memory-corrections', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(listMemoryCorrections(ctx.db, teamId));
    })
    .post('/api/teams/:id/chief/threads', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const raw = (await jsonBody(c)) as {
        content?: unknown;
        projectId?: unknown;
        clientMessageId?: unknown;
        tz?: unknown;
        arrival?: unknown;
      };
      const body = parseWith(
        chiefSendMessageBodySchema,
        {
          threadId: null,
          content: raw?.content,
          projectId: raw?.projectId,
          clientMessageId: raw?.clientMessageId,
          tz: raw?.tz,
          arrival: raw?.arrival,
        },
        'body',
      );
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
      const thread = getChiefThread(svc, threadId);
      if (!thread || thread.teamId !== teamId) throw notFound(`chief thread ${threadId}`);
      const answers = parseAnswerBody(await jsonBody(c));
      assertAnswerAttachmentTeam(teamId, answers);
      const requestId = c.req.param('requestId');
      const waiting = ctx.db
        .select()
        .from(chiefMessage)
        .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
        .get();
      const card = askQuestionContentOf(waiting?.content);
      const proposalId = card === null ? null : proposalIdOfCard(card);
      if (proposalId === null) {
        requireWritableQuestionTarget(ctx.db, thread, [waiting?.projectId]);
      }
      const approvalRef = card === null ? null : oarApprovalRefOf(card);
      if (card !== null && approvalRef !== null) {
        const approvalSession = ctx.db
          .select({ projectId: session.projectId })
          .from(session)
          .where(eq(session.id, approvalRef.sessionId))
          .get();
        if (approvalSession?.projectId != null) {
          requireUnarchivedProject(ctx.db, approvalSession.projectId);
        }
        const settled = settleOarApproval(svc, { threadId, requestId, answers });
        const resumed = ctx.db
          .update(session)
          .set({ status: 'active', updatedAt: Date.now() })
          .where(
            and(
              eq(session.id, approvalRef.sessionId),
              or(eq(session.status, 'waiting_approval'), eq(session.status, 'waiting_question')),
            ),
          )
          .run();
        if (resumed.changes > 0) {
          reopenTodoForFollowup(oarWorkerDispatchOf(ctx), approvalRef.sessionId);
        }
        return c.json(settled.content);
      }
      const questionRef = card === null ? null : oarQuestionRefOf(card);
      if (card !== null && questionRef !== null) {
        const workerRow = ctx.db
          .select()
          .from(session)
          .where(eq(session.id, questionRef.sessionId))
          .get();
        if (!workerRow || workerRow.teamId !== teamId) {
          throw notFound(`oar session ${questionRef.sessionId}`);
        }
        if (workerRow.projectId !== null) {
          requireUnarchivedProject(ctx.db, workerRow.projectId);
        }
        if (workerRow.status !== 'waiting_question' || card.parkedAt !== undefined) {
          if (card.status !== 'pending') {
            const reason = card.status === 'cancelled' ? card.cancelReason : undefined;
            throw new HttpError(
              409,
              `question ${requestId} already ${card.status}${reason ? `: ${reason}` : ''}`,
            );
          }
          const validated = validateAnswers(card, answers);
          const answeredCard = { ...card, answers: validated };
          const text = oarQuestionAnswerText(answeredCard);
          const ownerAnswerTexts = oarQuestionOwnerAnswerTexts(answeredCard);
          await deliverParkedQuestionOutcome(oarWorkerDispatchOf(ctx), {
            sessionId: workerRow.id,
            prompt: text,
            clientMessageId: `${QUESTION_ANSWER_FOLLOWUP_PREFIX}${requestId}`,
            grantAttachmentTexts: ownerAnswerTexts,
          });
          const answered = answerQuestion(svc, { threadId, requestId, answers: validated });
          markNotesSent(teamId, answerTexts(validated));
          return c.json(answered);
        }
        const answered = answerQuestion(svc, { threadId, requestId, answers });
        const ownerAnswerTexts = oarQuestionOwnerAnswerTexts(answered);
        if (ownerAnswerTexts.length > 0) {
          try {
            grantWorkerAttachments(oarWorkerDispatchOf(ctx), workerRow.id, {
              texts: ownerAnswerTexts,
              verify: true,
            });
          } catch (err) {
            ctx.logger?.warn(
              { workerSessionId: workerRow.id, threadId, err },
              'failed to grant worker attachments from owner answer',
            );
          }
        }
        const resumed = ctx.db
          .update(session)
          .set({ status: 'active', updatedAt: Date.now() })
          .where(and(eq(session.id, workerRow.id), eq(session.status, 'waiting_question')))
          .run();
        if (resumed.changes > 0) {
          reopenTodoForFollowup(oarWorkerDispatchOf(ctx), workerRow.id);
        }
        markNotesSent(teamId, answerTexts(answers));
        return c.json(answered);
      }
      if (card?.forwardedFrom !== undefined) {
        const forwarded = await answerForwardedCard(svc, teamId, { threadId, requestId, answers });
        markNotesSent(teamId, answerTexts(answers));
        return c.json(forwarded);
      }
      if (card !== null && proposalId !== null) {
        if (answers.some((a) => (a.attachments?.length ?? 0) > 0)) {
          throw new HttpError(400, 'approval answers do not accept attachments');
        }
        const choices = answers.length === 1 ? answers[0]?.choices : undefined;
        const choice = choices?.length === 1 ? choices[0] : undefined;
        const decision: Decision =
          choice === undefined
            ? 'refuse'
            : decisionOfAnswer(choice, card.questions[0]?.options ?? []);
        answerCard(teamId, threadId, requestId, proposalId, decision, c);
        const settled = ctx.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.id, requestId))
          .get();
        return c.json(askQuestionContentOf(settled?.content));
      }
      const answered = answerChiefQuestion(svc, teamId, { threadId, requestId, answers });
      markNotesSent(teamId, answerTexts(answers));
      return c.json(answered);
    })
    .post('/api/teams/:id/chief/threads/:tid/questions/:requestId/cancel', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.param('tid');
      const thread = getChiefThread(svc, threadId);
      if (!thread || thread.teamId !== teamId) throw notFound(`chief thread ${threadId}`);
      const requestId = c.req.param('requestId');
      const waiting = ctx.db
        .select()
        .from(chiefMessage)
        .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
        .get();
      const card = askQuestionContentOf(waiting?.content);
      const proposalId = card === null ? null : proposalIdOfCard(card);
      if (proposalId === null) {
        requireWritableQuestionTarget(ctx.db, thread, [waiting?.projectId]);
      }
      if (card !== null && proposalId !== null) {
        answerCard(teamId, threadId, requestId, proposalId, 'refuse', c);
        return c.json({ ok: true as const });
      }
      const questionRef = card === null ? null : oarQuestionRefOf(card);
      const approvalRef = card === null ? null : oarApprovalRefOf(card);
      if (card !== null && questionRef !== null && approvalRef === null) {
        const workerRow = ctx.db
          .select()
          .from(session)
          .where(eq(session.id, questionRef.sessionId))
          .get();
        if (workerRow?.projectId != null) {
          requireUnarchivedProject(ctx.db, workerRow.projectId);
        }
        const content = readQuestion(ctx.db, threadId, requestId);
        if (
          content !== null &&
          content.status === 'pending' &&
          !questionAnswerSent(ctx.db, questionRef.sessionId, requestId)
        ) {
          writeQuestion(
            ctx.db,
            threadId,
            requestId,
            {
              ...content,
              status: 'cancelled',
              cancelKind: 'skipped',
              cancelReason: t('http.chief.cancel_reason'),
            },
            Date.now(),
          );
          publishQuestion(svc, threadId, requestId);
          if (
            workerRow &&
            workerRow.teamId === teamId &&
            (workerRow.status === 'completed' || content.parkedAt !== undefined)
          ) {
            try {
              await deliverParkedQuestionOutcome(oarWorkerDispatchOf(ctx), {
                sessionId: workerRow.id,
                prompt: 'The owner cancelled this question.',
                clientMessageId: `${QUESTION_CANCEL_FOLLOWUP_PREFIX}${requestId}`,
                grantAttachmentTexts: [],
              });
            } catch (error) {
              ctx.logger?.warn(
                { err: error, sessionId: workerRow.id, requestId },
                'failed to resume worker after cancelling parked question',
              );
            }
          }
        }
        // Leave session waiting_question (spec): the blocking tool call resolves with {cancelled:true}.
        return c.json({ ok: true as const });
      }
      cancelQuestion(svc, {
        threadId,
        requestId,
        reason: t('http.chief.cancel_reason'),
        cancelKind: 'skipped',
      });
      return c.json({ ok: true as const });
    })
    .post('/api/conversations/:id/stop', async (c) => {
      const id = c.req.param('id');
      const row = ctx.db.select().from(session).where(eq(session.id, id)).get();
      if (row && row.teamId === ctx.team.id && row.kind === 'worker') {
        const { stopOarSessionByOwner } = await import('./oar-streams.js');
        return c.json(await stopOarSessionByOwner(ctx, id, { allowHelper: false }));
      }
      throw notFound(`conversation ${id}`);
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
      const raw = (await jsonBody(c)) as {
        content?: unknown;
        projectId?: unknown;
        clientMessageId?: unknown;
        tz?: unknown;
      };
      const thread = getChiefThread(svc, conversationId);
      if (!thread) throw notFound(`conversation ${conversationId}`);
      const body = parseWith(
        chiefSendMessageBodySchema,
        {
          threadId: conversationId,
          content: raw?.content,
          projectId: raw?.projectId,
          clientMessageId: raw?.clientMessageId,
          tz: raw?.tz,
        },
        'body',
      );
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
