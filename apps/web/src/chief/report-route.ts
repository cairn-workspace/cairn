import { useChiefThreads, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';

import { PANE_PARAM, paneOf } from '../board/work-panel.js';
import { inAppHref } from '../nav/app-nav.js';

export interface Channel {
  projectId: string | null;
  name: string | null;
}

export function channelHref(projectId: string, currentSearch = ''): string {
  const pane = paneOf(new URLSearchParams(currentSearch).get(PANE_PARAM));
  return inAppHref(`/app?project=${encodeURIComponent(projectId)}&chat=1`, currentSearch, {
    carry: pane !== null && pane !== 'artifact' ? [PANE_PARAM] : [],
  });
}

export function useChannelOf(): (threadId: string) => Channel | undefined {
  const { live, teamId } = useLiveData();
  const threads = useChiefThreads(teamId, live).data;
  const projects = useProjects(teamId, live, { includeArchived: true }).data;
  return (threadId) => {
    const thread = threads?.find((row) => row.id === threadId);
    if (thread === undefined) return undefined;
    const projectId = thread.projectId ?? null;
    if (projectId === null) return { projectId, name: null };
    return { projectId, name: projects?.find((p) => p.id === projectId)?.name ?? thread.title };
  };
}
