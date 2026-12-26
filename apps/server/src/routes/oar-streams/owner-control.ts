import {
  conversationModelBodySchema,
  type HarnessRuntime,
  isFastModeServiceTier,
  oarApprovalAnswerResponseSchema,
  oarApprovalDecisionSchema,
  oarHandoffTargetsResponseSchema,
  oarSessionAccountSwitchRequestSchema,
  oarSessionAccountSwitchResponseSchema,
  oarSessionListQuerySchema,
  oarSessionListResponseSchema,
  oarWorkerInputRequestSchema,
  SSE_EVENT_TYPES,
  streamCreateSessionResponseSchema,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppContext } from '../../context.js';
import { session, todo } from '../../db/schema.js';
import { HttpError, notFound, parseWith } from '../../lib/errors.js';
import { markArtifactNotesSent } from '../../services/artifacts/artifact-notes.js';
import {
  setWorkerSessionModel,
  workerSessionModel,
} from '../../services/conversations/conversation-model.js';
import { switchOarSessionAccount } from '../../services/machines/machine-accounts.js';
import {
  cascadeStopHelpersForParent,
  notifyHelperSlotChange,
  promoteNextQueuedHelper,
  recordHelperReport,
} from '../../services/oar/hierarchical-workers.js';
import { closeOarWorkerCardsForSession } from '../../services/oar/oar-control-plane-hooks.js';
import {
  handoffOarSession,
  type OarHandoffRequest,
  oarHandoffRequestSchema,
  oarHandoffTargets,
} from '../../services/oar/oar-session-handoff.js';
import {
  cancelPendingOarSessionFollowups,
  dispatchOarWorker,
  listFollowupsWaitingTheirTurn,
  relayOarWorkerInput,
  withdrawQueuedFollowup,
} from '../../services/oar/oar-worker-dispatch.js';
import {
  oarHandoffDepsOf,
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../../services/oar/oar-worker-dispatch-context.js';
import {
  reconcileOpeningWorkerSessions,
  settleOarWorkerTodoStopped,
} from '../../services/oar/oar-worker-todo-sync.js';
import { assertProjectWritable } from '../../services/projects/project-writable.js';
import { withOarSessionAccount } from '../../services/providers/automatic-account-switch.js';
import { sendOarWorkerControl } from '../../services/tasks/queued-send.js';
import { endMergeOfStoppedSession, startOarSessionShip } from '../../services/tasks/task-ship.js';
import { jsonBody, svcOf } from '../helpers.js';
import { answerOarSessionApproval } from './approval-bridge.js';
import {
  oarSessionModelBodySchema,
  oarSideQuestionBodySchema,
  oarWorkerDispatchBodySchema,
} from './schemas.js';
import { dispatchOarWorkerControlWithResult, oarControlPlaneDepsOf, sessionRow } from './shared.js';

function withOarSessionMetadata<T extends { id: string; runtime: HarnessRuntime }>(
  store: ReturnType<typeof oarStreamStoreOf>,
  row: T,
) {
  const withAccount = withOarSessionAccount(store, row);
  const meta = store.readSessionMetadata(row.id);
  if (meta?.serviceTier === undefined) return withAccount;
  return {
    ...withAccount,
    serviceTier: meta.serviceTier,
    fastMode: meta.fastMode ?? isFastModeServiceTier(meta.serviceTier),
  };
}

export function createOwnerOarControlRoutes(ctx: AppContext) {
  return new Hono()
    .get('/api/oar/sessions', async (c) => {
      reconcileOpeningWorkerSessions(oarWorkerDispatchOf(ctx), { teamId: ctx.team.id });
      const query = parseWith(oarSessionListQuerySchema, c.req.query(), 'query');
      const store = oarStreamStoreOf(ctx);
      const sessions = (
        await store.listSessions({
          teamId: ctx.team.id,
          ...(query.kind !== undefined ? { kind: query.kind } : {}),
          ...(query.status !== undefined ? { status: query.status } : {}),
          limit: query.limit,
        })
      ).map((s) => withOarSessionMetadata(store, s));
      return c.json(oarSessionListResponseSchema.parse({ sessions }));
    })

    .post('/api/oar/worker-sessions', async (c) => {
      const body = parseWith(oarWorkerDispatchBodySchema, await jsonBody(c), 'body');
      const deps = oarWorkerDispatchOf(ctx);
      reconcileOpeningWorkerSessions(deps, { teamId: ctx.team.id });
      return c.json(await dispatchOarWorker(deps, body));
    })

    .post('/api/oar/sessions/:id/input', async (c) => {
      const sessionId = c.req.param('id');
      const body = parseWith(oarWorkerInputRequestSchema, await jsonBody(c), 'body');
      const relayed = await relayOarWorkerInput(oarWorkerDispatchOf(ctx), sessionId, body);
      markArtifactNotesSent(ctx.db, { teamId: ctx.team.id, userId: ctx.user.id }, [body.text]);
      return c.json(relayed);
    })

    .delete('/api/oar/sessions/:id/input/:clientMessageId', (c) => {
      const sessionId = c.req.param('id');
      const row = sessionRow(ctx, sessionId);
      if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
      if (!withdrawQueuedFollowup(ctx.db, sessionId, c.req.param('clientMessageId'))) {
        throw new HttpError(409, 'The task has already received this message.');
      }
      ctx.hub.publish(row.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
      return c.json({ ok: true });
    })

    .post('/api/oar/sessions/:id/ship', async (c) => {
      const sessionId = c.req.param('id');
      const result = startOarSessionShip(oarWorkerDispatchOf(ctx), sessionId);
      return c.json(result, 202);
    })

    .post('/api/oar/sessions/:id/approvals/:requestId', async (c) => {
      const decision = parseWith(oarApprovalDecisionSchema, await jsonBody(c), 'body');
      const result = await answerOarSessionApproval(ctx, {
        sessionId: c.req.param('id'),
        requestId: c.req.param('requestId'),
        decision,
      });
      return c.json(oarApprovalAnswerResponseSchema.parse(result));
    })
    .post('/api/oar/sessions/:id/stop', async (c) => {
      const sessionId = c.req.param('id');
      return c.json(await stopOarSessionByOwner(ctx, sessionId, { allowHelper: true }));
    })

    .post('/api/oar/sessions/:id/handoff', async (c) => {
      const sessionId = c.req.param('id');
      const body: OarHandoffRequest = parseWith(
        oarHandoffRequestSchema,
        (await jsonBody(c)) ?? {},
        'body',
      );
      return c.json(await handoffOarSession(oarHandoffDepsOf(ctx), { sessionId, ...body }));
    })

    .get('/api/oar/sessions/:id/handoff-targets', async (c) => {
      const targets = await oarHandoffTargets(oarHandoffDepsOf(ctx), c.req.param('id'));
      return c.json(oarHandoffTargetsResponseSchema.parse({ targets }));
    })

    .get('/api/oar/sessions/:id/context-breakdown', async (c) => {
      const sessionId = c.req.param('id');
      const res = await dispatchOarWorkerControlWithResult(ctx, sessionId, {
        action: 'contextBreakdown',
      });
      return c.json({ breakdown: res.ok ? (res.result ?? null) : null, error: res.error });
    })

    .get('/api/oar/sessions/:id/model', (c) => {
      const sessionId = c.req.param('id');
      return c.json(workerSessionModel(ctx.db, ctx.team.id, sessionId, oarStreamStoreOf(ctx)));
    })

    .put('/api/oar/sessions/:id/model', async (c) => {
      const sessionId = c.req.param('id');
      const body = parseWith(conversationModelBodySchema, await jsonBody(c), 'body');
      const linked = ctx.db
        .select({ teamId: todo.teamId, projectId: todo.projectId })
        .from(todo)
        .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, ctx.team.id)))
        .get();
      if (linked !== undefined && linked.projectId !== null) {
        assertProjectWritable(ctx.db, linked.teamId, linked.projectId);
      }
      const switched = setWorkerSessionModel(
        { ...svcOf(ctx), store: oarStreamStoreOf(ctx), machineHub: ctx.machineHub },
        ctx.team.id,
        sessionId,
        body.model,
      );
      if (switched.handOff) {
        await handoffOarSession(oarHandoffDepsOf(ctx), {
          sessionId,
          model: body.model,
        }).catch(() => undefined);
        return c.json({
          ...workerSessionModel(ctx.db, ctx.team.id, sessionId, oarStreamStoreOf(ctx)),
          applied: 'next_turn' as const,
        });
      }
      let applied: 'now' | 'next_turn' = 'next_turn';
      if (body.model !== null) {
        const row = sessionRow(ctx, sessionId);
        if (
          (row?.status === 'active' || row?.status === 'warm_idle') &&
          row.machineId &&
          ctx.machineHub.isConnected(row.machineId)
        ) {
          const live = await dispatchOarWorkerControlWithResult(
            ctx,
            sessionId,
            {
              action: 'configure',
              model: body.model.modelId,
              ...(body.model.thinkingLevel !== undefined
                ? { effort: body.model.thinkingLevel }
                : {}),
            },
            5_000,
          ).catch(() => null);
          if (live?.ok) applied = 'now';
        }
      }
      return c.json({
        ...switched.model,
        ...(applied === 'now' ? { fromNextTurn: false } : {}),
        applied,
      });
    })

    .post('/api/oar/sessions/:id/model', async (c) => {
      const sessionId = c.req.param('id');
      const body = parseWith(oarSessionModelBodySchema, await jsonBody(c), 'body');
      if (body.model === undefined && body.effort === undefined) {
        throw new HttpError(400, 'model or effort is required');
      }
      const results: Record<string, unknown> = {};
      if (body.model !== undefined) {
        results.model = await dispatchOarWorkerControlWithResult(ctx, sessionId, {
          action: 'setModel',
          model: body.model,
        });
      }
      if (body.effort !== undefined) {
        results.effort = await dispatchOarWorkerControlWithResult(ctx, sessionId, {
          action: 'setEffort',
          effort: body.effort,
        });
      }
      return c.json({ ok: true, results });
    })

    .post('/api/oar/sessions/:id/side-question', async (c) => {
      const sessionId = c.req.param('id');
      const body = parseWith(oarSideQuestionBodySchema, await jsonBody(c), 'body');
      const res = await dispatchOarWorkerControlWithResult(
        ctx,
        sessionId,
        {
          action: 'sideQuestion',
          question: body.question,
          ...(body.model !== undefined ? { model: body.model } : {}),
        },
        45_000,
      );
      return c.json(res);
    })

    .get('/api/oar/sessions/:id', async (c) => {
      const sessionId = c.req.param('id');
      reconcileOpeningWorkerSessions(oarWorkerDispatchOf(ctx), { teamId: ctx.team.id });
      const row = sessionRow(ctx, sessionId);
      if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
      return c.json(
        streamCreateSessionResponseSchema.parse({
          session: {
            ...withOarSessionMetadata(oarStreamStoreOf(ctx), row),
            queuedInputs: listFollowupsWaitingTheirTurn(ctx.db, sessionId).map((waiting) => ({
              clientMessageId: waiting.clientMessageId,
              text: waiting.text,
              at: waiting.createdAt,
            })),
          },
        }),
      );
    })

    .put('/api/oar/sessions/:id/account', async (c) => {
      const sessionId = c.req.param('id');
      const body = parseWith(oarSessionAccountSwitchRequestSchema, await jsonBody(c), 'body');
      const result = await switchOarSessionAccount(ctx, {
        teamId: ctx.team.id,
        sessionId,
        accountId: body.accountId,
      });
      return c.json(oarSessionAccountSwitchResponseSchema.parse(result));
    });
}

