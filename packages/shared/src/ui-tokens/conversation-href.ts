import { isChiefConversationId } from '../protocol/chief.js';

export function conversationAppHref(entityId: string, projectId?: string | null): string {
  if (isChiefConversationId(entityId)) {
    return `/app?chief=${encodeURIComponent(entityId)}`;
  }
  const encodedThread = encodeURIComponent(entityId);
  if (typeof projectId === 'string' && projectId.trim() !== '') {
    return `/app?project=${encodeURIComponent(projectId)}&thread=${encodedThread}`;
  }
  return `/app?thread=${encodedThread}`;
}

/**
 * Absolute public URL for a live conversation when `baseUrl` is configured
 * (whitespace and trailing slashes trimmed), or `''` when `baseUrl` or `entityId` is blank.
 */
export function conversationPublicUrl(baseUrl: string | undefined, entityId: string): string {
  const trimmed = (baseUrl ?? '').trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) end -= 1;
  const normalized = trimmed.slice(0, end);
  if (normalized === '' || entityId.trim() === '') return '';
  return `${normalized}${conversationAppHref(entityId)}`;
}
