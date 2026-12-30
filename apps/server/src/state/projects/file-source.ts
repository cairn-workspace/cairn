import type { MessageFileSource } from '../../db/schema.js';
import { messageFileReferences } from '../../services/conversations/message-file-references.js';

export type { MessageFileSource };

/** Whether a stored source can authorize a read: a named runner plus its opaque workspace token. */
export function eligibleFileSource(
  source: MessageFileSource | null | undefined,
): source is MessageFileSource & { machineId: string; workspace: string } {
  return (
    source !== null &&
    source !== undefined &&
    typeof source.machineId === 'string' &&
    source.machineId !== '' &&
    typeof source.workspace === 'string' &&
    source.workspace !== ''
  );
}

/** The only thing a browser, history page or SSE event learns about a source. */
export function workspaceFileLinksOf(
  source: MessageFileSource | null | undefined,
  content: unknown,
  role: unknown,
): { workspaceFileLinks: true; workspaceFilePaths: string[] } | Record<string, never> {
  return role === 'assistant' && eligibleFileSource(source)
    ? { workspaceFileLinks: true, workspaceFilePaths: messageFileReferences(content) }
    : {};
}

/** Remove the private source from a row-shaped value and project eligibility only. */
export function publicFileSourceRow<T extends object>(
  row: T,
): Omit<T, 'fileSource' | 'workspaceFileLinks'> & {
  workspaceFileLinks?: true;
  workspaceFilePaths?: string[];
} {
  const {
    fileSource,
    workspaceFileLinks: _supplied,
    workspaceFilePaths: _paths,
    ...rest
  } = row as T & {
    fileSource?: MessageFileSource | null;
    workspaceFileLinks?: unknown;
    workspaceFilePaths?: unknown;
    content?: unknown;
    role?: unknown;
  };
  return { ...rest, ...workspaceFileLinksOf(fileSource, rest.content, rest.role) } as Omit<
    T,
    'fileSource' | 'workspaceFileLinks'
  > & { workspaceFileLinks?: true; workspaceFilePaths?: string[] };
}

export function sameFileSource(
  a: MessageFileSource | null | undefined,
  b: MessageFileSource | null | undefined,
): boolean {
  if (a == null || b == null) return a == null && b == null;
  return (
    a.stepId === b.stepId &&
    a.machineId === b.machineId &&
    a.generation === b.generation &&
    (a.workspace ?? null) === (b.workspace ?? null)
  );
}

/**
 * What a write leaves on a row. `existing` is `undefined` when the row id is new, otherwise the
 * stored source. A rewrite never inherits or restores authority: if the row was written by another
 * step, generation or runner, or was never stamped, or the writer cannot vouch, the result is null,
 * and a null stays null for every later write. Only the same attempt may refine its own stamp.
 */
export function resolveFileSource(
  existing: MessageFileSource | null | undefined,
  incoming: MessageFileSource | null | undefined,
): MessageFileSource | null {
  if (existing === undefined) return incoming ?? null;
  if (existing === null || incoming === null || incoming === undefined) return null;
  if (existing.generation === null || existing.stepId !== incoming.stepId) return null;
  if (existing.generation !== incoming.generation) return null;
  if (
    existing.machineId !== null &&
    incoming.machineId !== null &&
    existing.machineId !== incoming.machineId
  ) {
    return null;
  }
  return incoming;
}
