import {
  buildFailureRowContent,
  buildRestartPrompt,
  buildReworkNewBranchNote,
  buildReworkReuseNote,
  conversationBranch,
  type ModelRef,
  type StepActionOrigin,
  type TodoRecord,
  type TriggerSource,
  withRetryLessons,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { build } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId, newUuidv7, nowMs } from '../lib/ids.js';
import { t } from '../lib/ui.js';
import { type BuildDeps, publishBuild } from './build-core.js';
import { githubPrOf } from './build-lookups.js';
import { latestPrBuild, probeReworkTargetPr } from './build-pr-probe.js';
import { recordBuildFeedback } from './build-provenance.js';
import { hasFailureRow } from './build-rows.js';
import { assertParkedBuildIdle, hasActiveStep } from './build-step-state.js';
import { rewatchCreatingThread } from './chief.js';
import { claimClientMessage, completeClientMessage } from './client-message.js';
import { dispatchOarWorkerSession, externalClientMessageId } from './queued-send.js';
import { assertAutomaticRetryAllowed } from './retry-parking.js';
import {
  assertPermanentRefusalCleared,
  carriedRetryStreak,
  nextRetryAttempt,
  retryIsParked,
} from './retry-policy.js';
import { runReflexionCycle } from './skill-lifecycle.js';
import { getTodo, setTodoPhase } from './todos.js';
import { insertMessageRow } from './transcript.js';

function dispatchRestartOarWorker(
  deps: BuildDeps,
  input: {
    sessionId: string;
    teamId: string;
    projectId: string | null;
    prompt: string;
    clientMessageId?: string;
  },
): void {
  dispatchOarWorkerSession(deps, {
    sessionId: input.sessionId,
    teamId: input.teamId,
    projectId: input.projectId,
    prompt: input.prompt,
    ...(input.clientMessageId !== undefined ? { clientMessageId: input.clientMessageId } : {}),
  });
}

const RESTART_TRIGGER_SOURCE: Record<StepActionOrigin, TriggerSource> = {
  person: 'user',
  coordinator: 'chief',
  retry: 'retry',
  runtime: 'retry',
};

