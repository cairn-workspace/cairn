import {
  isRecord,
  MACHINE_API_ROUTES,
  machineOarHelperRegisterBodySchema,
  machineOarHelperWaitSlotRequestSchema,
  machineOarHelperWaitSlotResponseSchema,
  redactSecrets,
  SSE_EVENT_TYPES,
  streamAppendRequestSchema,
  streamCreateSessionRequestSchema,
  streamCreateSessionResponseSchema,
} from '@cairn/shared';
import type { Hono } from 'hono';
import { isTeamAutomaticAccountSwitchingEnabled } from '../../accounts/providers/account-switch-effects.js';
import {
  holdAccountUntilQuotaReset,
  noteConfirmedQuotaLimitOnAppend,
  noteModelMismatchOnAppend,
  suspendAccountOnProviderVerdict,
} from '../../accounts/providers/automatic-account-switch.js';
import {
  confirmPendingAccountSwitchNotice,
  isSwitchConfirmationProgressRecordKind,
} from '../../accounts/providers/automatic-account-switch-notice.js';
import {
  applyOarQuotaWait,
  isQuotaOrRateLimitError,
  quotaResetsAtOf,
} from '../../accounts/providers/quota-wait.js';
import { HttpError, parseWith } from '../../lib/errors.js';
import { isModelConfirmationMismatchError } from '../../machines/account-model-ineligibility.js';
import { publishLinkedTodo } from '../../machines/runner-offline.js';
import {
  notifyHelperSlotChange,
  promoteNextQueuedHelper,
  registerHelperSession,
  resolveHelperInheritedAccountId,
  waitForHelperSlotChange,
} from '../../services/oar/hierarchical-workers.js';
import {
  clearPendingOarWorkerInput,
  confirmPendingOarWorkerInput,
  drainOarSessionFollowups,
  enrichLegacyUserRecordOrigin,
  markOarFollowupDeliveredFromRecord,
  markOarFollowupInputRejected,
  noteOarFollowupUserEchoFromRecord,
} from '../../services/oar/oar-worker-dispatch.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../../services/oar/oar-worker-dispatch-context.js';
import {
  formatTouchedFileOverlapAlert,
  processWorkerStreamTouchedFiles,
} from '../../services/oar/worker-scope-stream.js';
import { isEndedOarSessionStatus } from '../../services/tasks/queued-send.js';
import type { AppContext } from '../../system/context.js';
import { jsonBody } from '../helpers.js';
import { forwardRuntimeApprovalRecords } from './approval-bridge.js';
import { providerFailureEvidenceOf, recordWorkerFailure } from './provider-failure.js';
import {
  appendError,
  machineRow,
  machineSession,
  oarControlPlaneDepsOf,
  sessionRow,
} from './shared.js';

