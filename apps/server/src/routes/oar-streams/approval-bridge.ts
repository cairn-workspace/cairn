import {
  approvalOption,
  isRecord,
  type OarApprovalAnswerResponse,
  type OarApprovalDecision,
  redactSecrets,
} from '@cairn/shared';
import { and, eq, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, chiefMessage, session, todo } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import {
  forwardOarApproval,
  type OarApprovalSettlement,
  oarApprovalCardId,
  oarLifecycleTargetOf,
  routeOarLifecycleOutcome,
  settleOarApproval,
} from '../../services/oar/oar-control-plane-hooks.js';
import { reopenTodoForFollowup } from '../../services/oar/oar-worker-dispatch.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../../services/oar/oar-worker-dispatch-context.js';
import { parkOarWorkerTodoForQuestion } from '../../services/oar/oar-worker-todo-sync.js';
import { localeOfTeam } from '../../services/system/user-locale.js';
import { isEndedOarSessionStatus } from '../../services/tasks/queued-send.js';
import type { AppContext } from '../../system/context.js';
import { svcOf } from '../helpers.js';
import { dispatchOarWorkerControlWithResult, oarControlPlaneDepsOf, sessionRow } from './shared.js';

function commandFromApprovalPayload(payload: Record<string, unknown>): string | undefined {
  const action = isRecord(payload.action) ? (payload.action as Record<string, unknown>) : null;
  const input =
    action !== null && isRecord(action.input) ? (action.input as Record<string, unknown>) : null;
  if (input === null) return undefined;
  if (typeof input.command === 'string' && input.command.trim().length > 0) {
    return input.command.trim();
  }
  if (typeof input.path === 'string' && input.path.trim().length > 0) {
    return input.path.trim();
  }
  return undefined;
}

function textFromApprovalPayload(payload: Record<string, unknown>): string | undefined {
  const action = isRecord(payload.action) ? (payload.action as Record<string, unknown>) : null;
  if (action !== null && typeof action.title === 'string' && action.title.trim().length > 0) {
    return action.title.trim();
  }
  if (typeof payload.text === 'string' && payload.text.trim().length > 0) {
    return payload.text.trim();
  }
  if (action !== null && typeof action.toolName === 'string' && action.toolName.trim().length > 0) {
    return action.toolName.trim();
  }
  return undefined;
}

function isSessionLinkedToOwnerConversation(db: Db, row: typeof session.$inferSelect): boolean {
  if (typeof row.parentChiefThreadId === 'string' && row.parentChiefThreadId.trim().length > 0) {
    return true;
  }
  const linkedTodo = db
    .select({ id: todo.id })
    .from(todo)
    .where(and(eq(todo.teamId, row.teamId), eq(todo.latestBuildId, row.id)))
    .get();
  if (linkedTodo !== undefined) return true;
  const existingChief = db
    .select({ id: chief.id })
    .from(chief)
    .where(eq(chief.teamId, row.teamId))
    .get();
  return existingChief !== undefined;
}

export async function forwardRuntimeApprovalRecords(
  ctx: AppContext,
  row: typeof session.$inferSelect,
  records: ReadonlyArray<{ kind: string; payload: unknown }>,
): Promise<void> {
  const linked = isSessionLinkedToOwnerConversation(ctx.db, row);
  for (const record of records) {
    if (record.kind !== 'approval' || !isRecord(record.payload)) continue;
    const payload = record.payload as Record<string, unknown>;
    if (payload.stage === 'answered') continue;
    const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim() : '';
    if (requestId.length === 0) continue;
    await oarStreamStoreOf(ctx).updateSessionStatus({
      sessionId: row.id,
      status: 'waiting_approval',
    });
    if (!linked) continue;
    const text = textFromApprovalPayload(payload);
    const command = commandFromApprovalPayload(payload);
    const type = typeof payload.type === 'string' ? payload.type : undefined;
    const forwarded = forwardOarApproval(oarControlPlaneDepsOf(ctx), {
      teamId: row.teamId,
      sessionId: row.id,
      parentChiefThreadId: row.parentChiefThreadId,
      record: {
        requestId,
        ...(text !== undefined ? { text: String(redactSecrets(text).value) } : {}),
        ...(type !== undefined ? { type } : {}),
        ...(command !== undefined ? { command } : {}),
      },
    });
    parkOarWorkerTodoForQuestion(
      {
        db: ctx.db,
        hub: ctx.hub,
        user: ctx.user,
        machineHub: ctx.machineHub,
        ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
      },
      row,
    );
    if (forwarded.created) {
      try {
        routeOarLifecycleOutcome(
          oarControlPlaneDepsOf(ctx),
          oarLifecycleTargetOf(ctx.db, { sessionId: row.id, teamId: row.teamId }),
          'waiting_approval',
        );
      } catch (error) {
        ctx.logger?.warn(
          { err: error, sessionId: row.id, requestId },
          'OAR runtime approval presence notification failed',
        );
      }
    }
  }
}

