import {
  isRecord,
  machineOarHelperRegisterBodySchema,
  machineOarHelperWaitSlotRequestSchema,
  machineOarHelperWaitSlotResponseSchema,
  machineOarWorkerControlResultBodySchema,
  redactSecrets,
  streamAppendRequestSchema,
  streamCreateSessionRequestSchema,
  streamCreateSessionResponseSchema,
  streamWriteCheckpointRequestSchema,
  streamWriteCheckpointResponseSchema,
} from '@cairn/shared';
import type { Hono } from 'hono';
import type { AppContext } from '../../context.js';
import { HttpError, parseWith } from '../../lib/errors.js';
import { publishLinkedTodo } from '../../services/machines/runner-offline.js';
import {
  notifyHelperSlotChange,
  promoteNextQueuedHelper,
  registerHelperSession,
  waitForHelperSlotChange,
} from '../../services/oar/hierarchical-workers.js';
import {
  clearPendingOarWorkerInput,
  confirmPendingOarWorkerInput,
  drainOarSessionFollowups,
  markOarFollowupDeliveredFromRecord,
  markOarFollowupInputRejected,
  noteOarFollowupUserEchoFromRecord,
} from '../../services/oar/oar-worker-dispatch.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../../services/oar/oar-worker-dispatch-context.js';
import {
  holdAccountUntilQuotaReset,
  noteConfirmedQuotaLimitOnAppend,
  suspendAccountOnProviderVerdict,
} from '../../services/providers/automatic-account-switch.js';
import {
  applyOarQuotaWait,
  isQuotaOrRateLimitError,
  quotaResetsAtOf,
} from '../../services/providers/quota-wait.js';
import { isEndedOarSessionStatus } from '../../services/tasks/queued-send.js';
import { jsonBody } from '../helpers.js';
import { providerFailureEvidenceOf, recordWorkerFailure } from './provider-failure.js';
import {
  appendError,
  machineRow,
  machineSession,
  oarControlPlaneDepsOf,
  resolvePendingWorkerControl,
  sessionRow,
} from './shared.js';

