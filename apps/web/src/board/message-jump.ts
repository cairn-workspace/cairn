import type { ChiefStreamItem } from '../fixtures/records.js';
import { PANE_PARAM } from './work-panel.js';

export const MESSAGE_PARAM = 'msg';
export const MAX_MESSAGE_JUMP_PAGES = 20;

export interface MessageJumpView {
  loaded: boolean;
  stream: readonly ChiefStreamItem[];
  hasEarlier: boolean;
  loadingEarlier: boolean;
  failedEarlier: boolean;
  pagesLoaded: number;
}

export type MessageJumpStep =
  | { kind: 'idle' }
  | { kind: 'wait' }
  | { kind: 'focus'; messageId: string }
  | { kind: 'load-earlier' }
  | { kind: 'missing' };

export function messageHitHref(
  hit: { id: string; threadId: string; projectId: string | null },
  currentSearch: string,
  { keepPane = false }: { keepPane?: boolean } = {},
): string {
  return landHref(
    { requestId: hit.id, threadId: hit.threadId, projectId: hit.projectId },
    currentSearch,
    keepPane ? [PANE_PARAM] : [],
  );
}

export function memoryHitHref(
  memory: { id: string; projectId: string | null },
  currentSearch: string,
): string {
  const params = carriedParams(currentSearch);
  if (memory.projectId !== null) {
    params.set('project', memory.projectId);
    params.set('chat', '1');
  }
  params.set('memories', '1');
  params.set('memoryId', memory.id);
  return `/app?${params.toString()}`;
}

function carriedParams(currentSearch: string): URLSearchParams {
  const params = new URLSearchParams();
  const current = new URLSearchParams(currentSearch);
  for (const key of ['scenario', 'sim']) {
    const value = current.get(key);
    if (value !== null) params.set(key, value);
  }
  return params;
}

export function questionHitHref(
  question: { requestId: string; threadId: string | null; projectId: string | null },
  currentSearch: string,
  { keepPane = false }: { keepPane?: boolean } = {},
): string {
  return landHref(question, currentSearch, keepPane ? [PANE_PARAM] : []);
}

function landHref(
  target: { requestId: string; threadId: string | null; projectId: string | null },
  currentSearch: string,
  keep: readonly string[] = [],
): string {
  const params = carriedParams(currentSearch);
  const current = new URLSearchParams(currentSearch);
  for (const key of keep) {
    const value = current.get(key);
    if (value !== null) params.set(key, value);
  }
  if (target.projectId !== null) {
    params.set('project', target.projectId);
    params.set('chat', '1');
  } else if (target.threadId !== null) {
    params.set('chief', target.threadId);
  }
  params.set(MESSAGE_PARAM, target.requestId);
  return `/app?${params.toString()}`;
}

export function messageJumpStep(targetId: string | null, view: MessageJumpView): MessageJumpStep {
  if (targetId === null || targetId === '') return { kind: 'idle' };
  if (!view.loaded) return { kind: 'wait' };
  const matched = view.stream.find(
    (item) =>
      ('id' in item && item.id === targetId) ||
      ('requestId' in item && item.requestId === targetId),
  );
  if (matched !== undefined) {
    const resolvedId = 'id' in matched && matched.id !== undefined ? matched.id : targetId;
    return { kind: 'focus', messageId: resolvedId };
  }
  if (!view.hasEarlier || view.failedEarlier || view.pagesLoaded >= MAX_MESSAGE_JUMP_PAGES) {
    return { kind: 'missing' };
  }
  return view.loadingEarlier ? { kind: 'wait' } : { kind: 'load-earlier' };
}
