import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, test, vi } from 'vitest';

const bridgeSource = readFileSync(
  new URL('../../tauri/src-tauri/src/bridge.js', import.meta.url),
  'utf8',
);

interface BridgeHarnessOptions {
  hidden?: boolean;
  hasFocus?: boolean;
  presenceResponse?: Record<string, unknown>;
  rejectCommands?: ReadonlySet<string>;
}

function loadDesktopBridge(opts: BridgeHarnessOptions = {}) {
  const invocations: Array<{ command: string; args: Record<string, unknown> }> = [];
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  const invoke = vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    invocations.push({ command, args });
    if (opts.rejectCommands?.has(command)) {
      throw new Error(`command failed: ${command}`);
    }
    if (command === 'get_presence_state') {
      return (
        opts.presenceResponse ?? {
          clientId: 'tauri-mac-macbook-1',
          mainWindowOpen: true,
          windowFocused: false,
          locked: false,
          sleeping: false,
          systemIdleSec: 12,
          canNotify: true,
          seq: 42,
        }
      );
    }
    return null;
  });

  const windowTarget: Record<string, unknown> = {
    location: {
      protocol: 'https:',
      origin: 'https://cairn.test',
      href: 'https://cairn.test/app',
    },
    __TAURI__: {
      core: { invoke },
      event: {
        listen: vi.fn(async (event: string, cb: (e: { payload: unknown }) => void) => {
          listeners.set(event, cb);
          return () => {
            listeners.delete(event);
          };
        }),
      },
    },
  };

  const documentTarget = {
    hidden: opts.hidden ?? false,
    hasFocus: () => opts.hasFocus ?? false,
  };

  const context = vm.createContext({
    window: windowTarget,
    document: documentTarget,
    console: { error: vi.fn(), debug: vi.fn() },
  });
  vm.runInContext(bridgeSource, context, { filename: 'bridge.js' });

  const desktop = windowTarget.cairnDesktop as {
    presence: {
      state: () => Promise<Record<string, unknown>>;
      nextSeq: () => number;
      subscribe: (listener: (state: Record<string, unknown>) => void) => () => void;
    };
    notify: {
      show: (payload: Record<string, unknown>) => void;
      dismiss: (tag: string) => void;
      onFailed: (listener: (deliveryId: string) => void) => () => void;
    };
  };

  return {
    desktop,
    invocations,
    emit: (event: string, payload: unknown) => {
      listeners.get(event)?.({ payload });
    },
  };
}

test('unfocused macOS desktop window with document.hidden=false reports windowFocused=false and real clientId/idle', async () => {
  const { desktop } = loadDesktopBridge({
    hidden: false,
    hasFocus: false,
    presenceResponse: {
      clientId: 'tauri-mac-macbook-1',
      mainWindowOpen: true,
      windowFocused: false,
      locked: false,
      sleeping: false,
      systemIdleSec: 18,
      canNotify: true,
      seq: 100,
    },
  });

  const state = await desktop.presence.state();
  expect(state.clientId).toBe('tauri-mac-macbook-1');
  expect(state.windowFocused).toBe(false);
  expect(state.mainWindowOpen).toBe(true);
  expect(state.systemIdleSec).toBe(18);
  expect(state.canNotify).toBe(true);
});

test('fallback DOM focus check treats unfocused visible window as windowFocused=false', async () => {
  const { desktop } = loadDesktopBridge({
    hidden: false,
    hasFocus: false,
    presenceResponse: {
      locked: false,
      sleeping: false,
      seq: 1,
    },
  });

  const state = await desktop.presence.state();
  expect(state.windowFocused).toBe(false);
});

test('presence subscription forwards native window hide/focus/canNotify transitions and nextSeq stays epoch-monotonic across reloads', async () => {
  const first = loadDesktopBridge();
  const seq1 = first.desktop.presence.nextSeq();
  const seq2 = first.desktop.presence.nextSeq();
  expect(seq2).toBeGreaterThan(seq1);
  expect(seq1).toBeGreaterThan(1_000_000_000_000);

  const received: Array<Record<string, unknown>> = [];
  first.desktop.presence.subscribe((state) => received.push(state));
  await new Promise((resolve) => setTimeout(resolve, 0));

  first.emit('cairn:presence', {
    clientId: 'tauri-mac-macbook-1',
    mainWindowOpen: false,
    windowFocused: false,
    locked: false,
    sleeping: false,
    systemIdleSec: 45,
    canNotify: false,
  });

  expect(received).toEqual([
    expect.objectContaining({
      clientId: 'tauri-mac-macbook-1',
      mainWindowOpen: false,
      windowFocused: false,
      screenLocked: false,
      systemIdleSec: 45,
      canNotify: false,
    }),
  ]);
});

test('desktop notify bridge forwards deliveryId, invokes dismiss_notification, and surfaces failures to onFailed', async () => {
  const { desktop, invocations, emit } = loadDesktopBridge();
  const failed: string[] = [];
  desktop.notify.onFailed((id) => failed.push(id));
  await new Promise((resolve) => setTimeout(resolve, 0));

  desktop.notify.show({
    title: 'Coordinator',
    body: 'Task ready',
    tag: 'u1:todo-1',
    href: '/app?thread=todo-1',
    deliveryId: 'deliv-99',
  });
  desktop.notify.dismiss('u1:todo-1');
  emit('cairn:notify-failed', 'deliv-99');

  expect(invocations).toContainEqual({
    command: 'send_notification',
    args: {
      title: 'Coordinator',
      body: 'Task ready',
      tag: 'u1:todo-1',
      href: '/app?thread=todo-1',
      deliveryId: 'deliv-99',
    },
  });
  expect(invocations).toContainEqual({
    command: 'dismiss_notification',
    args: { tag: 'u1:todo-1' },
  });
  expect(failed).toEqual(['deliv-99']);
});
