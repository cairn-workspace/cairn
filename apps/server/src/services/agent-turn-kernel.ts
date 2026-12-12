import {
  type AgentTurnKind,
  agentTurnKindOf,
  type MachineDoneBody,
  type OtelObservation,
  type StepKind,
  type TranscriptUserOrigin,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { runAfterCommit } from '../db/commit-effects.js';
import { chiefMessage, chiefThread, type MessageFileSource, message } from '../db/schema.js';
import { releaseUnconsumedSteer } from './chief-turns.js';
import { finishCoordinatorTurn, recordStepUsage } from './coordinator-steps.js';
import {
  isChiefConversation,
  type MachineDeps,
  type StepRow,
  stepTeamId,
  upsertChiefRow,
  upsertMessage,
} from './machine-deps.js';
import { ranModel, recordProviderOutcome } from './model-fallback.js';
import { stepScopeProjectId } from './picked-project.js';
import { coordinatorProfile, type RouteProfile } from './routing-rules.js';
import { readQuota } from './step-groups/quota.js';

export function agentTurnKind(stepRow: { kind: StepKind; buildId: string }): AgentTurnKind {
  return agentTurnKindOf(stepRow.kind, stepRow.buildId);
}

export function emitTurnRow(
  deps: MachineDeps,
  stepRow: Pick<StepRow, 'id' | 'buildId' | 'scopeProjectId' | 'prompt'>,
  row: {
    id: string;
    role: 'system' | 'user' | 'assistant';
    content: unknown;
    createdAt: number;
  },
  opts?: {
    origin?: TranscriptUserOrigin | null;
    /** Server-stamped provenance; omitted or null clears any stamp a rewritten row carried. */
    fileSource?: MessageFileSource | null;
  },
): void {
  if (isChiefConversation(stepRow.buildId)) {
    upsertChiefRow(deps, {
      id: row.id,
      threadId: stepRow.buildId,
      role: row.role,
      content: row.content,
      createdAt: row.createdAt,
      projectId: stepScopeProjectId(stepRow),
      ...(opts?.origin !== undefined ? { origin: opts.origin } : {}),
      ...(opts?.fileSource !== undefined ? { fileSource: opts.fileSource } : {}),
    });
    return;
  }
  upsertMessage(deps, {
    id: row.id,
    conversationId: stepRow.buildId,
    role: row.role,
    content: row.content,
    createdAt: row.createdAt,
    ...(opts?.origin !== undefined ? { origin: opts.origin } : {}),
    ...(opts?.fileSource !== undefined ? { fileSource: opts.fileSource } : {}),
  });
}

export function emitTurnTextDelta(deps: MachineDeps, stepRow: StepRow, text: string): void {
  if (text === '') return;
  deps.convHub?.publishTextDelta(stepRow.buildId, text);
}

export function readTurnTranscriptContents(
  db: MachineDeps['db'],
  stepRow: Pick<StepRow, 'kind' | 'buildId'>,
): unknown[] {
  if (agentTurnKind(stepRow) === 'coordinator') {
    return db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, stepRow.buildId))
      .all()
      .map((row) => row.content);
  }
  return db
    .select({ content: message.content })
    .from(message)
    .where(eq(message.conversationId, stepRow.buildId))
    .all()
    .map((row) => row.content);
}

export function releaseStallRecoveryHold(
  _deps: MachineDeps,
  _opts: {
    stepId: string;
    machineId: string | null;
    expectedGeneration: number | undefined;
    requireRecoveredTimestamp?: boolean;
    requireMachineOwner?: boolean;
  },
): void {
  // Stall-recovery holds lived on the `step` row; that table is dropped, so there is nothing to
  // release.
}

export function recordTurnProviderOutcome(
  deps: MachineDeps,
  stepRow: StepRow,
  agent: RouteProfile,
  outcome: MachineDoneBody,
  silent: boolean,
  deferred = true,
): void {
  const teamId = stepTeamId(deps, stepRow);
  const { provider } = ranModel(agent, readQuota(deps.db, stepRow.id));
  if (deferred) {
    runAfterCommit(deps, 'recordProviderOutcome', () =>
      recordProviderOutcome(teamId, provider, outcome, silent),
    );
    return;
  }
  recordProviderOutcome(teamId, provider, outcome, silent);
}

export function chiefStepAgent(deps: MachineDeps, stepRow: StepRow): RouteProfile | null {
  if (agentTurnKind(stepRow) !== 'coordinator') return null;
  const thread = deps.db
    .select({ teamId: chiefThread.teamId, projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(eq(chiefThread.id, stepRow.buildId))
    .get();
  return thread
    ? coordinatorProfile(deps.db, thread.teamId, thread.projectId, stepRow.buildId)
    : null;
}

export function settleCoordinatorTurn(
  deps: MachineDeps,
  stepRow: StepRow,
  outcome: MachineDoneBody,
  opts?: {
    observation?: OtelObservation;
    recordUsage?: boolean;
    clearStopPending?: boolean;
    deferProviderOutcome?: boolean;
    alreadyReleasedSteer?: boolean;
    alreadyRecordedOutcome?: boolean;
    chiefAgent?: RouteProfile | null;
    stopComputer?: boolean;
    endedToReadMessage?: boolean;
    assistantText?: string;
  },
): { fellBack: boolean } {
  if (opts?.recordUsage) recordStepUsage(deps, stepRow, outcome.usage ?? []);
  // Clearing stop-pending wrote a dropped step table; there is no row to clear.
  if (!opts?.alreadyReleasedSteer) releaseUnconsumedSteer(deps.db, stepRow);
  const chiefAgent =
    opts?.chiefAgent !== undefined ? opts.chiefAgent : chiefStepAgent(deps, stepRow);
  if (!opts?.alreadyRecordedOutcome && chiefAgent !== null) {
    recordTurnProviderOutcome(
      deps,
      stepRow,
      chiefAgent,
      outcome,
      false,
      opts?.deferProviderOutcome ?? false,
    );
  }
  finishCoordinatorTurn(deps, stepRow, outcome, opts?.observation, {
    endedToReadMessage: opts?.endedToReadMessage ?? false,
    ...(opts?.assistantText !== undefined ? { assistantText: opts.assistantText } : {}),
  });
  if (opts?.stopComputer) {
    // stopStepComputer removed with VNC/desktop computer stack
  }
  return { fellBack: false };
}