export async function restartFailedBuild(
  deps: BuildDeps,
  row: typeof build.$inferSelect,
  initialTodo: TodoRecord,
  body: { feedback: string; clientMessageId: string; model?: ModelRef },
  actorName: string,
  origin: StepActionOrigin,
  beforeCommit: (() => void) | undefined,
  sseClientMessageId?: string,
): Promise<void> {
  const buildId = row.id;
  let todoRecord = initialTodo;
  if (todoRecord.phase !== 'failed') {
    throw new HttpError(409, t('http.build.restart_phase', { phase: todoRecord.phase }));
  }
  const feedbackText = body.feedback.trim() === '' ? null : body.feedback;
  const resuming =
    row.retryParkReason != null || retryIsParked(row.errorMessage ?? '', row.failureCode);
  const continuesEpisode = origin !== 'person' && !resuming;
  const retryAttempt = nextRetryAttempt(row.retryAttempt, continuesEpisode);
  const retryStreak = carriedRetryStreak(row, continuesEpisode);
  // Reusable delivery evidence now comes from the latest PR build record.
  const reworkTarget = latestPrBuild(deps.db, row.todoId);
  const prClosed: 'merged' | 'closed' | null =
    reworkTarget !== null
      ? await probeReworkTargetPr(
          deps,
          reworkTarget,
          todoRecord,
          githubPrOf(deps, todoRecord, reworkTarget.prNumber) !== null,
        )
      : null;
  const afterCommit: (() => void)[] = [];
  let pendingReflexion: Parameters<typeof runReflexionCycle>[0] | null = null;
  const transcriptDeps = { ...deps, afterCommit };
  const continueOn = (conversationId: string) => {
    completeClientMessage(deps.db, buildId, body.clientMessageId, {
      delegated: true,
      delivered: 'restart',
      conversationId,
    });
    beforeCommit?.();
  };
  deps.db.transaction(() => {
    claimClientMessage(deps.db, buildId, body.clientMessageId, {
      delegated: true,
      delivered: 'restart',
    });
    const current = getTodo(deps, row.todoId);
    if (
      !current ||
      current.archivedAt !== null ||
      current.phase !== 'failed' ||
      current.latestBuildId !== row.id
    )
      throw new HttpError(
        409,
        'Task changed while restart was being prepared; retry from its current state.',
      );
    todoRecord = current;
    if (origin === 'retry') assertAutomaticRetryAllowed(deps, current.id);
    else {
      const liveBuild = deps.db.select().from(build).where(eq(build.id, row.id)).get() ?? row;
      if (origin !== 'person') assertPermanentRefusalCleared(liveBuild.errorMessage);
      assertParkedBuildIdle(deps, liveBuild);
    }
    rewatchCreatingThread(deps, current);
    if (reworkTarget !== null && prClosed === null) {
      const currentTarget = deps.db.select().from(build).where(eq(build.id, reworkTarget.id)).get();
      if (currentTarget) {
        if (origin !== 'person') assertPermanentRefusalCleared(currentTarget.errorMessage);
        assertParkedBuildIdle(deps, currentTarget);
      }
      if (hasActiveStep(deps, reworkTarget.id))
        throw new HttpError(409, 'Wait for active steps to finish before restarting this build.');
      const now = nowMs();
      const reuseLessons: string | null = null;
      recordBuildFeedback(deps.db, buildId, 'restart', 'build', body.feedback, actorName);
      if (feedbackText !== null && deps.skillsDir !== undefined) {
        pendingReflexion = {
          db: deps.db,
          skillsDir: deps.skillsDir,
          taskId: todoRecord.id,
          title: todoRecord.title,
          failureTrace: reworkTarget.errorMessage,
          ownerCorrection: feedbackText,
          now,
        };
      }
      if (feedbackText !== null) {
        insertMessageRow(
          transcriptDeps,
          reworkTarget.id,
          {
            id: newRecordId(),
            role: 'user',
            content: feedbackText,
            createdAt: now,
            origin: origin === 'person' ? 'user' : 'synthetic',
          },
          undefined,
          externalClientMessageId(sseClientMessageId, body.clientMessageId),
        );
      }
      if (
        reworkTarget.errorMessage !== null &&
        !hasFailureRow(deps, reworkTarget.id, reworkTarget.errorMessage)
      ) {
        insertMessageRow(transcriptDeps, reworkTarget.id, {
          id: newRecordId(),
          role: 'system',
          content: buildFailureRowContent({
            reason: reworkTarget.errorMessage,
            pr:
              reworkTarget.prNumber !== null
                ? { number: reworkTarget.prNumber, url: reworkTarget.prUrl }
                : null,
          }),
          createdAt: now - 1,
        });
      }
      insertMessageRow(transcriptDeps, reworkTarget.id, {
        id: newRecordId(),
        role: 'system',
        content: buildReworkReuseNote({ prNumber: reworkTarget.prNumber }),
        createdAt: now,
      });
      const restartPrompt = feedbackText !== null ? buildRestartPrompt(feedbackText) : undefined;
      deps.db
        .update(build)
        .set({
          errorMessage: null,
          failureCode: null,
          failureDetail: null,
          prevPhase: 'failed',
          retryAttempt,
          ...retryStreak,
          retryClass: null,
          retryNextAt: null,
          retryParkReason: null,
        })
        .where(eq(build.id, reworkTarget.id))
        .run();
      continueOn(reworkTarget.id);
      dispatchRestartOarWorker(deps, {
        sessionId: reworkTarget.id,
        teamId: todoRecord.teamId,
        projectId: todoRecord.projectId,
        prompt:
          withRetryLessons(
            [todoRecord.spec, restartPrompt]
              .filter((part) => part != null && part !== '')
              .join('\n\n'),
            'build',
            reuseLessons,
          ) ?? todoRecord.spec,
        clientMessageId: body.clientMessageId,
      });
      setTodoPhase(deps, todoRecord.id, 'queued', {
        latestBuildId: reworkTarget.id,
        lastRunAt: now,
      });
      const reusedRow = deps.db.select().from(build).where(eq(build.id, reworkTarget.id)).get();
      if (!reusedRow) throw new Error('build missing after update');
      publishBuild(deps, reusedRow);
      return;
    }
    const priorLessons: string | null = null;
    recordBuildFeedback(deps.db, buildId, 'restart', 'build', body.feedback, actorName);
    if (feedbackText !== null && deps.skillsDir !== undefined) {
      pendingReflexion = {
        db: deps.db,
        skillsDir: deps.skillsDir,
        taskId: todoRecord.id,
        title: todoRecord.title,
        failureTrace: row.errorMessage ?? '',
        ownerCorrection: feedbackText,
      };
    }
    const newId = newUuidv7();
    const createdAt = nowMs();
    deps.db
      .insert(build)
      .values({
        id: newId,
        todoId: todoRecord.id,
        withPlan: false,
        prevPhase: todoRecord.phase,
        triggerSource: RESTART_TRIGGER_SOURCE[origin],
        retryAttempt,
        ...retryStreak,
        retryClass: null,
        retryNextAt: null,
        retryParkReason: null,
        planDocId: null,
        errorMessage: null,
        failureCode: null,
        failureDetail: null,
        prUrl: null,
        prNumber: null,
        changes: null,
        diffHash: null,
        createdAt,
      })
      .run();
    if (feedbackText !== null) {
      insertMessageRow(
        transcriptDeps,
        newId,
        {
          id: newRecordId(),
          role: 'user',
          content: feedbackText,
          createdAt,
          origin: origin === 'person' ? 'user' : 'synthetic',
        },
        undefined,
        externalClientMessageId(sseClientMessageId, body.clientMessageId),
      );
    }
    if (prClosed !== null && reworkTarget !== null) {
      insertMessageRow(transcriptDeps, newId, {
        id: newRecordId(),
        role: 'system',
        content: buildReworkNewBranchNote({
          prNumber: reworkTarget.prNumber,
          prUrl: reworkTarget.prUrl,
          branch: conversationBranch(newId),
          outcome: prClosed,
        }),
        createdAt,
      });
    }
    const restartPrompt = feedbackText !== null ? buildRestartPrompt(feedbackText) : undefined;
    continueOn(newId);
    const stepPrompt =
      [restartPrompt, priorLessons].filter((part) => part != null && part !== '').join('\n\n') ||
      undefined;
    dispatchRestartOarWorker(deps, {
      sessionId: newId,
      teamId: todoRecord.teamId,
      projectId: todoRecord.projectId,
      prompt:
        [todoRecord.spec, stepPrompt].filter((part) => part != null && part !== '').join('\n\n') ||
        todoRecord.spec,
      clientMessageId: body.clientMessageId,
    });
    setTodoPhase(deps, todoRecord.id, 'queued', {
      latestBuildId: newId,
      lastRunAt: createdAt,
    });
    const newRow = deps.db.select().from(build).where(eq(build.id, newId)).get();
    if (!newRow) throw new Error('build missing after insert');
    publishBuild(deps, newRow);
    return;
  });
  for (const publish of afterCommit) publish();
  if (pendingReflexion !== null) {
    await runReflexionCycle(pendingReflexion).catch(() => {});
  }
}
