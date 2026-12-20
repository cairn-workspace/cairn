import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, test, vi } from 'vitest';

const BRIDGE_JS = readFileSync(
  resolve(import.meta.dirname, '../../tauri/src-tauri/src/bridge.js'),
  'utf8',
);

interface InvokeRecord {
  cmd: string;
  args: Record<string, unknown>;
}

function bootBusyStateBridge(
  options: {
    withTimers?: boolean;
    onBusyInvoke?: (args: Record<string, unknown>) => Promise<unknown>;
    querySelectorAll?: (selector: string) => unknown[];
  } = {},
) {
  const listeners = new Map<string, Set<() => void>>();
  const invocations: InvokeRecord[] = [];
  const selectorsSeen: string[] = [];
  let inputValues: string[] = [];
  let dialogOpen = false;

  const win: Record<string, unknown> = {
    location: { origin: 'https://cairn.test', protocol: 'https:' },
    addEventListener: (type: string, fn: () => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    __TAURI__: {
      core: {
        invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
          invocations.push({ cmd, args });
          if (cmd === 'report_ui_busy_state' && options.onBusyInvoke) {
            return options.onBusyInvoke(args);
          }
          return null;
        }),
      },
      event: { listen: async () => () => {} },
    },
  };

  const doc = {
    hidden: false,
    querySelectorAll: (selector: string) => {
      selectorsSeen.push(selector);
      if (options.querySelectorAll) return options.querySelectorAll(selector);
      return inputValues.map((value) => ({ value }));
    },
    querySelector: () => (dialogOpen ? { role: 'dialog' } : null),
  };

  const globals: Record<string, unknown> = {
    window: win,
    document: doc,
    URL,
    Headers,
    Request,
    Response,
    console,
  };
  if (options.withTimers !== false) {
    globals.setTimeout = setTimeout;
    globals.clearTimeout = clearTimeout;
    globals.setInterval = setInterval;
    globals.clearInterval = clearInterval;
  }

  vm.runInContext(BRIDGE_JS, vm.createContext(globals), { filename: 'bridge.js' });

  const dispatch = (type: string) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn();
  };

  const busyCalls = () =>
    invocations
      .filter((entry) => entry.cmd === 'report_ui_busy_state')
      .map((entry) => entry.args as { composerDirty: boolean; dialogOpen: boolean });

  return {
    dispatch,
    busyCalls,
    selectorsSeen,
    setInputs: (next: string[]) => {
      inputValues = next;
    },
    setDialogOpen: (next: boolean) => {
      dialogOpen = next;
    },
  };
}

