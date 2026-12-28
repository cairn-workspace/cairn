import {
  type AgentTurnKind,
  agentTurnKindOf,
  type MachineDoneBody,
  type RuntimeBlock,
  type StepKind,
} from '@cairn/shared';
import type { OtelObservation } from '@cairn/shared/genai-conventions';
import { eq } from 'drizzle-orm';
import { runAfterCommit } from '../../db/commit-effects.js';
import { chiefThread } from '../../db/schema.js';
import { finishCoordinatorTurn, recordStepUsage } from '../coordinator/coordinator-steps.js';
import { type MachineDeps, type StepRow, stepTeamId } from '../machines/machine-deps.js';
import { ranModel, recordProviderOutcome } from '../providers/model-fallback.js';
import { coordinatorProfile, type RouteProfile } from '../providers/routing-rules.js';
import { readQuota } from '../step-groups/quota.js';

export function agentTurnKind(stepRow: { kind: StepKind; buildId: string }): AgentTurnKind {
  return agentTurnKindOf(stepRow.kind, stepRow.buildId);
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
    runtimeBlock?: RuntimeBlock;
  },
): { fellBack: boolean } {
  if (opts?.recordUsage) recordStepUsage(deps, stepRow, outcome.usage ?? []);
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
    ...(opts?.runtimeBlock !== undefined ? { runtimeBlock: opts.runtimeBlock } : {}),
  });
  if (opts?.stopComputer) {
    // stopStepComputer removed with VNC/desktop computer stack
  }
  return { fellBack: false };
}
