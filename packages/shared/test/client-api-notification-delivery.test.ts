import { describe, expect, test } from 'vitest';
import { CAIRN_API_OP_BY_ID, createCairnApiClient } from '../src/protocol/client-api/index.js';

describe('chief.notification-delivery-failed client API op', () => {
  test('registers uiOnly POST op and sends deliveryId to the team notification endpoint', async () => {
    const op = CAIRN_API_OP_BY_ID.get('chief.notification-delivery-failed');
    expect(op).toBeDefined();
    expect(op?.uiOnly).toBe(true);
    expect(op?.method).toBe('POST');
    expect(op?.routeTemplate).toBe('/api/teams/:id/notifications/:entityId/delivery-failed');

    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const client = createCairnApiClient(
      async <T>(method: string, path: string, body?: unknown): Promise<T> => {
        calls.push({ method, path, body });
        return { ok: true } as T;
      },
    );

    const res = await client.chief.notificationDeliveryFailed('team/1', 'todo:9', 'deliv-42');
    expect(res).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/teams/team%2F1/notifications/todo%3A9/delivery-failed',
        body: { deliveryId: 'deliv-42' },
      },
    ]);
  });
});