async function appendSettledApprovalRecord(
  ctx: AppContext,
  row: { id: string; runEpoch: number },
  requestId: string,
  answerLabel: string,
): Promise<void> {
  const store = oarStreamStoreOf(ctx);
  const epochRecords = store.readAll(row.id).filter((r) => r.runEpoch === row.runEpoch);
  const already = epochRecords.some(
    (r) =>
      r.kind === 'approval' &&
      isRecord(r.payload) &&
      (r.payload as Record<string, unknown>).stage === 'answered' &&
      (r.payload as Record<string, unknown>).requestId === requestId,
  );
  if (already) return;
  const last = epochRecords[epochRecords.length - 1];
  const oarSeq = (last?.oarSeq ?? -1) + 1;
  await store.append({
    sessionId: row.id,
    runEpoch: row.runEpoch,
    records: [
      {
        oarSeq,
        at: Date.now(),
        kind: 'approval',
        payload: { stage: 'answered', requestId, answerLabel },
      },
    ],
  });
}

function resolveAnswerLabel(
  db: Db,
  pendingPayload: Record<string, unknown>,
  decision: OarApprovalDecision,
): string {
  const locale = localeOfTeam(db);
  if (decision.kind === 'option') {
    const rawOptions = Array.isArray(pendingPayload.options) ? pendingPayload.options : [];
    const match = rawOptions.find(
      (opt) => isRecord(opt) && (opt as Record<string, unknown>).optionId === decision.optionId,
    ) as Record<string, unknown> | undefined;
    if (match === undefined) {
      throw new HttpError(400, `unknown approval optionId: ${decision.optionId}`);
    }
    const label = typeof match.label === 'string' ? match.label.trim() : '';
    return label.length > 0 ? label : decision.optionId;
  }
  if (decision.kind === 'allow_once') return approvalOption(locale, 'approve').label;
  return approvalOption(locale, 'refuse').label;
}

function isApprovalDecisionAllowed(
  pendingPayload: Record<string, unknown>,
  decision: OarApprovalDecision,
): boolean {
  if (decision.kind === 'allow_once') return true;
  if (decision.kind === 'reject' || decision.kind === 'cancel') return false;
  const rawOptions = Array.isArray(pendingPayload.options) ? pendingPayload.options : [];
  const match = rawOptions.find(
    (opt) => isRecord(opt) && (opt as Record<string, unknown>).optionId === decision.optionId,
  ) as Record<string, unknown> | undefined;
  const kind = typeof match?.kind === 'string' ? match.kind : '';
  return !kind.startsWith('reject');
}

