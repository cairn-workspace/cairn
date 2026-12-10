import { Navigate, useParams, useSearchParams } from 'react-router';
import { useChiefThreads } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useRunTrace } from './run-trace-api.js';
import { TRACE_PARAM, TRACE_RUN_PARAM } from './trace-nav.js';

export function RunRedirect() {
  const { runId } = useParams();
  const [params] = useSearchParams();
  const { live, teamId } = useLiveData();
  const detail = useRunTrace(runId ?? null);
  const threads = useChiefThreads(teamId, live && detail.data !== undefined);
  const next = new URLSearchParams();
  const scenario = params.get('scenario');
  if (scenario !== null) next.set('scenario', scenario);
  const sim = params.get('sim');
  if (sim !== null) next.set('sim', sim);
  if (params.get('thread') !== null) next.set('thread', params.get('thread') ?? '');
  // A task trace and a Coordinator trace open the same global RunTrace dialog:
  // the dialog resolves whichever record the id names.
  next.set(TRACE_PARAM, '1');
  if (runId !== undefined) next.set(TRACE_RUN_PARAM, runId);
  if (detail.data?.kind === 'coordinator') {
    if (live && threads.data === undefined) return null;
    const project = (threads.data ?? []).find(
      (thread) => thread.id === detail.data?.threadId,
    )?.projectId;
    next.delete('thread');
    if (project != null) {
      next.set('project', project);
      next.set('chat', '1');
    }
  }
  if (detail.isError) {
    const fallback = new URLSearchParams();
    if (scenario !== null) fallback.set('scenario', scenario);
    if (sim !== null) fallback.set('sim', sim);
    return <Navigate to={{ pathname: '/app', search: `?${fallback.toString()}` }} replace />;
  }
  if (runId !== undefined && detail.data === undefined) return null;
  return <Navigate to={{ pathname: '/app', search: `?${next.toString()}` }} replace />;
}
