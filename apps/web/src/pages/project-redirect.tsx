import { Navigate, useParams, useSearchParams } from 'react-router';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM } from '../board/file-pane.js';
import { THREAD_PARAM, VIEW_PARAM } from '../board/thread-copy.js';
import { PANE_PARAM, TASK_PARAM, TASKS_TAB_PARAM } from '../board/work-panel.js';

export function ProjectHomeRedirect({
  pane,
  tab,
}: {
  pane?: 'tasks' | 'memory';
  tab?: 'scheduled';
}) {
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const linkedTab = searchParams.get(TASKS_TAB_PARAM);
  const resolvedTab = tab ?? (linkedTab === 'scheduled' ? 'scheduled' : undefined);
  const next = new URLSearchParams(searchParams);
  next.delete(THREAD_PARAM);
  next.delete(VIEW_PARAM);
  next.delete(ARTIFACT_PARAM);
  next.delete(ARTIFACT_NAME_PARAM);
  if (id !== undefined) {
    next.set('project', id);
    next.set('chat', '1');
  }
  if (resolvedTab === 'scheduled') {
    next.delete('memories');
    next.delete('memoryId');
    next.delete(TASK_PARAM);
    next.set(PANE_PARAM, 'memory');
    next.set(TASKS_TAB_PARAM, resolvedTab);
  } else {
    if (pane !== undefined) next.set(PANE_PARAM, pane);
    else next.delete(PANE_PARAM);
    next.delete(TASKS_TAB_PARAM);
  }
  return <Navigate to={{ pathname: '/app', search: `?${next.toString()}` }} replace />;
}
