import { Navigate, useParams, useSearchParams } from 'react-router';
import { withoutConversationParams } from '../board/conversation-params.js';
import { PANE_PARAM, TASKS_TAB_PARAM } from '../board/work-panel.js';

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
  const next = withoutConversationParams(searchParams);
  if (id !== undefined) {
    next.set('project', id);
    next.set('chat', '1');
  }
  if (resolvedTab === 'scheduled') {
    next.set(PANE_PARAM, 'memory');
    next.set(TASKS_TAB_PARAM, resolvedTab);
  } else {
    if (pane !== undefined) next.set(PANE_PARAM, pane);
  }
  return <Navigate to={{ pathname: '/app', search: `?${next.toString()}` }} replace />;
}
