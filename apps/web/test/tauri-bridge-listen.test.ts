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
  handler: (event: { payload: unknown }) => void;
  unlisten: ReturnType<typeof vi.fn>;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface DesktopBridge {
  navigate: { subscribe: (cb: (payload: unknown) => void) => () => void };
  menu: { subscribe: (cb: (payload: unknown) => void) => () => void };
  notify: { onFailed: (cb: (deliveryId: string) => void) => () => void };
  presence: { subscribe: (cb: (payload: unknown) => void) => () => void };
  tray: {
    subscribe: (cb: (payload: unknown) => void) => () => void;
    onOpened: (cb: () => void) => () => void;
  };
  host: { onTransition: (cb: (payload: unknown) => void) => () => void };
  update: { subscribe: (cb: (payload: unknown) => void) => () => void };
  boot: { onError: (cb: (payload: unknown) => void) => () => void };
}

function bootListenBridge() {
  const activeListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
  const pending: PendingListen[] = [];

  const win: Record<string, unknown> = {
    location: { origin: 'https://cairn.test', protocol: 'https:' },
    __TAURI__: {
      core: {
        invoke: vi.fn(async () => null),
      },
      event: {
        listen: (event: string, handler: (event: { payload: unknown }) => void) => {
          const set = activeListeners.get(event) ?? new Set();
          set.add(handler);
          activeListeners.set(event, set);
          const unlisten = vi.fn(() => {
            set.delete(handler);
          });
          return new Promise<() => void>((resolvePromise, rejectPromise) => {
            pending.push({
              event,
              handler,
              unlisten,
              resolve: () => resolvePromise(unlisten),
              reject: (err: Error) => {
                set.delete(handler);
                rejectPromise(err);
              },
            });
          });
        },
      },
    },
  };

  const globals: Record<string, unknown> = {
    window: win,
    URL,
    Headers,
    Request,
    Response,
    console,
  };

  vm.runInContext(BRIDGE_JS, vm.createContext(globals), { filename: 'bridge.js' });

  const emit = (event: string, payload: unknown) => {
    for (const handler of [...(activeListeners.get(event) ?? [])]) {
      handler({ payload });
    }
  };

  const activeCount = (event?: string) => {
    if (event !== undefined) return activeListeners.get(event)?.size ?? 0;
    let total = 0;
    for (const set of activeListeners.values()) total += set.size;
    return total;
  };

  return {
    desktop: win.cairnDesktop as DesktopBridge,
    pending,
    emit,
    activeCount,
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('tauri bridge.js listen() lifecycle', () => {
  test('unsubscribing before ev.listen resolves releases the native listener and blocks callbacks', async () => {
    const bridge = bootListenBridge();
    const received: unknown[] = [];

    const unsubscribe = bridge.desktop.menu.subscribe((payload) => {
      received.push(payload);
    });
    expect(bridge.pending).toHaveLength(1);
    expect(bridge.activeCount('cairn:menu')).toBe(1);

    unsubscribe();
    bridge.emit('cairn:menu', 'before-resolve');
    expect(received).toEqual([]);

    bridge.pending[0]?.resolve();
    await flushMicrotasks();

    expect(bridge.pending[0]?.unlisten).toHaveBeenCalledTimes(1);
    expect(bridge.activeCount('cairn:menu')).toBe(0);

    bridge.emit('cairn:menu', 'after-resolve');
    expect(received).toEqual([]);
  });

  test('delivers events while subscribed and unsubscribes idempotently after resolve', async () => {
    const bridge = bootListenBridge();
    const received: unknown[] = [];

    const unsubscribe = bridge.desktop.navigate.subscribe((payload) => {
      received.push(payload);
    });
    bridge.pending[0]?.resolve();
    await flushMicrotasks();

    bridge.emit('cairn:navigate', '/tasks');
    expect(received).toEqual(['/tasks']);

    unsubscribe();
    unsubscribe();

    expect(bridge.pending[0]?.unlisten).toHaveBeenCalledTimes(1);
    expect(bridge.activeCount('cairn:navigate')).toBe(0);

    bridge.emit('cairn:navigate', '/chat');
    expect(received).toEqual(['/tasks']);
  });

  test('early unsubscribe releases all nine desktop subscription channels without leaks', async () => {
    const bridge = bootListenBridge();
    const cb = vi.fn();
    const unsubscribes = [
      bridge.desktop.navigate.subscribe(cb),
      bridge.desktop.menu.subscribe(cb),
      bridge.desktop.notify.onFailed(cb),
      bridge.desktop.presence.subscribe(cb),
      bridge.desktop.tray.subscribe(cb),
      bridge.desktop.tray.onOpened(cb),
      bridge.desktop.host.onTransition(cb),
      bridge.desktop.update.subscribe(cb),
      bridge.desktop.boot.onError(cb),
    ];

    expect(bridge.pending).toHaveLength(9);
    for (const unsubscribe of unsubscribes) unsubscribe();
    for (const item of bridge.pending) item.resolve();
    await flushMicrotasks();

    expect(bridge.activeCount()).toBe(0);
    for (const item of bridge.pending) {
      expect(item.unlisten).toHaveBeenCalledTimes(1);
      bridge.emit(item.event, 'late-payload');
    }
    expect(cb).not.toHaveBeenCalled();
  });

  test('swallows ev.listen rejection without emitting an unhandledRejection', async () => {
    const bridge = bootListenBridge();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const unsubscribe = bridge.desktop.boot.onError(() => {});
      bridge.pending[0]?.reject(new Error('ipc listen failed'));
      await new Promise((r) => setTimeout(r, 20));
      unsubscribe();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
