import {
  AGENT_TURN_END_REASON,
  ANSWERS_CONTINUE_PROMPT,
  buildFailureRowContent,
  buildReworkNewBranchNote,
  conversationBranch,
  isWaitingPhase,
  prNumberFromUrl,
  STOP_MESSAGE,
  TASK_ARCHIVED,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import {
  autonomousMergeAdmission,
  build,
  schedule,
  session as sessionTable,
  todo,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, newUuidv7, nowMs } from '../../lib/ids.js';
import { addUserMessageAttachmentGrants } from '../conversations/attachment-authorization.js';
import {
  claimClientMessage,
  completeClientMessage,
  findClientMessage,
  replayAfterConflict,
} from '../conversations/client-message.js';
import { insertMessageRow } from '../conversations/transcript.js';
import {
  ASK_CLOSED_BY_MESSAGE_REASON,
  closeTaskCardsForSession,
} from '../coordinator/coordinator-question-store.js';
import { withPublishFencedTransaction } from '../machines/machine-deps.js';
import {
  appendFollowupToParkedOfflineSession,
  drainOarSessionFollowups,
  enqueueOarWorkerFollowup,
  grantWorkerAttachments,
} from '../oar/oar-worker-dispatch.js';
import { cancelPendingWorkerQuestions } from '../oar/worker-question-store.js';
import { settleQuestionAnswers, settleWorkerReply } from '../oar/worker-questions.js';
import { projectOfTodo } from '../projects/git.js';
import {
  BuildContinuationPhaseError,
  type BuildDeps,
  type BuildSteerOptions,
  publishBuild,
} from './build-core.js';
import { githubPrOf } from './build-lookups.js';
import { probeReworkTargetPr } from './build-pr-probe.js';
import { hasFailureRow } from './build-rows.js';
import { assertParkedBuildIdle } from './build-step-state.js';
import { endDeadBuildTurn } from './build-stop.js';
import {
  dispatchOarWorkerSession,
  externalClientMessageId,
  isLiveOarSessionStatus,
  refuseRemovedSend,
  workerSessionById,
  workerSessionForBuild,
} from './queued-send.js';
import { assertAutomaticRetryAllowed } from './retry-parking.js';
import { nextRetryAttempt } from './retry-policy.js';
import { setTodoPhase } from './todos.js';

type BuildRow = typeof build.$inferSelect;
type TodoRow = typeof todo.$inferSelect;

function continuationTodo(
  deps: BuildDeps,
  buildRow: BuildRow,
  options: BuildSteerOptions,
): TodoRow {
  const row = deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  const resumable =
    row?.phase === 'done' ||
    row?.phase === 'waiting_merge' ||
    row?.phase === 'building' ||
    (options.afterTurn === true &&
      options.schedule === undefined &&
      options.actor === undefined &&
      row?.phase === 'stopped') ||
    row?.phase === 'needs_input' ||
    (options.afterTurn === true &&
      row !== undefined &&
      ['planning', 'confirm', 'failed'].includes(row.phase));
  if (row && row.archivedAt === null && row.latestBuildId === buildRow.id && !resumable)
    throw new BuildContinuationPhaseError();
  if (!row || row.archivedAt !== null || !resumable || row.latestBuildId !== buildRow.id) {
    throw new HttpError(
      409,
      'conversation must have an active step or be the completed task thread',
    );
  }
  return row;
}

function ensureBuildPrNumber(deps: BuildDeps, row: BuildRow): BuildRow {
  if (row.prNumber !== null) return row;
  const parsed = prNumberFromUrl(row.prUrl);
  if (parsed === null) return row;
  deps.db.update(build).set({ prNumber: parsed }).where(eq(build.id, row.id)).run();
  const updated = deps.db.select().from(build).where(eq(build.id, row.id)).get();
  if (updated === undefined) return row;
  publishBuild(deps, updated);
  return updated;
}

export interface BuildSteerResult {
  conversationId: string;
  message: { id: string; role: 'user'; content: string; createdAt: number };
  delivered: 'steer' | 'new-turn';
}

type LiveOarSession = NonNullable<ReturnType<typeof workerSessionById>>;

async function relayLiveOarSteer(
  deps: BuildDeps,
  conversationId: string,
  body: { content: string; clientMessageId?: string },
  task: TodoRow,
  sessionRow: LiveOarSession,
  continuationOptions: BuildSteerOptions,
): Promise<BuildSteerResult> {
  if (task.archivedAt !== null) throw new HttpError(409, 'Task is archived', TASK_ARCHIVED);
  if (task.phase === 'closed') throw new HttpError(409, 'Task cannot accept a steer');
  if (sessionRow.status === 'stopping') throw new HttpError(409, 'Worker is stopping');
  let sent: BuildSteerResult;
  let drainFollowup: { sessionId: string; reopenTodo: boolean; grantText?: string } | undefined;
  let parkedFollowup:
    | {
        sessionRow: LiveOarSession;
        text: string;
        clientMessageId: string;
        origin: 'user' | 'coordinator';
        grantText?: string;
      }
    | undefined;
  try {
    sent = withPublishFencedTransaction(deps, (fencedDeps): BuildSteerResult => {
      continuationOptions.replacing?.commit();
      claimClientMessage(fencedDeps.db, conversationId, body.clientMessageId);
      const now = nowMs();
      const human = continuationOptions.human ?? deps.steerOptions?.human ?? false;
      if (continuationOptions.answer !== undefined)
        settleQuestionAnswers(fencedDeps, conversationId, [continuationOptions.answer]);
      const messageRow = {
        id: human ? `human-${newRecordId()}` : newRecordId(),
        actor: human ? fencedDeps.user.displayName : (continuationOptions.actor ?? null),
        role: 'user' as const,
        content: body.content,
        createdAt: now,
        origin: continuationOptions.origin ?? (human ? 'user' : 'synthetic'),
      };
      insertMessageRow(
        fencedDeps,
        conversationId,
        messageRow,
        undefined,
        externalClientMessageId(continuationOptions.sseClientMessageId, body.clientMessageId),
      );
      const grantsHumanAttachments = messageRow.origin === 'user';
      const grantText = continuationOptions.answer?.grantText ?? body.content;
      if (grantsHumanAttachments)
        addUserMessageAttachmentGrants(fencedDeps.db, task.id, task.teamId, grantText);
      const startsNextTurn =
        continuationOptions.afterTurn === true ||
        task.phase === 'stopped' ||
        task.phase === 'confirm' ||
        task.phase === 'failed';
      const liveInput =
        isLiveOarSessionStatus(sessionRow.status) &&
        !(sessionRow.status === 'warm_idle' && startsNextTurn);
      const inputClientMessageId = body.clientMessageId ?? `build-steer-${newRecordId()}`;
      let deliverySessionRow = sessionRow;
      if (sessionRow.status === 'warm_idle' && startsNextTurn) {
        fencedDeps.db
          .update(sessionTable)
          .set({ status: 'disposed', closedAt: now, updatedAt: now })
          .where(eq(sessionTable.id, sessionRow.id))
          .run();
        deliverySessionRow = { ...sessionRow, status: 'disposed', closedAt: now, updatedAt: now };
      }
      if (fencedDeps.oarWorkers?.() === undefined) {
        throw new HttpError(503, 'OAR worker dispatch is unavailable.');
      }
      const humanOrigin = messageRow.origin === 'user';
      closeTaskCardsForSession(
        fencedDeps,
        sessionRow.id,
        humanOrigin ? ASK_CLOSED_BY_MESSAGE_REASON : AGENT_TURN_END_REASON,
        {
          includeParked: true,
          parkedOnly: true,
          cancelKind: humanOrigin ? 'superseded_by_message' : 'turn_ended',
        },
      );
      if (deliverySessionRow.machineId === null) {
        if (deliverySessionRow.status !== 'parked_offline') {
          throw new HttpError(409, 'OAR session has no runner.');
        }
        parkedFollowup = {
          sessionRow: deliverySessionRow,
          text: body.content,
          clientMessageId: inputClientMessageId,
          origin: grantsHumanAttachments ? 'user' : 'coordinator',
          ...(grantsHumanAttachments ? { grantText } : {}),
        };
      } else {
        enqueueOarWorkerFollowup(fencedDeps.db, {
          sessionId: sessionRow.id,
          teamId: task.teamId,
          machineId: deliverySessionRow.machineId,
          clientMessageId: inputClientMessageId,
          text: body.content,
        });
        drainFollowup = {
          sessionId: sessionRow.id,
          reopenTodo: liveInput,
          ...(grantsHumanAttachments ? { grantText } : {}),
        };
      }
      if (!liveInput) {
        if (task.phase !== 'building' && task.phase !== 'planning' && task.phase !== 'queued') {
          setTodoPhase(fencedDeps, task.id, 'queued', {
            lastRunAt: now,
            latestBuildId: sessionRow.id,
          });
        }
        const previousBuild = fencedDeps.db
          .select()
          .from(build)
          .where(eq(build.id, conversationId))
          .get();
        const keepRetryEpisode = human !== true && task.phase === 'failed';
        const retryAttempt = nextRetryAttempt(previousBuild?.retryAttempt ?? 0, keepRetryEpisode);
        const priorStopOrError =
          previousBuild === undefined
            ? null
            : previousBuild.errorMessage !== null && previousBuild.errorMessage !== STOP_MESSAGE
              ? previousBuild.errorMessage
              : (previousBuild.stop?.reason ?? previousBuild.errorMessage);
        if (
          previousBuild !== undefined &&
          priorStopOrError !== null &&
          !hasFailureRow(fencedDeps, conversationId, priorStopOrError)
        ) {
          insertMessageRow(fencedDeps, conversationId, {
            id: newRecordId(),
            role: 'system',
            content: buildFailureRowContent({
              reason: priorStopOrError,
              pr:
                previousBuild.prNumber !== null
                  ? { number: previousBuild.prNumber, url: previousBuild.prUrl }
                  : null,
            }),
            createdAt: now - 1,
          });
        }
        // The previous run's stop or failure is settled history; the resumed run starts clean.
        fencedDeps.db
          .update(build)
          .set({
            errorMessage: null,
            failureCode: null,
            failureDetail: null,
            stop: null,
            retryAttempt,
            retryClass: null,
            retryNextAt: null,
            retryParkReason: null,
          })
          .where(eq(build.id, conversationId))
          .run();
        const resumedBuild = fencedDeps.db
          .select()
          .from(build)
          .where(eq(build.id, conversationId))
          .get();
        if (resumedBuild !== undefined) publishBuild(fencedDeps, resumedBuild);
      }
      const result = {
        conversationId,
        message: messageRow,
        delivered: liveInput ? ('steer' as const) : ('new-turn' as const),
      };
      completeClientMessage(fencedDeps.db, conversationId, body.clientMessageId, result);
      continuationOptions.beforeCommit?.();
      return result;
    });
    if (parkedFollowup !== undefined) {
      const dispatchDeps = deps.oarWorkers?.();
      if (dispatchDeps === undefined) {
        throw new HttpError(503, 'OAR worker dispatch is unavailable.');
      }
      await appendFollowupToParkedOfflineSession(
        dispatchDeps,
        parkedFollowup.sessionRow,
        { text: parkedFollowup.text, clientMessageId: parkedFollowup.clientMessageId },
        {
          origin: parkedFollowup.origin,
          ...(parkedFollowup.grantText !== undefined
            ? { grantAttachmentTexts: [parkedFollowup.grantText] }
            : {}),
        },
      );
    }
    if (drainFollowup !== undefined) {
      const dispatchDeps = deps.oarWorkers?.();
      if (dispatchDeps === undefined) {
        throw new HttpError(503, 'OAR worker dispatch is unavailable.');
      }
      if (drainFollowup.grantText !== undefined) {
        try {
          grantWorkerAttachments(dispatchDeps, drainFollowup.sessionId, {
            texts: [drainFollowup.grantText],
            verify: true,
          });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          console.warn(
            `[build-steer] grant worker attachments failed for session ${drainFollowup.sessionId}: ${detail}`,
          );
        }
      }
      await drainOarSessionFollowups(dispatchDeps, drainFollowup.sessionId, {
        reopenTodo: drainFollowup.reopenTodo,
      });
    }
  } catch (error) {
    return replayAfterConflict<BuildSteerResult>(
      deps.db,
      conversationId,
      body.clientMessageId,
      error,
    );
  }
  return sent;
}

export async function sendBuildSteer(
  deps: BuildDeps,
  conversationId: string,
  body: { content: string; queuedMessageId?: string; clientMessageId?: string },
  options: BuildSteerOptions | boolean = {},
): Promise<BuildSteerResult> {
  const rawOptions = typeof options === 'boolean' ? { afterTurn: options } : options;
  const { db } = deps;
  let buildRow = db.select().from(build).where(eq(build.id, conversationId)).get();
  const todoId = buildRow?.todoId;
  const settled = () => {
    if (todoId !== undefined && body.clientMessageId !== undefined)
      refuseRemovedSend(db, todoId, body.clientMessageId);
    const stored = findClientMessage<BuildSteerResult>(db, conversationId, body.clientMessageId);
    const replaced = rawOptions.replacing?.messageId;
    return replaced !== undefined && stored?.message.id === replaced ? undefined : stored;
  };
  const replay = settled();
  if (replay !== undefined) return replay;
  if (!buildRow) {
    const sessionRow = workerSessionById(db, conversationId);
    const linkedTask =
      sessionRow === undefined
        ? undefined
        : db.select().from(todo).where(eq(todo.latestBuildId, sessionRow.id)).get();
    if (sessionRow !== undefined && linkedTask !== undefined) {
      return relayLiveOarSteer(deps, conversationId, body, linkedTask, sessionRow, rawOptions);
    }
    throw new HttpError(404, `conversation ${conversationId}`);
  }
  const automatic = (rawOptions.human ?? deps.steerOptions?.human) !== true;
  if (automatic) assertAutomaticRetryAllowed(deps, buildRow.todoId);
  else assertParkedBuildIdle(deps, buildRow);
  const deadTurnEnded =
    !automatic && !rawOptions.schedule ? endDeadBuildTurn(deps, conversationId) : false;
  const continuationOptions = deadTurnEnded ? { ...rawOptions, afterTurn: true } : rawOptions;
  let todoRow = db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  if (todoRow?.phase === 'closed' && todoRow.archivedAt === null)
    throw new BuildContinuationPhaseError();
  if (!todoRow || todoRow.archivedAt !== null || todoRow.latestBuildId !== conversationId)
    throw new HttpError(
      409,
      'Task cannot accept a message',
      todoRow?.archivedAt != null ? TASK_ARCHIVED : undefined,
    );
  const oarSession = workerSessionForBuild(db, buildRow);
  if (oarSession?.status === 'stopping') throw new HttpError(409, 'Worker is stopping');
  if (oarSession !== undefined && continuationOptions.schedule === undefined) {
    return relayLiveOarSteer(deps, conversationId, body, todoRow, oarSession, continuationOptions);
  }
  let targetBuildId = conversationId;
  let prClosed: 'closed' | null = null;
  todoRow = continuationTodo(deps, buildRow, continuationOptions);
  buildRow = ensureBuildPrNumber(deps, buildRow);
  if (projectOfTodo(db, todoRow)?.repoKind === 'local') {
    const admission = db
      .select()
      .from(autonomousMergeAdmission)
      .where(eq(autonomousMergeAdmission.buildId, buildRow.id))
      .get();
    // Only the persisted admission can attest that a local delivery already landed.
    if (admission?.state === 'merged') targetBuildId = newUuidv7();
  }
  if (githubPrOf(deps, todoRow, buildRow.prNumber) !== null) {
    const outcome = await probeReworkTargetPr(deps, buildRow, todoRow, true);
    const settledMeanwhile = settled();
    if (settledMeanwhile !== undefined) return settledMeanwhile;
    todoRow = continuationTodo(deps, buildRow, continuationOptions);
    if (outcome === 'merged') {
      throw new HttpError(
        409,
        `PR #${buildRow.prNumber} is already merged. Create a new task for further changes; this task cannot merge a second delivery.`,
      );
    }
    prClosed = outcome;
    if (prClosed === 'closed') targetBuildId = newUuidv7();
  }
  if (continuationOptions.schedule && targetBuildId !== conversationId) {
    throw new HttpError(
      409,
      'Scheduled continuation would require a new build after the previous delivery. Create a new task.',
    );
  }
  let sent: BuildSteerResult;
  try {
    sent = withPublishFencedTransaction(deps, (fencedDeps): BuildSteerResult => {
      continuationOptions.replacing?.commit();
      if (automatic) assertAutomaticRetryAllowed(fencedDeps, buildRow.todoId);
      claimClientMessage(fencedDeps.db, conversationId, body.clientMessageId);
      if (continuationOptions.schedule) {
        const wake = continuationOptions.schedule;
        const current = fencedDeps.db.select().from(schedule).where(eq(schedule.id, wake.id)).get();
        if (!current?.enabled || current.nextRunAt === null || current.nextRunAt > wake.at) {
          throw new HttpError(409, 'Scheduled wake is no longer enabled or due');
        }
        if (wake.createdBy.startsWith('worker:') && isWaitingPhase(todoRow?.phase ?? '')) {
          throw new HttpError(409, 'Worker schedule is waiting at a confirmation or review gate');
        }
      }
      if (body.queuedMessageId !== undefined) {
        // Queue delivery is retired; a caller still holding a message id is
        // replaying a send that no longer exists.
        throw new HttpError(409, 'Queued message was already delivered');
      }
      const now = nowMs();
      const human = continuationOptions.human ?? deps.steerOptions?.human ?? false;
      if (continuationOptions.answer !== undefined)
        settleQuestionAnswers(fencedDeps, conversationId, [continuationOptions.answer]);
      const answered =
        continuationOptions.answer !== undefined ||
        (human && settleWorkerReply(fencedDeps, conversationId, body.content) > 0);
      const messageRow = {
        id: human ? `human-${newRecordId()}` : newRecordId(),
        actor: human ? fencedDeps.user.displayName : (continuationOptions.actor ?? null),
        role: 'user' as const,
        content: body.content,
        createdAt: now,
        origin: continuationOptions.origin ?? (human ? 'user' : 'synthetic'),
      };
      const keepRetryEpisode = human !== true && todoRow?.phase === 'failed';
      const retryAttempt = nextRetryAttempt(buildRow.retryAttempt, keepRetryEpisode);
      if (targetBuildId !== conversationId) {
        fencedDeps.db
          .insert(build)
          .values({
            id: targetBuildId,
            todoId: buildRow.todoId,
            withPlan: false,
            prevPhase: todoRow?.phase ?? 'done',
            triggerSource: 'user',
            retryAttempt,
            retryClass: null,
            retryNextAt: null,
            retryParkReason: null,
            failureCode: null,
            failureDetail: null,
            createdAt: now,
          })
          .run();
        insertMessageRow(fencedDeps, targetBuildId, {
          id: newRecordId(),
          role: 'system',
          content:
            prClosed === 'closed'
              ? buildReworkNewBranchNote({
                  prNumber: buildRow.prNumber,
                  prUrl: buildRow.prUrl,
                  branch: conversationBranch(targetBuildId),
                  outcome: 'closed',
                })
              : `The previous build was merged locally. Continuing this task on a new branch: ${conversationBranch(targetBuildId)}.`,
          createdAt: now,
        });
      }
      if (!continuationOptions.schedule)
        insertMessageRow(
          fencedDeps,
          targetBuildId,
          messageRow,
          undefined,
          externalClientMessageId(continuationOptions.sseClientMessageId, body.clientMessageId),
        );
      const result = {
        conversationId: targetBuildId,
        message: messageRow,
        delivered: 'new-turn' as const,
      };
      completeClientMessage(fencedDeps.db, conversationId, body.clientMessageId, result);
      continuationOptions.beforeCommit?.();
      if (todoRow) {
        const grantText = continuationOptions.answer?.grantText ?? body.content;
        const grantsHumanAttachments =
          !continuationOptions.schedule && messageRow.origin === 'user';
        if (grantsHumanAttachments)
          addUserMessageAttachmentGrants(fencedDeps.db, todoRow.id, todoRow.teamId, grantText);
        fencedDeps.db
          .update(build)
          .set({
            errorMessage: null,
            failureCode: null,
            failureDetail: null,
            stop: null,
            prevPhase: todoRow?.phase ?? 'done',
            retryAttempt,
            retryClass: null,
            retryNextAt: null,
            retryParkReason: null,
          })
          .where(eq(build.id, targetBuildId))
          .run();
        const nextPhase =
          todoRow.phase === 'building' || todoRow.phase === 'planning' ? todoRow.phase : 'queued';
        if (!continuationOptions.schedule) {
          setTodoPhase(fencedDeps, todoRow.id, nextPhase, {
            lastRunAt: now,
            latestBuildId: targetBuildId,
          });
        }
        const scheduledStepId =
          continuationOptions.schedule !== undefined ? newRecordId() : undefined;
        if (continuationOptions.schedule && scheduledStepId !== undefined) {
          const wake = continuationOptions.schedule;
          const marked = fencedDeps.db
            .update(schedule)
            .set({
              lastRunAt: wake.at,
              lastRunStatus: 'started',
              lastRunError: null,
              retryNotBefore: null,
              lastRunStepId: scheduledStepId,
              nextRunAt: wake.next,
            })
            .where(
              and(
                eq(schedule.id, wake.id),
                eq(schedule.enabled, true),
                wake.expected === null
                  ? isNull(schedule.nextRunAt)
                  : eq(schedule.nextRunAt, wake.expected),
              ),
            )
            .run().changes;
          if (marked === 0) {
            if (!wake.triggered) {
              throw new HttpError(409, 'Scheduled wake is no longer due');
            }
            const queued = fencedDeps.db
              .update(schedule)
              .set({
                lastRunAt: wake.at,
                lastRunStatus: 'started',
                lastRunError: null,
                retryNotBefore: null,
                lastRunStepId: scheduledStepId,
              })
              .where(and(eq(schedule.id, wake.id), eq(schedule.enabled, true)))
              .run().changes;
            if (queued === 0) throw new HttpError(409, 'Scheduled wake is no longer due');
          }
        }
        const continuationStepId = scheduledStepId ?? targetBuildId;
        dispatchOarWorkerSession(fencedDeps, {
          sessionId: targetBuildId,
          teamId: todoRow.teamId,
          projectId: todoRow.projectId,
          prompt: [todoRow.spec, body.content, answered ? ANSWERS_CONTINUE_PROMPT : null]
            .filter((part) => part != null && part !== '')
            .join('\n\n'),
          ...(body.clientMessageId !== undefined ? { clientMessageId: body.clientMessageId } : {}),
          ...(grantsHumanAttachments
            ? {
                grantAttachmentTexts: [
                  grantText,
                  ...(typeof todoRow.spec === 'string' ? [todoRow.spec] : []),
                ],
              }
            : {}),
        });
        if (continuationOptions.schedule) {
          const wake = continuationOptions.schedule;
          insertMessageRow(fencedDeps, targetBuildId, {
            id: `schedule-wake-${continuationStepId}`,
            role: 'system',
            content: JSON.stringify({ kind: 'schedule-wake', stepId: continuationStepId }),
            createdAt: wake.at,
          });
          cancelPendingWorkerQuestions(
            fencedDeps,
            conversationId,
            'A new scheduled run started before an answer.',
          );
          setTodoPhase(fencedDeps, todoRow.id, nextPhase, {
            lastRunAt: now,
            latestBuildId: targetBuildId,
          });
        }
        const continued = fencedDeps.db
          .select()
          .from(build)
          .where(eq(build.id, targetBuildId))
          .get();
        if (continued) publishBuild(fencedDeps, continued);
      }
      return {
        conversationId: targetBuildId,
        message: messageRow,
        delivered: 'new-turn' as const,
      };
    });
  } catch (error) {
    return replayAfterConflict<BuildSteerResult>(db, conversationId, body.clientMessageId, error);
  }
  return sent;
}
