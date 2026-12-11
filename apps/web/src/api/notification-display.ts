import {
  conversationAppHref,
  type Locale,
  type NotificationRecord,
  notificationPlainText,
  notificationTitleText,
  renderServerNotice,
} from '@cairn/shared';

export function notificationDisplayFor(
  record: NotificationRecord,
  locale: Locale,
): { title: string; body: string; href: string } {
  const title =
    record.type === 'chief_message'
      ? record.entityRef.title || record.agent.name || 'Coordinator'
      : notificationTitleText(locale, record.type, record.entityRef.title);
  const rendered = record.notice === null ? '' : renderServerNotice(locale, record.notice);
  const body =
    rendered !== '' ? rendered : notificationPlainText(record.snippet ?? record.entityRef.title);
  const nextBody =
    record.type === 'build_review' &&
    record.entityRef.title !== '' &&
    (record.notice !== null || (record.snippet ?? '') !== '')
      ? `${record.entityRef.title} · ${body}`
      : body;
  return {
    title,
    body: nextBody === title ? '' : nextBody,
    href: conversationAppHref(record.entityId),
  };
}

/**
 * Layer 1 restraint (`orca#19858`): suppress foreground sound/popup when the
 * window is focused on that exact thread.
 */
export function shouldSuppressForegroundNotification(params: {
  windowFocused: boolean;
  activeThreadId: string | null | undefined;
  notificationEntityId: string;
}): boolean {
  if (!params.windowFocused) return false;
  if (!params.activeThreadId) return false;
  return params.activeThreadId === params.notificationEntityId;
}
