import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, test, vi } from 'vitest';

const BRIDGE_JS = readFileSync(
  resolve(import.meta.dirname, '../../tauri/src-tauri/src/bridge.js'),
  'utf8',
);

interface PendingListen {
  event: string;
  handler: (e: { payload: unknown }) => void;
  resolve: (unlisten: () => void) => void;
  reject: (err: unknown) => void;
}

function bootBridgeWithControlledListen() {
  const pending: PendingListen[] = [];
  const win: Record<string, unknown> = {
    location: { origin: 'https://cairn.test', protocol: 'https:' },
    __TAURI__: {
      core: {
        invoke: vi.fn(async () => null),
      },
      event: {
        listen: vi.fn((event: string, handler: (e: { payload: unknown }) => void) => {
          return new Promise<() => void>((resolveListen, rejectListen) => {
            pending.push({ event, handler, resolve: resolveListen, reject: rejectListen });
          });
        }),
      },
    },
  };

  vm.runInContext(
    BRIDGE_JS,
    vm.createContext({
      window: win,
      URL,
      Headers,
      Request,
      Response,
      console,
    }),
    { filename: 'bridge.js' },
  );

  const desktop = win.cairnDesktop as {
    menu: { subscribe: (cb: (payload: unknown) => void) => () => void };
    navigate: { subscribe: (cb: (payload: unknown) => void) => () => void };
  };

  return { desktop, pending };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('tauri bridge.js listen() async unsubscribe lifecycle', () => {
  test('calls native unlisten and suppresses callbacks when unsubscribed before ev.listen resolves', async () => {
    const { desktop, pending } = bootBridgeWithControlledListen();
    const received: unknown[] = [];
    const unlisten = vi.fn();

    const unsub = desktop.menu.subscribe((payload) => {
      received.push(payload);
    });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.event).toBe('cairn:menu');

    unsub();
    pending[0]?.handler({ payload: 'early-settings' });
    pending[0]?.resolve(unlisten);
    await flushMicrotasks();
    pending[0]?.handler({ payload: 'settings' });

    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(received).toEqual([]);
  });

  test('delivers events while active and unsubscribes idempotently after ev.listen resolves', async () => {
    const { desktop, pending } = bootBridgeWithControlledListen();
    const received: unknown[] = [];
    const unlisten = vi.fn();

    const unsub = desktop.navigate.subscribe((payload) => {
      received.push(payload);
    });
    pending[0]?.resolve(unlisten);
    await flushMicrotasks();

    pending[0]?.handler({ payload: '/app' });
    unsub();
    unsub();
    pending[0]?.handler({ payload: '/settings' });

    expect(received).toEqual(['/app']);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  test('swallows rejected ev.listen promises without unhandled rejections', async () => {
    const { desktop, pending } = bootBridgeWithControlledListen();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const unsub = desktop.menu.subscribe(() => {});
      pending[0]?.reject(new Error('tauri window closing'));
      await flushMicrotasks();
      unsub();
      await flushMicrotasks();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