export async function stopOarSessionByOwner(
  ctx: AppContext,
  sessionId: string,
  options: { allowHelper?: boolean } = {},
): Promise<{ ok: true; aborted: boolean; status: string; sent?: boolean }> {
  const row = sessionRow(ctx, sessionId);
  if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${sessionId}`);
  const allowed =
    options.allowHelper === false
      ? row.kind === 'worker'
      : row.kind === 'worker' || row.kind === 'helper';
  if (!allowed) {
    throw new HttpError(409, 'Only worker or helper sessions can be stopped');
  }
  const settled = new Set([
    'completed',
    'failed',
    'disposed',
    'aborted',
    'interrupted',
    'warm_idle',
  ]);
  if (settled.has(row.status) || row.status === 'stopping') {
    if (row.status === 'completed' || row.status === 'warm_idle' || row.status === 'disposed') {
      closeOarWorkerCardsForSession(oarControlPlaneDepsOf(ctx), sessionId, {
        includeParked: true,
      });
    }
    return { ok: true, aborted: false, status: row.status };
  }
  cancelPendingOarSessionFollowups(ctx.db, sessionId);
  closeOarWorkerCardsForSession(oarControlPlaneDepsOf(ctx), sessionId);
  const controlDeps = { db: ctx.db, hub: ctx.hub, machineHub: ctx.machineHub };
  let sent = false;
  try {
    sent = sendOarWorkerControl(controlDeps as never, row as never, 'abort', {
      reason: 'owner_abort',
      offlineTolerant: true,
    });
  } catch (err) {
    ctx.logger?.warn({ err, sessionId }, 'failed to send owner abort control to runner');
  }
  const now = Date.now();
  try {
    const store = oarStreamStoreOf(ctx);
    const epochRecords = store
      .readAll(sessionId)
      .filter((record) => record.runEpoch === row.runEpoch);
    const last = epochRecords[epochRecords.length - 1];
    const oarSeq = (last?.oarSeq ?? -1) + 1;
    await store.append({
      sessionId,
      runEpoch: row.runEpoch,
      records: [
        {
          oarSeq,
          at: now,
          kind: 'lifecycle',
          payload: { event: 'turn_aborted', reason: 'owner_abort' },
        },
      ],
    });
  } catch (err) {
    ctx.logger?.warn({ err, sessionId }, 'failed to append owner abort lifecycle record');
  }
  const stoppedHelpers =
    row.kind === 'worker'
      ? cascadeStopHelpersForParent(ctx.db, sessionId, now).stoppedHelperIds.length
      : 0;
  ctx.db
    .update(session)
    .set({
      status: row.kind === 'helper' ? 'interrupted' : 'failed',
      queuedAt: null,
      closedAt: now,
      updatedAt: now,
    })
    .where(and(eq(session.id, sessionId), eq(session.teamId, ctx.team.id)))
    .run();
  if (row.kind === 'helper' && row.parentSessionId !== null) {
    recordHelperReport(ctx.db, {
      teamId: ctx.team.id,
      helperSessionId: sessionId,
      parentSessionId: row.parentSessionId,
      turn: row.runEpoch,
      outcome: 'aborted',
      summary: 'Helper stopped by owner.',
      now,
    });
  }
  if (row.machineId !== null && (row.kind === 'helper' || stoppedHelpers > 0)) {
    promoteNextQueuedHelper(ctx.db, {
      teamId: ctx.team.id,
      machineId: row.machineId,
      ...(ctx.maxRunningHelpers !== undefined ? { maxRunningHelpers: ctx.maxRunningHelpers } : {}),
      now,
    });
    notifyHelperSlotChange(ctx.db, row.machineId);
  }
  if (row.kind === 'worker') {
    try {
      settleOarWorkerTodoStopped(svcOf(ctx), {
        id: sessionId,
        teamId: ctx.team.id,
        kind: 'worker',
      });
    } catch (err) {
      ctx.logger?.warn({ err, sessionId }, 'failed to settle stopped worker todo');
    }
    endMergeOfStoppedSession(oarWorkerDispatchOf(ctx), sessionId);
  }
  if (row.kind === 'helper' || stoppedHelpers > 0) {
    ctx.hub.publish(ctx.team.id, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  }
  const fresh = sessionRow(ctx, sessionId);
  return { ok: true, aborted: true, status: fresh?.status ?? 'failed', sent };
}
