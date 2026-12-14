export interface OarWorkerSessionLink {
  sessionId: string;
}

interface SessionCarrier {
  /** Added by the server alongside the build ref; optional so web typechecks standalone. */
  oarSessionId?: string | null;
  latestBuildId?: string | null;
}

/**
 * The session a task's live worker stream should attach to. `oarSessionId` is
 * the canonical ref; older tasks only carry a build ref, which the OAR
 * sessions API accepts as a session id. Never throws on partial records.
 */
export function oarSessionIdOfTodo(todo: unknown): string | null {
  if (typeof todo !== 'object' || todo === null) return null;
  const { oarSessionId, latestBuildId } = todo as SessionCarrier;
  if (typeof oarSessionId === 'string' && oarSessionId !== '') return oarSessionId;
  if (typeof latestBuildId === 'string' && latestBuildId !== '') return latestBuildId;
  return null;
}

export function oarWorkerSessionPath(sessionId: string): string {
  if (sessionId.trim() === '') {
    throw new Error('OAR worker session id is required');
  }
  return `/oar/sessions/${encodeURIComponent(sessionId)}`;
}
