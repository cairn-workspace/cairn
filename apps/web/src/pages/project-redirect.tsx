import { Navigate, useParams, useSearchParams } from 'react-router';
import { PANE_PARAM, TASKS_TAB_PARAM } from '../board/work-panel.js';
import { inAppTo } from '../nav/app-nav.js';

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
  const own = new URLSearchParams();
  if (id !== undefined) {
    own.set('project', id);
    own.set('chat', '1');
  }
  if (resolvedTab === 'scheduled') {
    own.set(PANE_PARAM, 'memory');
    own.set(TASKS_TAB_PARAM, resolvedTab);
  } else {
    if (pane !== undefined) own.set(PANE_PARAM, pane);
  }
  return <Navigate to={inAppTo(`/app?${own}`, searchParams)} replace />;
}
