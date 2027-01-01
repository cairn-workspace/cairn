import type { OarStreamRecordPart } from './stream-mapper.js';

export const DEFAULT_HOST_TOOLS_READINESS_GRACE_MS = 1500;

export interface HostToolsReadinessProbe {
  resetOpenReadiness(): void;
  lastToolsListCompletedAt(): number | null;
  waitForToolsListReady?(timeoutMs: number): Promise<number | null>;
  lastReadinessFailure?(): string | null;
}

export class HostToolsOpenAbortedError extends Error {
  constructor() {
    super('the worker session was aborted while opening');
    this.name = 'HostToolsOpenAbortedError';
  }
}

export class HostToolsUnavailableError extends Error {
  readonly code = 'host_tools_unavailable';
  readonly reason = 'mcp_preload_not_ready';
  readonly runtimeSessionId: string;
  readonly diagnostic: string | undefined;

  constructor(runtimeSessionId: string, diagnostic?: string) {
    const detail = diagnostic?.trim();
    super(
      detail
        ? `host_tools_unavailable: mcp_preload_not_ready for runtime session ${runtimeSessionId || 'unknown'} (${detail})`
        : `host_tools_unavailable: mcp_preload_not_ready for runtime session ${runtimeSessionId || 'unknown'}`,
    );
    this.name = 'HostToolsUnavailableError';
    this.runtimeSessionId = runtimeSessionId;
    this.diagnostic = detail || undefined;
  }
}

async function waitForReadiness(
  readiness: HostToolsReadinessProbe,
  resolvedAt: number,
  graceMs: number,
  aborted?: Promise<unknown>,
): Promise<number | null> {
  const immediate = readiness.lastToolsListCompletedAt();
  if (immediate !== null) {
    return immediate <= resolvedAt ? immediate : null;
  }
  if (graceMs > 0 && readiness.waitForToolsListReady !== undefined) {
    if (aborted !== undefined) {
      return await Promise.race([
        readiness.waitForToolsListReady(graceMs),
        aborted.then(
          () => null,
          () => null,
        ),
      ]);
    }
    return await readiness.waitForToolsListReady(graceMs);
  }
  return null;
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
  readonly readinessGraceMs?: number;
  readonly maxReopenRetries?: number;
  readonly abortSession?: (session: TSession) => Promise<void>;
  readonly isAborted?: () => boolean;
  readonly aborted?: Promise<unknown>;
}): Promise<TSession> {
  const {
    readiness,
    openAttempt,
    reopenAttempt,
    abortSession,
    disposeSession,
    onLifecyclePart,
    isAborted,
    aborted,
  } = params;
  const now = params.now ?? Date.now;
  const closeAbortedSession = async (session: TSession): Promise<void> => {
    await abortSession?.(session);
    await disposeSession(session);
  };
  if (isAborted?.() === true) {
    throw new HostToolsOpenAbortedError();
  }
  if (readiness === undefined) {
    const session = await openAttempt();
    if (isAborted?.() === true) {
      await closeAbortedSession(session);
      throw new HostToolsOpenAbortedError();
    }
    return session;
  }

  const graceMs = Math.max(0, params.readinessGraceMs ?? DEFAULT_HOST_TOOLS_READINESS_GRACE_MS);
  const maxReopenRetries = Math.max(0, params.maxReopenRetries ?? 1);

  let attempt = 0;
  let previousSession: TSession | undefined;
  while (true) {
    if (isAborted?.() === true) {
      throw new HostToolsOpenAbortedError();
    }
    readiness.resetOpenReadiness();
    const session =
      attempt === 0 || previousSession === undefined
        ? await openAttempt()
        : await reopenAttempt(previousSession);
    if (isAborted?.() === true) {
      await closeAbortedSession(session);
      throw new HostToolsOpenAbortedError();
    }
    const resolvedAt = now();
    const readyAt = await waitForReadiness(readiness, resolvedAt, graceMs, aborted);
    if (isAborted?.() === true) {
      await closeAbortedSession(session);
      throw new HostToolsOpenAbortedError();
    }
    if (readyAt !== null) {
      return session;
    }

    const diagnostic = readiness.lastReadinessFailure?.()?.trim() || undefined;
    if (attempt < maxReopenRetries) {
      onLifecyclePart({
        at: resolvedAt,
        kind: 'lifecycle',
        payload: {
          event: 'host_tools_reopen_retry',
          outcome: 'retrying',
          reason: 'mcp_preload_not_ready',
          runtimeSessionId: session.id,
          ...(diagnostic !== undefined ? { diagnostic } : {}),
        },
      });
      await disposeSession(session);
      previousSession = session;
      attempt += 1;
      continue;
    }

    await disposeSession(session);
    onLifecyclePart({
      at: resolvedAt,
      kind: 'lifecycle',
      payload: {
        event: 'host_tools_unavailable',
        outcome: 'failed',
        reason: 'mcp_preload_not_ready',
        runtimeSessionId: session.id,
        ...(diagnostic !== undefined ? { diagnostic } : {}),
      },
    });
    throw new HostToolsUnavailableError(session.id, diagnostic);
  }
}
