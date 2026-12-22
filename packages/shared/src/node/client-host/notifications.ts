import { z } from 'zod';

export const NOTIFICATION_DELIVERY_ID_MAX_LENGTH = 128;

export const notificationDeliveryFailedBodySchema = z
  .object({
    deliveryId: z.string().min(1).max(NOTIFICATION_DELIVERY_ID_MAX_LENGTH),
  })
  .strict();

export type NotificationDeliveryFailedBody = z.infer<typeof notificationDeliveryFailedBodySchema>;

export interface NotificationDeliveryFailedDispatcher {
  subscribe(listener: (deliveryId: string) => void): () => void;
  emit(deliveryId: string | null | undefined): boolean;
  clear(): void;
}

let fallbackNotificationSeq = 0;

export function normalizeDeliveryId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > NOTIFICATION_DELIVERY_ID_MAX_LENGTH) {
    return null;
  }
  return trimmed;
}

export function buildNotificationDeliveryFailedPath(teamId: string, entityId: string): string {
  return `/api/teams/${encodeURIComponent(teamId)}/notifications/${encodeURIComponent(entityId)}/delivery-failed`;
}

const CAIRN_DEEP_LINK_HREF_RE = /^cairn:\/\/[^\s]+$/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function sanitizeNotificationHref(href: string | null | undefined): string | null {
  if (typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (trimmed.length === 0 || hasControlChar(trimmed)) return null;
  if (CAIRN_DEEP_LINK_HREF_RE.test(trimmed) && trimmed.length > 'cairn://'.length) {
    return trimmed;
  }
  if (trimmed.startsWith('/app')) {
    return trimmed;
  }
  return null;
}

export function notificationIdentifier(
  tag: string | null | undefined,
  nowMs: number = Date.now(),
  seq?: number,
): string {
  const trimmed = typeof tag === 'string' ? tag.trim() : '';
  if (trimmed.length > 0) return trimmed;
  let nextSeq: number;
  if (seq !== undefined) {
    nextSeq = seq;
  } else {
    fallbackNotificationSeq += 1;
    nextSeq = fallbackNotificationSeq;
  }
  return `cairn-${nowMs}-${nextSeq}`;
}

export function createNotificationDeliveryFailedDispatcher(): NotificationDeliveryFailedDispatcher {
  const listeners = new Set<(deliveryId: string) => void>();

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(deliveryId) {
      const normalized = normalizeDeliveryId(deliveryId);
      if (normalized === null) return false;
      for (const listener of listeners) {
        listener(normalized);
      }
      return true;
    },
    clear() {
      listeners.clear();
    },
  };
}
