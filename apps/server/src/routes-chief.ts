import {
  buildSteerBodySchema,
  type ChiefGetResponse,
  type ChiefMemoryUsageResponse,
  type ChiefSendMessageBody,
  chiefChannelOpenBodySchema,
  chiefRewindBodySchema,
  chiefSendMessageBodySchema,
  chiefStopBodySchema,
  conversationModelBodySchema,
  decisionOfAnswer,
  isChiefSideThreadId,
  pickModelBodySchema,
} from '@cairn/shared';
import { and, eq, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from './context.js';
import { chiefMessage, session } from './db/schema.js';
import { conditionalGet } from './lib/conditional-get.js';
import { notFound, parseWith } from './lib/errors.js';
import { pairedDeviceIdOf, sameOriginPageWrite } from './lib/token-auth.js';
import { t } from './lib/ui.js';
import { jsonBody, requireTeam, svcOf, zodJson, zodQuery } from './routes-helpers.js';
import { oarWorkerDispatchOf } from './routes-oar-streams.js';
import {
  answerProposal,
  type Decision,
  dispatchActionWakes,
  proposalCardId,
} from './services/action-proposals.js';
import { sendBuildSteer } from './services/builds.js';
import {
  answerChiefQuestion,
  chiefThreadView,
  ensureChief,
  existingProjectChannelThread,
  getChiefEnvelope,
  getChiefThread,
  listChiefThreads,
  openProjectChannel,
  retryProjectGreeting,
  rewindChiefThread,
  sendChiefMessageFromComposer,
} from './services/chief.js';
import { readCompactionSegment } from './services/chief-history.js';
import {
  askQuestionContentOf,
  cancelQuestion,
  proposalIdOfCard,
  publishQuestion,
  readQuestion,
  writeQuestion,
} from './services/chief-question-store.js';
import { answerQuestion, parseAnswerBody } from './services/chief-questions.js';
import { chiefRowOf, existingCoordinatorThread } from './services/chief-rows.js';
import { steerChiefMessage, stopChiefTurn, withdrawChiefMessage } from './services/chief-turns.js';
import { findClientMessage } from './services/client-message.js';
import { setThreadModel, threadModel } from './services/conversation-model.js';
import { buildCoordinatorDiagnostics } from './services/coordinator-diagnostics.js';
import { latestChiefMemoryUsage } from './services/coordinator-steps.js';
import { isChiefConversation } from './services/machines.js';
import { listMemoryCorrections } from './services/memory-corrections.js';
import { chiefModelChoices, pickChiefTurnModel } from './services/model-pick.js';
import {
  oarApprovalRefOf,
  oarQuestionAnswerText,
  oarQuestionRefOf,
  settleOarApproval,
} from './services/oar-control-plane-hooks.js';
import { redispatchCompletedWorkerWithPrompt } from './services/oar-worker-dispatch.js';
import {
  cancelQueuedMessage,
  deliverQueuedMessage,
  editQueuedMessage,
  queueTaskMessage,
} from './services/task-message-queue.js';
import { answerForwardedCard } from './services/thread-message.js';
import { requireTeamConversation } from './services/tool-guards.js';

function sendFromComposer(
  deps: Parameters<typeof sendChiefMessageFromComposer>[0],
  teamId: string,
  body: ChiefSendMessageBody,
) {
  return Promise.resolve(sendChiefMessageFromComposer(deps, teamId, body, { turnOrigin: 'typed' }));
}

const chiefThreadQuerySchema = z.object({ threadId: z.string().optional() });
const compactionQuerySchema = z.object({ before: z.string().optional() });

export function createChiefRoutes(ctx: AppContext) {
  const svc = svcOf(ctx);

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
    .get('/api/teams/:id/chief', conditionalGet(), zodQuery(chiefThreadQuerySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.valid('query').threadId;
      const thread = threadId === undefined ? undefined : getChiefThread(svc, threadId);
      const envelope: ChiefGetResponse = {
        ...getChiefEnvelope(svc, teamId, threadId),
        conversationModel: thread === undefined ? null : threadModel(svc.db, teamId, thread),
      };
      return c.json(envelope);
    })
    .get('/api/teams/:id/chief/diagnostics', zodQuery(chiefThreadQuerySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.valid('query').threadId;
      const base = buildCoordinatorDiagnostics(
        {
          db: ctx.db,
          machineHub: ctx.machineHub,
          user: ctx.user,
          deployRecordPath: ctx.deployRecordPath,
          harnessReport: (tid) => ctx.oarCoordinatorSupervisor?.harnessReport(tid) ?? null,
        },
        teamId,
        threadId,
      );
      if (base.threadId !== null && ctx.oarCoordinatorSupervisor) {
        const lastModelRequest = await ctx.oarCoordinatorSupervisor.lastModelRequest(base.threadId);
        if (lastModelRequest !== null) {
          return c.json(
            buildCoordinatorDiagnostics(
              {
                db: ctx.db,
                machineHub: ctx.machineHub,
                user: ctx.user,
                deployRecordPath: ctx.deployRecordPath,
                harnessReport: (tid) => ctx.oarCoordinatorSupervisor?.harnessReport(tid) ?? null,
                lastModelRequest,
              },
              teamId,
              threadId,
            ),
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
        if (body.model !== null && ctx.oarCoordinatorSupervisor?.hasSession(tid)) {
          const modelStr = `${body.model.provider}/${body.model.modelId}`;
          const switchResult = await ctx.oarCoordinatorSupervisor.switchModelOrEffort(tid, {
            model: modelStr,
            ...(body.model.thinkingLevel ? { effort: body.model.thinkingLevel } : {}),
          });
          return c.json({ ...saved, switchMode: switchResult.mode });
        }
        return c.json(saved);
      },
    )
    .post('/api/teams/:id/chief/threads/:tid/compact', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const tid = c.req.param('tid');
      const row = getChiefThread(svc, tid);
      if (row === undefined || row.teamId !== teamId) throw notFound(`chief thread ${tid}`);
      if (!ctx.oarCoordinatorSupervisor?.hasSession(tid)) {
        return c.json({ ok: false as const, reason: 'no_live_session' }, 409);
      }
      const record = await ctx.oarCoordinatorSupervisor.compactThread(tid, 'requested');
      return c.json({ ok: true as const, ...record });
    })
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
      zodJson(z.object({ question: z.string().min(1), model: z.string().min(1).optional() })),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const tid = c.req.param('tid');
        const row = getChiefThread(svc, tid);
        if (row === undefined || row.teamId !== teamId) throw notFound(`chief thread ${tid}`);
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
      };
      const body = parseWith(
        chiefSendMessageBodySchema,
        {
          threadId: null,
          content: raw?.content,
          projectId: raw?.projectId,
          clientMessageId: raw?.clientMessageId,
          tz: raw?.tz,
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
      const { result, replayed } = await sendFromComposer(svc, teamId, target);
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
      return c.json(thread, created ? 201 : 200);
    })
    .get(
      '/api/teams/:id/chief/threads/:tid/compactions/:cid',
      zodQuery(compactionQuerySchema),
      (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const before = c.req.valid('query').before;
        return c.json(
          readCompactionSegment(
            ctx.db,
            { teamId, userId: ctx.user.id, threadId: c.req.param('tid') },
            c.req.param('cid'),
            before === undefined || before === '' ? {} : { before },
          ),
        );
      },
    )
    .post('/api/teams/:id/chief/threads/:tid/retry-greeting/:stepId', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        retryProjectGreeting(svc, teamId, c.req.param('tid'), c.req.param('stepId')),
        201,
      );
    })
    .post('/api/teams/:id/chief/threads/:tid/rewind', zodJson(chiefRewindBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.param('tid');
      const body = c.req.valid('json');
      if (ctx.oarCoordinatorSupervisor?.hasSession(threadId)) {
        await ctx.oarCoordinatorSupervisor.prepareRewind(teamId, threadId);
      }
      return c.json(rewindChiefThread(svc, teamId, threadId, body));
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
      return c.json(steerChiefMessage(svc, teamId, threadId, messageId));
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
      const requestId = c.req.param('requestId');
      const waiting = ctx.db
        .select()
        .from(chiefMessage)
        .where(and(eq(chiefMessage.id, requestId), eq(chiefMessage.threadId, threadId)))
        .get();
      const card = askQuestionContentOf(waiting?.content);
      const proposalId = card === null ? null : proposalIdOfCard(card);
      const approvalRef = card === null ? null : oarApprovalRefOf(card);
      if (card !== null && approvalRef !== null) {
        const settled = settleOarApproval(svc, { threadId, requestId, answers });
        ctx.db
          .update(session)
          .set({ status: 'active', updatedAt: Date.now() })
          .where(
            and(
              eq(session.id, approvalRef.sessionId),
              or(eq(session.status, 'waiting_approval'), eq(session.status, 'waiting_question')),
            ),
          )
          .run();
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
        if (workerRow.status === 'completed') {
          const answered = answerQuestion(svc, { threadId, requestId, answers });
          const text = oarQuestionAnswerText(answered);
          redispatchCompletedWorkerWithPrompt(oarWorkerDispatchOf(ctx), {
            sessionId: workerRow.id,
            prompt: text,
            clientMessageId: `question-answer-${requestId}`,
          });
          return c.json(answered);
        }
        // Blocked ask_user: mark answered + resume active; the held host-tool call resolves.
        const answered = answerQuestion(svc, { threadId, requestId, answers });
        ctx.db
          .update(session)
          .set({ status: 'active', updatedAt: Date.now() })
          .where(and(eq(session.id, workerRow.id), eq(session.status, 'waiting_question')))
          .run();
        return c.json(answered);
      }
      if (card?.forwardedFrom !== undefined) {
        return c.json(await answerForwardedCard(svc, teamId, { threadId, requestId, answers }));
      }
      if (card !== null && proposalId !== null) {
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
      return c.json(
        answerChiefQuestion(svc, teamId, {
          threadId,
          requestId,
          answers,
        }),
      );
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
      if (card !== null && proposalId !== null) {
        answerCard(teamId, threadId, requestId, proposalId, 'refuse', c);
        return c.json({ ok: true as const });
      }
      const questionRef = card === null ? null : oarQuestionRefOf(card);
      const approvalRef = card === null ? null : oarApprovalRefOf(card);
      if (card !== null && questionRef !== null && approvalRef === null) {
        const content = readQuestion(ctx.db, threadId, requestId);
        if (content !== null && content.status === 'pending') {
          writeQuestion(
            ctx.db,
            threadId,
            requestId,
            { ...content, status: 'cancelled', cancelReason: t('http.chief.cancel_reason') },
            Date.now(),
          );
          publishQuestion(svc, threadId, requestId);
        }
        // Leave session waiting_question (spec): the blocking tool call resolves with {cancelled:true}.
        return c.json({ ok: true as const });
      }
      cancelQuestion(svc, { threadId, requestId, reason: t('http.chief.cancel_reason') });
      return c.json({ ok: true as const });
    })
    .post('/api/conversations/:id/stop', async (c) => {
      const id = c.req.param('id');
      const row = ctx.db.select().from(session).where(eq(session.id, id)).get();
      if (row && row.teamId === ctx.team.id && row.kind === 'worker') {
        const settled = new Set([
          'completed',
          'failed',
          'disposed',
          'aborted',
          'interrupted',
          'warm_idle',
        ]);
        if (settled.has(row.status) || row.status === 'stopping') {
          return c.json({ ok: true, aborted: false, status: row.status });
        }
        const { closeOarWorkerCardsForSession } = await import(
          './services/oar-control-plane-hooks.js'
        );
        const { sendOarWorkerControl } = await import('./services/queued-send.js');
        const { settleOarWorkerTodoStopped } = await import('./services/oar-worker-todo-sync.js');
        const { oarStreamStoreOf } = await import('./services/oar-worker-dispatch-context.js');
        closeOarWorkerCardsForSession({ db: ctx.db }, id);
        let sent = false;
        try {
          sent = sendOarWorkerControl(
            { db: ctx.db, hub: ctx.hub, machineHub: ctx.machineHub } as never,
            row as never,
            'abort',
            { reason: 'owner_abort', offlineTolerant: true },
          );
        } catch {}
        const now = Date.now();
        try {
          // Record the abort while the session is still live: a settled session refuses appends.
          const store = oarStreamStoreOf(ctx);
          const epochRecords = store
            .readAll(id)
            .filter((record) => record.runEpoch === row.runEpoch);
          const last = epochRecords[epochRecords.length - 1];
          await store.append({
            sessionId: id,
            runEpoch: row.runEpoch,
            records: [
              {
                oarSeq: (last?.oarSeq ?? -1) + 1,
                at: now,
                kind: 'lifecycle',
                payload: { event: 'turn_aborted', reason: 'owner_abort' },
              },
            ],
          });
        } catch {}
        ctx.db
          .update(session)
          .set({ status: 'failed', closedAt: now, updatedAt: now })
          .where(and(eq(session.id, id), eq(session.teamId, ctx.team.id)))
          .run();
        try {
          settleOarWorkerTodoStopped(svcOf(ctx), { id, teamId: ctx.team.id, kind: 'worker' });
        } catch {}
        const fresh = ctx.db.select().from(session).where(eq(session.id, id)).get();
        return c.json({ ok: true, aborted: true, status: fresh?.status ?? 'failed', sent });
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
      const { result, replayed } = await sendFromComposer(svc, thread.teamId, target);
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
