import {
  classifyStepFailure,
  isProviderAuthFailure,
  isProviderOutage,
  type MachineDoneBody,
} from '@cairn/shared';
import { providerHealth } from './provider-health.js';

export interface FallbackAgentRow {
  teamId: string;
  machineId: string | null;
  provider: string | null;
  modelId: string | null;
}
type AgentRow = FallbackAgentRow;
type StepRow = {
  fallback: { model: { provider: string; modelId: string } | null } | null;
  ranModel: { provider: string; modelId: string } | null;
};

export function modelKey(m: { provider: string; modelId: string }): string {
  return `${m.provider}/${m.modelId}`;
}

const GIT_FAILURE_PREFIX_RE = /^git [a-z-]+ failed \(/;

export function isGitFailure(message: string): boolean {
  return GIT_FAILURE_PREFIX_RE.test(message.trim());
}

export function effectiveModel(
  agentRow: Pick<AgentRow, 'provider' | 'modelId'>,
  stepRow: Pick<StepRow, 'fallback'>,
): { provider: string | null; modelId: string | null } {
  return stepRow.fallback?.model ?? { provider: agentRow.provider, modelId: agentRow.modelId };
}

export function ranModel(
  agentRow: Pick<AgentRow, 'provider' | 'modelId'> | null | undefined,
  stepRow: Pick<StepRow, 'ranModel' | 'fallback'>,
): { provider: string | null; modelId: string | null } {
  return (
    stepRow.ranModel ??
    stepRow.fallback?.model ?? {
      provider: agentRow?.provider ?? null,
      modelId: agentRow?.modelId ?? null,
    }
  );
}

export function isProviderAuthOutcome(outcome: MachineDoneBody): boolean {
  if (outcome.status !== 'failed') return false;
  if (outcome.failureCode === 'auth') return true;
  const msg = outcome.errorMessage ?? '';
  return !isGitFailure(msg) && isProviderAuthFailure(msg);
}

export function isProviderFailure(outcome: MachineDoneBody): boolean {
  if (outcome.status !== 'failed') return false;
  if (outcome.quotaBlock !== undefined || outcome.failureCode === 'auth') return true;
  const msg = outcome.errorMessage ?? '';
  if (isGitFailure(msg)) return false;
  const kind = classifyStepFailure(msg);
  return (
    kind === 'quota' ||
    kind === 'capacity' ||
    kind === 'network' ||
    (kind === 'other' && (isProviderAuthFailure(msg) || isProviderOutage(msg)))
  );
}

export function recordProviderOutcome(
  teamId: string | null,
  provider: string | null,
  outcome: MachineDoneBody,
  silent: boolean,
): void {
  if (teamId === null || provider === null) return;
  const key = `${teamId}/${provider}`;
  if (outcome.status === 'success' && !silent) providerHealth.recordSuccess(key);
  else if (isProviderAuthOutcome(outcome)) providerHealth.recordAuthFailure(key);
  else if (isProviderFailure(outcome)) providerHealth.recordFailure(key);
  else providerHealth.releaseProbe(key);
}
