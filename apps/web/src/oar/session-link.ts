export interface OarWorkerSessionLink {
  sessionId: string;
}

export function oarSessionIdOfTodo(todo: unknown): string | null {
  if (typeof todo !== 'object' || todo === null) return null;
  const { oarSessionId } = todo as { oarSessionId?: unknown };
  return typeof oarSessionId === 'string' && oarSessionId !== '' ? oarSessionId : null;
}

export function oarWorkerSessionPath(sessionId: string): string {
  if (sessionId.trim() === '') {
    throw new Error('OAR worker session id is required');
  }
  return `/oar/sessions/${encodeURIComponent(sessionId)}`;
}
