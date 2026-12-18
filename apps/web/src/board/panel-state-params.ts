import { ARTIFACT_FROM_PARAM, withArtifact } from './artifact/artifact-route.js';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM, type FileTarget } from './file-pane.js';
import type { SidePanelPane } from './side-panel-panes.js';
import { THREAD_PARAM } from './thread-copy.js';
import { PANE_PARAM, TASK_PARAM, TASKS_TAB_PARAM } from './work-panel.js';

export interface PanelStateTarget {
  pane: SidePanelPane | null;
  file: FileTarget | null;
  taskId?: string | null;
  tab?: 'scheduled' | null;
}

export function panelStateParams(
  current: URLSearchParams,
  next: PanelStateTarget,
  options: { keepThread?: boolean } = {},
): URLSearchParams {
  const params = new URLSearchParams(current);
  if (options.keepThread !== true) params.delete(THREAD_PARAM);
  params.delete(TASKS_TAB_PARAM);
  params.delete(ARTIFACT_PARAM);
  params.delete(ARTIFACT_NAME_PARAM);
  params.delete(ARTIFACT_FROM_PARAM);
  params.delete(PANE_PARAM);
  if (next.pane !== 'memory' || next.tab === 'scheduled') {
    params.delete('memories');
    params.delete('memoryId');
  }
  if (next.pane !== 'tasks') {
    params.delete(TASK_PARAM);
  } else if (next.taskId !== undefined) {
    if (next.taskId === null) params.delete(TASK_PARAM);
    else params.set(TASK_PARAM, next.taskId);
  }
  if (next.pane === 'artifact' && next.file !== null) return withArtifact(params, next.file);
  if (next.pane !== null && next.pane !== 'artifact') params.set(PANE_PARAM, next.pane);
  if (next.pane === 'memory' && next.tab === 'scheduled') params.set(TASKS_TAB_PARAM, 'scheduled');
  return params;
}

export function traceConversationSearch(
  current: URLSearchParams,
  projectId: string | null,
  surface: 'drawer' | 'dialog',
): URLSearchParams {
  const next = new URLSearchParams();
  const scenario = current.get('scenario');
  if (scenario !== null) next.set('scenario', scenario);
  if (projectId !== null) {
    next.set('project', projectId);
    next.set('chat', '1');
  }
  if (surface === 'dialog') next.set('trace', '1');
  else next.set(PANE_PARAM, 'trace');
  return next;
}
