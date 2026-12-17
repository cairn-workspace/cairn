import { useChiefThreads, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';

import { PANE_PARAM, paneOf } from '../board/work-panel.js';

export interface Channel {
  projectId: string | null;
  name: string | null;
}

export function channelHref(projectId: string, currentSearch = ''): string {
  const params = new URLSearchParams();
  if (currentSearch !== '') {
    const current = new URLSearchParams(currentSearch);
    const scenario = current.get('scenario');
    if (scenario !== null) params.set('scenario', scenario);
    const sim = current.get('sim');
    if (sim !== null) params.set('sim', sim);
    const pane = paneOf(current.get(PANE_PARAM));
    if (pane !== null && pane !== 'artifact') params.set(PANE_PARAM, pane);
  }
  params.set('project', projectId);
  params.set('chat', '1');
  return `/app?${params.toString()}`;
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