export function registerMachineOarSessionStreamRoutes(app: Hono, ctx: AppContext): void {
  app.post(MACHINE_API_ROUTES.oarSessions, async (c) => {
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

  app.post(MACHINE_API_ROUTES.oarSessionHelpers, async (c) => {
    const parentSessionId = c.req.param('id');
    const body = parseWith(machineOarHelperRegisterBodySchema, await jsonBody(c), 'body');
    const { row: parentRow, runner } = machineSession(ctx, c, parentSessionId);
    const registered = registerHelperSession(ctx.db, {
      ...body,
      parentSessionId,
      teamId: runner.teamId,
      machineId: runner.id,
      maxRunningHelpers: ctx.maxRunningHelpers,
    });
    if (registered.created) {
      const streamStore = oarStreamStoreOf(ctx);
      const parentAccountId = streamStore.readSessionMetadata(parentSessionId)?.accountId;
      const helperAccountId = resolveHelperInheritedAccountId({
        runnerId: runner.id,
        capabilities: runner.capabilities,
        parentRuntime: parentRow.runtime,
        parentAccountId,
        helperRuntime: registered.session.runtime,
        switchesAccounts: isTeamAutomaticAccountSwitchingEnabled(ctx, runner.teamId),
      });
      if (helperAccountId !== undefined) {
        const existingMeta = streamStore.readSessionMetadata(registered.session.id);
        streamStore.writeSessionMetadata(registered.session.id, {
          ...(existingMeta ?? {}),
          accountId: helperAccountId,
        });
      }
      ctx.hub.publish(runner.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
    }
    return c.json(streamCreateSessionResponseSchema.parse({ session: registered.session }));
  });

  app.post(MACHINE_API_ROUTES.oarSessionWaitSlot, async (c) => {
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
        ctx.hub.publish(runner.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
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

  app.post(MACHINE_API_ROUTES.oarSessionAppend, async (c) => {
    const sessionId = c.req.param('id');
    const body = parseWith(streamAppendRequestSchema, await jsonBody(c), 'body');
    if (body.sessionId !== sessionId) throw new HttpError(400, 'path and body sessionId differ');
    const { row } = machineSession(ctx, c, sessionId);
    try {
      const enrichedBody = {
        ...body,
        records: body.records.map((record) =>
          record.kind === 'user' && isRecord(record.payload)
            ? {
                ...record,
                payload: enrichLegacyUserRecordOrigin(ctx.db, sessionId, record.payload),
              }
            : record,
        ),
      };
      const { acceptedRecords, ...response } = await oarStreamStoreOf(ctx).append(enrichedBody);
      if (row.kind === 'worker' && acceptedRecords.length > 0) {
        const streamStore = oarStreamStoreOf(ctx);
        const existingMeta = streamStore.readSessionMetadata(sessionId);
        if (existingMeta?.preparing != null) {
          const { preparing: _cleared, ...restMeta } = existingMeta;
          streamStore.writeSessionMetadata(sessionId, restMeta);
          publishLinkedTodo(ctx, sessionId);
        }
      }
      const current = acceptedRecords.length > 0 ? sessionRow(ctx, sessionId) : undefined;
      if (row.kind === 'helper' && current !== undefined && current.status !== row.status) {
        ctx.hub.publish(row.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
      }
      if (
        row.kind === 'worker' &&
        row.status === 'parked_offline' &&
        current?.status === 'active'
      ) {
        publishLinkedTodo(ctx, sessionId);
        ctx.hub.publish(row.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
        try {
          await drainOarSessionFollowups(oarWorkerDispatchOf(ctx), sessionId);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, sessionId },
            'OAR follow-up drain after unpark append failed',
          );
        }
      }
      if (row.kind === 'worker' && acceptedRecords.length > 0 && row.projectId !== null) {
        const meta = oarStreamStoreOf(ctx).readSessionMetadata(sessionId);
        const alerts = processWorkerStreamTouchedFiles({
          db: ctx.db,
          teamId: row.teamId,
          repo: row.projectId,
          sessionId,
          records: acceptedRecords,
          workspaceRoot: meta?.workspace?.repoKind === 'local' ? meta.workspace.localPath : null,
        });
        for (const alert of alerts) {
          ctx.logger?.warn({ alert, sessionId }, formatTouchedFileOverlapAlert(alert));
        }
        if (alerts.length > 0) {
          ctx.hub.publish(row.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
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
        if (isSwitchConfirmationProgressRecordKind(record.kind)) {
          confirmPendingAccountSwitchNotice(ctx, sessionId, record.runEpoch);
        }
        if (record.kind === 'error' && isRecord(record.payload)) {
          const payload = redactSecrets(record.payload).value as Record<string, unknown>;
          suspendAccountOnProviderVerdict(ctx, { row, store: oarStreamStoreOf(ctx), payload });
          if (isModelConfirmationMismatchError(payload)) {
            noteModelMismatchOnAppend(ctx, {
              row,
              runEpoch: record.runEpoch,
              store: oarStreamStoreOf(ctx),
              payload,
            });
          } else if (isQuotaOrRateLimitError(payload)) {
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
      if (recordsToProcess.length > 0) {
        await forwardRuntimeApprovalRecords(ctx, row, recordsToProcess);
      }
      return c.json(response);
    } catch (error) {
      appendError(error);
    }
  });
}
