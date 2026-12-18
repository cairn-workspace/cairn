import { ARTIFACT_FROM_PARAM, withArtifact } from './artifact/artifact-route.js';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM } from './artifact-params.js';
import type { FileTarget } from './file-pane.js';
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
  if (next.pane !== 'memory') {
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
  if (next.pane === 'tasks' && next.tab === 'scheduled') params.set(TASKS_TAB_PARAM, 'scheduled');
  return params;
}
