import { createContext } from 'react';

export const ArtifactScopeContext = createContext<string | null>(null);

export function threadArtifactScope(threadId: string | null | undefined): string | null {
  return threadId == null ? null : `thread:${threadId}`;
}
