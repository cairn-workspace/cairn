import { isChiefConversationId } from './records/chief.js';

/**
 * Relative `/app` deep link for a live conversation (`chief-*` -> `?chief=`,
 * non-chief thread -> `?thread=`), matching `apps/web/src/api/notification-display.ts`
 * and `apps/web/src/chief/chief-root.tsx`.
 */
export function conversationAppHref(entityId: string): string {
  return isChiefConversationId(entityId)
    ? `/app?chief=${encodeURIComponent(entityId)}`
    : `/app?thread=${encodeURIComponent(entityId)}`;
}

/**
 * Absolute public URL for a live conversation when `baseUrl` is configured
 * (whitespace and trailing slashes trimmed), or `''` when `baseUrl` or `entityId` is blank.
 */
export function conversationPublicUrl(baseUrl: string | undefined, entityId: string): string {
  const normalized = (baseUrl ?? '').trim().replace(/\/+$/, '');
  if (normalized === '' || entityId.trim() === '') return '';
  return `${normalized}${conversationAppHref(entityId)}`;
}
