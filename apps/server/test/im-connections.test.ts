import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createImConnectionManager } from '../src/integrations/im/connections.js';
import type { ImAdapter, ImLiveSession } from '../src/integrations/im/types.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;

beforeEach(async () => {
  s = await bootServer();
});

afterEach(async () => {
  s.dispose();
});

describe('im connections', () => {
  test('creates, lists, records diagnostics, reconnects, and deletes connections', async () => {
    const live = new Map<string, ImLiveSession>();
    const mixed = new Set<string>();
    const pendingStatusTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const clearSendFailure = vi.fn();
    let stopCount = 0;

    const adapter: ImAdapter = {
      platform: 'slack',
      check: async (fields) =>
        fields.token === 'ok'
          ? { ok: true, accountLabel: 'Workspace A' }
          : { ok: false, reason: 'bad token' },
      connect: async (_fields, handlers) => {
        handlers.onStatus('ready', 'connected');
        handlers.onOffset?.('42');
        return {
          send: async () => {},
          stop: async () => {
            stopCount += 1;
          },
          offset: () => '43',
        };
      },
    };

    const manager = createImConnectionManager({
      db: s.ctx.db,
      box: { seal: (v) => `s:${v}`, open: (v) => v.slice(2) },
      env: {
        fetch: globalThis.fetch,
        now: () => Date.now(),
        sleep: async () => {},
        connectSocket: () => ({ send: () => {}, close: () => {} }),
      },
      user: { id: s.user.id },
      adapters: { slack: adapter },
      imLocale: () => 'en',
      live,
      mixed,
      pendingStatusTimers,
      onMessage: () => {},
      onAction: () => {},
      clearSendFailure,
    });

    const created = await manager.createConnection(s.team.id, 'slack', { token: 'ok' });
    expect(created.accountLabel).toBe('Workspace A');
    expect(created.status).toBe('ready');
    expect(manager.listConnections(s.team.id)).toHaveLength(1);

    const diags = manager.listDiagnostics(s.team.id, { connId: created.id, limit: 10 });
    expect(diags.length).toBeGreaterThanOrEqual(1);
    expect(diags[0]?.status).toBe('ready');

    const reconnected = await manager.reconnectConnection(s.team.id, created.id);
    expect(reconnected.id).toBe(created.id);
    expect(clearSendFailure).toHaveBeenCalledWith(created.id);
    expect(stopCount).toBe(1);

    await manager.deleteConnection(s.team.id, created.id);
    expect(manager.listConnections(s.team.id)).toHaveLength(0);
    expect(stopCount).toBe(2);

    await manager.shutdown();
  });
});
