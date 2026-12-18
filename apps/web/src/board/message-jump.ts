import type { ChiefStreamItem } from '../fixtures/records.js';
import { inAppHref } from '../nav/app-nav.js';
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
  const own = new URLSearchParams();
  if (memory.projectId !== null) {
    own.set('project', memory.projectId);
    own.set('chat', '1');
  }
  own.set('memories', '1');
  own.set('memoryId', memory.id);
  return inAppHref(`/app?${own}`, currentSearch);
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
  carry: readonly string[],
): string {
  const own = new URLSearchParams();
  if (target.projectId !== null) {
    own.set('project', target.projectId);
    own.set('chat', '1');
  } else if (target.threadId !== null) {
    own.set('chief', target.threadId);
  }
  own.set(MESSAGE_PARAM, target.requestId);
  return inAppHref(`/app?${own}`, currentSearch, { carry });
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
