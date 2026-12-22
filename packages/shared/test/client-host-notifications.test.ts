import { describe, expect, test } from 'vitest';
import {
  buildNotificationDeliveryFailedPath,
  createNotificationDeliveryFailedDispatcher,
  normalizeDeliveryId,
  notificationDeliveryFailedBodySchema,
  notificationIdentifier,
  sanitizeNotificationHref,
} from '../src/node/client-host/notifications.js';

describe('client-host notification delivery-failed contract', () => {
  test('validates delivery-failed payload schema matching server route', () => {
    expect(notificationDeliveryFailedBodySchema.safeParse({ deliveryId: 'del-123' }).success).toBe(
      true,
    );
    expect(notificationDeliveryFailedBodySchema.safeParse({ deliveryId: '' }).success).toBe(false);
    expect(
      notificationDeliveryFailedBodySchema.safeParse({ deliveryId: 'x'.repeat(129) }).success,
    ).toBe(false);
    expect(
      notificationDeliveryFailedBodySchema.safeParse({ deliveryId: 'ok', extra: 1 }).success,
    ).toBe(false);
  });

  test('builds encoded server delivery-failed path and normalizes identifiers', () => {
    expect(buildNotificationDeliveryFailedPath('team/1', 'ent 2')).toBe(
      '/api/teams/team%2F1/notifications/ent%202/delivery-failed',
    );
    expect(normalizeDeliveryId('  del-42  ')).toBe('del-42');
    expect(normalizeDeliveryId('   ')).toBeNull();
    expect(normalizeDeliveryId(null)).toBeNull();
    expect(sanitizeNotificationHref('/app/tasks/1')).toBe('/app/tasks/1');
    expect(sanitizeNotificationHref('cairn://chief')).toBe('cairn://chief');
    expect(sanitizeNotificationHref('cairn://todo/t1')).toBe('cairn://todo/t1');
    expect(sanitizeNotificationHref('cairn://machines/authorize?enroll=enr-1')).toBe(
      'cairn://machines/authorize?enroll=enr-1',
    );
    expect(sanitizeNotificationHref('cairn://')).toBeNull();
    expect(sanitizeNotificationHref('cairn://todo/t1\r\nInjected')).toBeNull();
    expect(sanitizeNotificationHref('https://evil.example/app')).toBeNull();
    expect(sanitizeNotificationHref('/app/tasks\r\nInjected')).toBeNull();
    expect(notificationIdentifier('  tag-1  ')).toBe('tag-1');
    expect(notificationIdentifier(null, 1_700_000_000_000, 7)).toBe('cairn-1700000000000-7');
  });

  test('dispatches only valid trimmed deliveryIds to subscribed listeners', () => {
    const dispatcher = createNotificationDeliveryFailedDispatcher();
    const seen: string[] = [];
    const unsub = dispatcher.subscribe((id) => seen.push(id));

    expect(dispatcher.emit('  del-1  ')).toBe(true);
    expect(dispatcher.emit('   ')).toBe(false);
    expect(dispatcher.emit(undefined)).toBe(false);
    expect(dispatcher.emit('x'.repeat(129))).toBe(false);

    unsub();
    expect(dispatcher.emit('del-2')).toBe(true);
    expect(seen).toEqual(['del-1']);
  });
});