export function registerMachineOarSessionStreamRoutes(app: Hono, ctx: AppContext): void {
  app.post('/api/machine/oar/sessions', async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(streamCreateSessionRequestSchema, await jsonBody(c), 'body');
    if (body.teamId !== runner.teamId)
      throw new HttpError(403, 'machine cannot create a session for another team');
    if (body.kind === 'helper') throw new HttpError(400, 'a helper registers under its worker');
    const created = await oarStreamStoreOf(ctx).createSession({
      teamId: runner.teamId,
      kind: body.kind,
      runtime: body.runtime,
      ...(body.runtimeSessionId !== undefined ? { runtimeSessionId: body.runtimeSessionId } : {}),
      ...(body.checkpointEveryRecords !== undefined
        ? { checkpointEveryRecords: body.checkpointEveryRecords }
        : {}),
      machineId: runner.id,
    });
    return c.json(streamCreateSessionResponseSchema.parse({ session: created }));
  });

  app.post('/api/machine/oar/sessions/:id/helpers', async (c) => {
    const parentSessionId = c.req.param('id');
    const body = parseWith(machineOarHelperRegisterBodySchema, await jsonBody(c), 'body');
    const { runner } = machineSession(ctx, c, parentSessionId);
    const registered = registerHelperSession(ctx.db, {
      ...body,
      parentSessionId,
      teamId: runner.teamId,
      machineId: runner.id,
      maxRunningHelpers: ctx.maxRunningHelpers,
    });
    if (registered.created) ctx.hub.publish(runner.teamId, () => ({ type: 'session.updated' }));
    return c.json(streamCreateSessionResponseSchema.parse({ session: registered.session }));
  });

  app.post('/api/machine/oar/sessions/:id/wait-slot', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(
      machineOarHelperWaitSlotRequestSchema,
      (await jsonBody(c)) ?? {},
      'body',
    );
    const { row, runner } = machineSession(ctx, c, sessionId);
    if (row.kind !== 'helper') throw new HttpError(400, 'session is not a helper');
    const timeoutMs = body.timeoutMs ?? 20_000;
    const deadline = Date.now() + timeoutMs;
    const inspect = (current: typeof row) => {
      if (
        current.status === 'stopping' ||
        current.status === 'completed' ||
        current.status === 'failed' ||
        current.status === 'interrupted' ||
        current.status === 'disposed'
      ) {
        return machineOarHelperWaitSlotResponseSchema.parse({
          status: 'cancelled',
          sessionStatus: current.status,
        });
      }
      if (current.queuedAt === null) {
        return machineOarHelperWaitSlotResponseSchema.parse({
          status: 'admitted',
          sessionStatus: current.status,
        });
      }
      return null;
    };
    const immediate = inspect(row);
    if (immediate !== null) return c.json(immediate);
    while (!c.req.raw.signal.aborted) {
      const promoted = promoteNextQueuedHelper(ctx.db, {
        teamId: runner.teamId,
        machineId: runner.id,
        ...(ctx.maxRunningHelpers !== undefined
          ? { maxRunningHelpers: ctx.maxRunningHelpers }
          : {}),
      });
      if (promoted.promotedHelperIds.length > 0 || promoted.cancelledHelperIds.length > 0) {
        notifyHelperSlotChange(ctx.db, runner.id);
        ctx.hub.publish(runner.teamId, () => ({ type: 'session.updated' }));
      }
      const fresh = sessionRow(ctx, sessionId);
      if (!fresh) {
        return c.json(machineOarHelperWaitSlotResponseSchema.parse({ status: 'cancelled' }));
      }
      const ready = inspect(fresh);
      if (ready !== null) return c.json(ready);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return c.json(
          machineOarHelperWaitSlotResponseSchema.parse({
            status: 'queued',
            sessionStatus: fresh.status,
          }),
        );
      }
      await waitForHelperSlotChange(ctx.db, runner.id, remaining, c.req.raw.signal);
    }
    const last = sessionRow(ctx, sessionId);
    return c.json(
      machineOarHelperWaitSlotResponseSchema.parse({
        status: last ? 'queued' : 'cancelled',
        ...(last ? { sessionStatus: last.status } : {}),
      }),
    );
  });

  app.post('/api/machine/oar/sessions/:id/append', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(streamAppendRequestSchema, await jsonBody(c), 'body');
    if (body.sessionId !== sessionId) throw new HttpError(400, 'path and body sessionId differ');
    const { row } = machineSession(ctx, c, sessionId);
    try {
      const { acceptedRecords, ...response } = await oarStreamStoreOf(ctx).append(body);
      const current = acceptedRecords.length > 0 ? sessionRow(ctx, sessionId) : undefined;
      if (row.kind === 'helper' && current !== undefined && current.status !== row.status) {
        ctx.hub.publish(row.teamId, () => ({ type: 'session.updated' }));
      }
      if (
        row.kind === 'worker' &&
        row.status === 'parked_offline' &&
        current?.status === 'active'
      ) {
        publishLinkedTodo(ctx, sessionId);
        ctx.hub.publish(row.teamId, () => ({ type: 'session.updated' }));
        try {
          await drainOarSessionFollowups(oarWorkerDispatchOf(ctx), sessionId);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, sessionId },
            'OAR follow-up drain after unpark append failed',
          );
        }
      }
      const recordsToProcess =
        current !== undefined &&
        current.kind !== 'helper' &&
        current.status !== 'stopping' &&
        !isEndedOarSessionStatus(current.status)
          ? acceptedRecords
          : [];
      for (const record of recordsToProcess) {
        try {
          noteOarFollowupUserEchoFromRecord(ctx.db, record);
          markOarFollowupDeliveredFromRecord(ctx.db, record);
        } catch (error) {
          ctx.logger?.warn({ err: error, sessionId }, 'OAR follow-up delivery mark failed');
        }
        if (record.kind === 'lifecycle' && isRecord(record.payload)) {
          const p = record.payload as Record<string, unknown>;
          if (
            p.event === 'input_delivery' &&
            typeof p.clientMessageId === 'string' &&
            (p.outcome === 'landed' || p.outcome === 'queued' || p.outcome === 'rejected')
          ) {
            confirmPendingOarWorkerInput({
              sessionId,
              runEpoch: record.runEpoch,
              clientMessageId: p.clientMessageId,
              outcome: p.outcome,
            });
            if (p.outcome === 'rejected') {
              clearPendingOarWorkerInput(sessionId, record.runEpoch, p.clientMessageId);
              try {
                markOarFollowupInputRejected(oarWorkerDispatchOf(ctx).db, {
                  sessionId,
                  runEpoch: record.runEpoch,
                  clientMessageId: p.clientMessageId,
                });
              } catch (error) {
                ctx.logger?.warn(
                  { err: error, sessionId, clientMessageId: p.clientMessageId },
                  'OAR rejected input ledger update failed',
                );
              }
            }
          }
        }
        if (record.kind === 'error' && isRecord(record.payload)) {
          const payload = redactSecrets(record.payload).value as Record<string, unknown>;
          suspendAccountOnProviderVerdict(ctx, { row, store: oarStreamStoreOf(ctx), payload });
          if (isQuotaOrRateLimitError(payload)) {
            const autoQueued = noteConfirmedQuotaLimitOnAppend(ctx, {
              row,
              runEpoch: record.runEpoch,
              store: oarStreamStoreOf(ctx),
              payload,
            });
            if (!autoQueued.handledByAutomaticSwitch) {
              holdAccountUntilQuotaReset(ctx, {
                row,
                store: oarStreamStoreOf(ctx),
                payload,
              });
              const resetsAt = quotaResetsAtOf(payload);
              try {
                const applied = applyOarQuotaWait(oarControlPlaneDepsOf(ctx), {
                  sessionId,
                  teamId: row.teamId,
                  ...(resetsAt !== null ? { resetsAt } : {}),
                  block: {
                    kind: 'quota',
                    providerId:
                      typeof payload.providerId === 'string' ? payload.providerId : row.runtime,
                    ...(typeof payload.label === 'string' ? { label: payload.label } : {}),
                    reason: String(payload.reason ?? payload.failure ?? 'rate limited').slice(
                      0,
                      500,
                    ),
                    ...(typeof payload.retryAfterMs === 'number'
                      ? { retryAfterMs: payload.retryAfterMs }
                      : {}),
                  },
                });
                if (applied !== null) {
                  const evidence = providerFailureEvidenceOf(payload);
                  recordWorkerFailure(
                    ctx,
                    row,
                    evidence.failure === 'auth' ? evidence : { ...evidence, failure: 'quota' },
                  );
                }
              } catch (error) {
                ctx.logger?.warn(
                  {
                    component: 'oar-control-plane',
                    event: 'quota_wait_failed',
                    err: error,
                    sessionId,
                  },
                  'OAR quota wait failed after append committed',
                );
              }
            }
          }
        }
      }
      return c.json(response);
    } catch (error) {
      appendError(error);
    }
  });

  app.post('/api/machine/oar/sessions/:id/control-result', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(machineOarWorkerControlResultBodySchema, await jsonBody(c), 'body');
    machineSession(ctx, c, sessionId);
    resolvePendingWorkerControl(body);
    return c.json({ ok: true });
  });

  app.post('/api/machine/oar/sessions/:id/checkpoint', async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(streamWriteCheckpointRequestSchema, await jsonBody(c), 'body');
    if (body.sessionId !== sessionId) throw new HttpError(400, 'path and body sessionId differ');
    machineSession(ctx, c, sessionId);
    const checkpoint = await oarStreamStoreOf(ctx).writeCheckpoint(body);
    return c.json(streamWriteCheckpointResponseSchema.parse({ checkpoint }));
  });
}