describe('tauri bridge.js report_ui_busy_state debounce and deduplication', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('debounces input/change/focusin bursts by 250ms and cancels pending timer on pagehide', async () => {
    vi.useFakeTimers();
    const bridge = bootBusyStateBridge();

    bridge.setInputs(['a']);
    bridge.dispatch('input');
    await vi.advanceTimersByTimeAsync(100);

    bridge.setInputs(['ab']);
    bridge.dispatch('input');
    await vi.advanceTimersByTimeAsync(100);

    bridge.setInputs(['abc']);
    bridge.dispatch('change');
    bridge.dispatch('focusin');

    await vi.advanceTimersByTimeAsync(249);
    expect(bridge.busyCalls()).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(bridge.busyCalls()).toEqual([{ composerDirty: true, dialogOpen: false }]);

    bridge.setInputs(['']);
    bridge.dispatch('input');
    await vi.advanceTimersByTimeAsync(100);
    bridge.dispatch('pagehide');
    await vi.advanceTimersByTimeAsync(500);
    expect(bridge.busyCalls()).toHaveLength(1);
  });

  test('deduplicates unchanged (composerDirty, dialogOpen) across repeated events and 15s ticks, and emits on transitions', async () => {
    vi.useFakeTimers();
    const bridge = bootBusyStateBridge();

    bridge.setInputs(['hello']);
    bridge.dispatch('input');
    await vi.advanceTimersByTimeAsync(250);
    expect(bridge.busyCalls()).toEqual([{ composerDirty: true, dialogOpen: false }]);

    bridge.setInputs(['hello world']);
    bridge.dispatch('input');
    bridge.dispatch('focusin');
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(bridge.busyCalls()).toHaveLength(1);

    bridge.setInputs(['   ']);
    bridge.dispatch('input');
    await vi.advanceTimersByTimeAsync(250);
    expect(bridge.busyCalls()).toEqual([
      { composerDirty: true, dialogOpen: false },
      { composerDirty: false, dialogOpen: false },
    ]);

    bridge.setDialogOpen(true);
    bridge.dispatch('focusin');
    await vi.advanceTimersByTimeAsync(250);
    expect(bridge.busyCalls()).toEqual([
      { composerDirty: true, dialogOpen: false },
      { composerDirty: false, dialogOpen: false },
      { composerDirty: false, dialogOpen: true },
    ]);

    bridge.setDialogOpen(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(bridge.busyCalls()).toEqual([
      { composerDirty: true, dialogOpen: false },
      { composerDirty: false, dialogOpen: false },
      { composerDirty: false, dialogOpen: true },
      { composerDirty: false, dialogOpen: false },
    ]);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(bridge.busyCalls()).toHaveLength(4);
  });

  test('operates safely in minimal VM contexts lacking setTimeout/clearTimeout', () => {
    const bridge = bootBusyStateBridge({ withTimers: false });
    bridge.setInputs(['draft']);
    bridge.dispatch('input');
    bridge.dispatch('input');
    bridge.dispatch('pagehide');
    expect(bridge.busyCalls()).toEqual([{ composerDirty: true, dialogOpen: false }]);
  });

  test('queries plaintext-only contenteditable, bare input without type, and text-like input types', async () => {
    vi.useFakeTimers();
    const bridge = bootBusyStateBridge({
      querySelectorAll: (selector) => {
        const parts = selector.split(',').map((part) => part.trim());
        const matchesPlaintextOnly = parts.some(
          (part) =>
            part === '[contenteditable]:not([contenteditable="false"])' ||
            part === '[contenteditable="plaintext-only"]',
        );
        const matchesBareInput = parts.includes('input:not([type])');
        const matchesUrlInput = parts.includes('input[type="url"]');
        const matchesSearchInput = parts.includes('input[type="search"]');
        const matchesEmailInput = parts.includes('input[type="email"]');
        const matchesPasswordInput = parts.includes('input[type="password"]');
        const matchesTelInput = parts.includes('input[type="tel"]');
        const matchesNumberInput = parts.includes('input[type="number"]');
        if (
          matchesPlaintextOnly &&
          matchesBareInput &&
          matchesUrlInput &&
          matchesSearchInput &&
          matchesEmailInput &&
          matchesPasswordInput &&
          matchesTelInput &&
          matchesNumberInput
        ) {
          return [{ textContent: 'draft message' }];
        }
        return [];
      },
    });

    bridge.dispatch('input');
    await vi.advanceTimersByTimeAsync(250);
    expect(bridge.busyCalls()).toEqual([{ composerDirty: true, dialogOpen: false }]);
  });

  test('does not latch dedupe cache when report_ui_busy_state IPC rejects, retrying on next 15s tick', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const bridge = bootBusyStateBridge({
      onBusyInvoke: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('ipc_temporarily_unavailable');
        return null;
      },
    });

    bridge.setInputs(['unsent draft']);
    bridge.dispatch('input');
    await vi.advanceTimersByTimeAsync(250);
    expect(bridge.busyCalls()).toEqual([{ composerDirty: true, dialogOpen: false }]);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(bridge.busyCalls()).toEqual([
      { composerDirty: true, dialogOpen: false },
      { composerDirty: true, dialogOpen: false },
    ]);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(bridge.busyCalls()).toHaveLength(2);
  });
});