export async function answerOarSessionApproval(
  ctx: AppContext,
  input: { sessionId: string; requestId: string; decision: OarApprovalDecision },
): Promise<OarApprovalAnswerResponse> {
  const row = sessionRow(ctx, input.sessionId);
  if (!row || row.teamId !== ctx.team.id) throw notFound(`OAR session ${input.sessionId}`);
  if (row.status === 'stopping' || isEndedOarSessionStatus(row.status)) {
    throw new HttpError(409, 'the run has ended');
  }
  const store = oarStreamStoreOf(ctx);
  const epochApprovals = store
    .readAll(row.id)
    .filter((r) => r.runEpoch === row.runEpoch && r.kind === 'approval' && isRecord(r.payload));
  const alreadySettled = epochApprovals.some((r) => {
    const p = r.payload as Record<string, unknown>;
    return p.stage === 'answered' && p.requestId === input.requestId;
  });
  if (alreadySettled) {
    throw new HttpError(409, 'approval already answered');
  }
  const pending = epochApprovals.find((r) => {
    const p = r.payload as Record<string, unknown>;
    return p.stage !== 'answered' && p.requestId === input.requestId;
  });
  if (pending === undefined) {
    throw new HttpError(409, 'unknown or stale approval request');
  }
  const pendingPayload = pending.payload as Record<string, unknown>;
  const answerLabel = resolveAnswerLabel(ctx.db, pendingPayload, input.decision);

  if (row.machineId !== null && ctx.machineHub.isConnected(row.machineId)) {
    const res = await dispatchOarWorkerControlWithResult(ctx, row.id, {
      action: 'answer_approval',
      requestId: input.requestId,
      decision: input.decision,
    });
    if (!res.ok) {
      throw new HttpError(409, res.error ?? 'approval answer was not delivered');
    }
  }

  await appendSettledApprovalRecord(ctx, row, input.requestId, answerLabel);

  const cardId = oarApprovalCardId(row.id, input.requestId);
  const cardRow = ctx.db
    .select({ threadId: chiefMessage.threadId })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, cardId))
    .get();
  if (cardRow !== undefined) {
    const allowed = isApprovalDecisionAllowed(pendingPayload, input.decision);
    const locale = localeOfTeam(ctx.db);
    const cardLabel = approvalOption(locale, allowed ? 'approve' : 'refuse').label;
    try {
      settleOarApproval(svcOf(ctx), {
        threadId: cardRow.threadId,
        requestId: cardId,
        answers: [{ header: 'Sensitive approval', choices: [cardLabel] }],
      });
    } catch (err) {
      console.warn('[approval-bridge] failed to settle approval card', {
        cardId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const resumed = ctx.db
    .update(session)
    .set({ status: 'active', updatedAt: Date.now() })
    .where(
      and(
        eq(session.id, row.id),
        or(eq(session.status, 'waiting_approval'), eq(session.status, 'waiting_question')),
      ),
    )
    .run();
  if (resumed.changes > 0) {
    reopenTodoForFollowup(oarWorkerDispatchOf(ctx), row.id);
  }

  return { ok: true, requestId: input.requestId, answerLabel };
}

export async function syncApprovalSettlementToSession(
  ctx: AppContext,
  settled: OarApprovalSettlement,
): Promise<void> {
  const row = sessionRow(ctx, settled.sessionId);
  if (!row) return;
  const store = oarStreamStoreOf(ctx);
  const pending = store
    .readAll(row.id)
    .find(
      (r) =>
        r.runEpoch === row.runEpoch &&
        r.kind === 'approval' &&
        isRecord(r.payload) &&
        (r.payload as Record<string, unknown>).stage !== 'answered' &&
        (r.payload as Record<string, unknown>).requestId === settled.approvalRequestId,
    );
  const answerLabel =
    settled.content.answers?.[0]?.choices?.[0] ??
    settled.content.answers?.[0]?.text ??
    (settled.approved ? 'Approve' : 'Decline');
  if (
    pending !== undefined &&
    row.machineId !== null &&
    ctx.machineHub.isConnected(row.machineId)
  ) {
    const rawOptions = Array.isArray((pending.payload as Record<string, unknown>).options)
      ? ((pending.payload as Record<string, unknown>).options as Array<Record<string, unknown>>)
      : [];
    const matchedOpt = rawOptions.find((opt) => {
      const kind = typeof opt.kind === 'string' ? opt.kind : '';
      return settled.approved ? !kind.startsWith('reject') : kind.startsWith('reject');
    });
    const decision: OarApprovalDecision =
      matchedOpt !== undefined && typeof matchedOpt.optionId === 'string'
        ? { kind: 'option', optionId: matchedOpt.optionId }
        : settled.approved
          ? { kind: 'allow_once' }
          : { kind: 'reject' };
    try {
      await dispatchOarWorkerControlWithResult(ctx, row.id, {
        action: 'answer_approval',
        requestId: settled.approvalRequestId,
        decision,
      });
    } catch (err) {
      console.warn('[approval-bridge] failed to dispatch approval decision', {
        sessionId: row.id,
        requestId: settled.approvalRequestId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  try {
    await appendSettledApprovalRecord(ctx, row, settled.approvalRequestId, answerLabel);
  } catch (err) {
    console.warn('[approval-bridge] failed to append settled approval record', {
      sessionId: row.id,
      requestId: settled.approvalRequestId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
