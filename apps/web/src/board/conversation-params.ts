import { ARTIFACT_FROM_PARAM } from './artifact/artifact-route.js';
import { ARTIFACT_NAME_PARAM, ARTIFACT_PARAM } from './artifact-params.js';
import { MESSAGE_PARAM } from './message-jump.js';
import { THREAD_PARAM, VIEW_PARAM } from './thread-copy.js';
import { PANE_PARAM, TASK_PARAM, TASKS_TAB_PARAM } from './work-panel.js';

export const CONVERSATION_PARAMS: readonly string[] = [
  THREAD_PARAM,
  VIEW_PARAM,
  PANE_PARAM,
  TASKS_TAB_PARAM,
  TASK_PARAM,
  ARTIFACT_PARAM,
  ARTIFACT_NAME_PARAM,
  ARTIFACT_FROM_PARAM,
  MESSAGE_PARAM,
  'chief',
  'machine',
  'memories',
  'memoryId',
];

export function withoutConversationParams(current: URLSearchParams | string): URLSearchParams {
  const params = new URLSearchParams(current);
  for (const key of CONVERSATION_PARAMS) params.delete(key);
  return params;
}

export function projectSwitchSearch(plain: string, projectId: string): string {
  const next = withoutConversationParams(plain);
  next.set('project', projectId);
  next.set('chat', '1');
  return `?${next}`;
}
