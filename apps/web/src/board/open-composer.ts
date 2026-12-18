import { useCallback } from 'react';
import { matchPath, useLocation, useNavigate } from 'react-router';
import { inAppTo } from '../nav/app-nav.js';

export interface ComposeState {
  compose: number;
}

export function composeRequest(state: unknown): number | null {
  return typeof state === 'object' && state !== null && 'compose' in state
    ? Number((state as ComposeState).compose)
    : null;
}

export function useOpenComposer(): (projectId?: string | null) => void {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  return useCallback(
    (projectId?: string | null) => {
      const routeProject =
        pathname === '/app'
          ? new URLSearchParams(search).get('project')
          : (matchPath('/app/project/:id/*', pathname)?.params.id ?? null);
      const project = projectId ?? routeProject;
      const destination =
        project != null ? `/app?project=${encodeURIComponent(project)}&chat=1` : '/app';
      const target = inAppTo(destination, search);
      const state: ComposeState = { compose: Date.now() };
      navigate(target, { state, replace: pathname === '/app' && search === target.search });
    },
    [navigate, pathname, search],
  );
}
