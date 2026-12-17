export interface ChiefRouteThread {
  id: string;
  projectId?: string | null | undefined;
  archived?: boolean | undefined;
}

export type ChiefRouteTarget =
  | { kind: 'main' }
  | {
      kind: 'channel';
      threadId: string;
      projectId: string | null;
      archived: boolean;
    }
  | { kind: 'channel-archived'; projectId: string }
  | { kind: 'pending' }
  | { kind: 'failed' }
  | { kind: 'missing' };

export function chiefRouteTarget(input: {
  live: boolean;
  channelId: string | null;
  channelThread: ChiefRouteThread | null;
  channelProjectArchived: boolean;
  channelOpening: boolean;
  channelOpenFailed: boolean;
  channelProjectMissing: boolean;
  pinnedThread: ChiefRouteThread | null;
  pinnedPending: boolean;
  pinnedMissing: boolean;
}): ChiefRouteTarget {
  if (!input.live) return { kind: 'main' };
  if (input.channelId !== null) {
    if (input.channelThread !== null)
      return {
        kind: 'channel',
        threadId: input.channelThread.id,
        projectId: input.channelId,
        archived: input.channelThread.archived === true,
      };
    if (input.channelProjectArchived)
      return { kind: 'channel-archived', projectId: input.channelId };
    if (input.channelProjectMissing) return { kind: 'missing' };
    if (input.channelOpenFailed) return { kind: 'failed' };
    return { kind: 'pending' };
  }
  if (input.pinnedThread !== null)
    return {
      kind: 'channel',
      threadId: input.pinnedThread.id,
      projectId: input.pinnedThread.projectId ?? null,
      archived: input.pinnedThread.archived === true,
    };
  if (input.pinnedMissing) return { kind: 'missing' };
  if (input.pinnedPending) return { kind: 'pending' };
  return { kind: 'main' };
}
