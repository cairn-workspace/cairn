import type { OarStreamRecordPart } from './stream-mapper.js';

export interface HostToolsReadinessProbe {
  resetOpenReadiness(): void;
  lastToolsListCompletedAt(): number | null;
}

export class HostToolsUnavailableError extends Error {
  readonly code = 'host_tools_unavailable';
  readonly reason = 'mcp_preload_not_ready';
  readonly runtimeSessionId: string;

  constructor(runtimeSessionId: string) {
    super(
      `host_tools_unavailable: mcp_preload_not_ready for runtime session ${runtimeSessionId || 'unknown'}`,
    );
    this.name = 'HostToolsUnavailableError';
    this.runtimeSessionId = runtimeSessionId;
  }
}

export async function ensureHostToolsReadyAfterOpen<
  TSession extends { readonly id: string },
>(params: {
  readonly readiness: HostToolsReadinessProbe | undefined;
  readonly openAttempt: () => Promise<TSession>;
  readonly reopenAttempt: (previous: TSession) => Promise<TSession>;
  readonly disposeSession: (session: TSession) => Promise<void>;
  readonly onLifecyclePart: (part: OarStreamRecordPart) => void;
  readonly now?: () => number;
}): Promise<TSession> {
  const { readiness, openAttempt, reopenAttempt, disposeSession, onLifecyclePart } = params;
  const now = params.now ?? Date.now;
  if (readiness === undefined) {
    return await openAttempt();
  }

  readiness.resetOpenReadiness();
  const firstSession = await openAttempt();
  const firstResolvedAt = now();
  const firstReadyAt = readiness.lastToolsListCompletedAt();
  if (firstReadyAt !== null && firstReadyAt <= firstResolvedAt) {
    return firstSession;
  }

  onLifecyclePart({
    at: firstResolvedAt,
    kind: 'lifecycle',
    payload: {
      event: 'host_tools_reopen_retry',
      outcome: 'retrying',
      reason: 'mcp_preload_not_ready',
      runtimeSessionId: firstSession.id,
    },
  });
  await disposeSession(firstSession);

  readiness.resetOpenReadiness();
  const secondSession = await reopenAttempt(firstSession);
  const secondResolvedAt = now();
  const secondReadyAt = readiness.lastToolsListCompletedAt();
  if (secondReadyAt !== null && secondReadyAt <= secondResolvedAt) {
    return secondSession;
  }

  await disposeSession(secondSession);
  onLifecyclePart({
    at: secondResolvedAt,
    kind: 'lifecycle',
    payload: {
      event: 'host_tools_unavailable',
      outcome: 'failed',
      reason: 'mcp_preload_not_ready',
      runtimeSessionId: secondSession.id,
    },
  });
  throw new HostToolsUnavailableError(secondSession.id);
}
