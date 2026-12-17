import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { api } from '../src/api/client.js';
import { isWindowFocusedAndVisible } from '../src/board/use-mark-thread-read.js';
import {
  useClientPresence,
  useThreadPresence,
  visibleThreadId,
} from '../src/pwa/thread-presence.js';
import { installPresenceDom } from './presence-dom.js';

vi.mock('../src/api/client.js', () => ({
  api: {
    post: vi.fn(async () => ({ ok: true })),
    del: vi.fn(async () => ({ ok: true })),
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function Probe() {
  useClientPresence('team', true);
  return null;
}

async function mountPresence(host: unknown): Promise<Root> {
  const root = createRoot(host as HTMLElement);
  roots.push(root);
  await act(async () => {
    root.render(createElement(Probe));
  });
  return root;
}

const postedPayloads = () =>
  vi.mocked(api.post).mock.calls.map(([, body]) => body as Record<string, unknown>);

test('a reload of an untouched page still reports no human activity', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
  });
  const { host } = installPresenceDom();
  const first = await mountPresence(host);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(11 * 60_000);
  });
  const beforeReload = postedPayloads().at(-1);
  expect(beforeReload?.kind).toBe('web');
  expect(Number(beforeReload?.systemIdleSec)).toBeGreaterThanOrEqual(600);

  await act(async () => {
    first.unmount();
    roots.pop();
  });
  const second = installPresenceDom();
  await mountPresence(second.host);

  const afterReload = postedPayloads().at(-1);
  expect(afterReload?.kind).toBe('web');
  expect(Number(afterReload?.systemIdleSec)).toBeGreaterThanOrEqual(600);
});

test('a pointer press marks the page as used', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
  });
  const { host, win } = installPresenceDom();
  await mountPresence(host);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(11 * 60_000);
  });
  expect(Number(postedPayloads().at(-1)?.systemIdleSec)).toBeGreaterThanOrEqual(600);

  await act(async () => {
    win.dispatchEvent({ type: 'pointerdown' });
  });
  expect(Number(postedPayloads().at(-1)?.systemIdleSec)).toBe(0);
});

test('a window focus event marks the page as used', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
  });
  const { host, win } = installPresenceDom();
  await mountPresence(host);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(11 * 60_000);
  });
  expect(Number(postedPayloads().at(-1)?.systemIdleSec)).toBeGreaterThanOrEqual(600);

  await act(async () => {
    win.dispatchEvent({ type: 'focus' });
  });
  expect(Number(postedPayloads().at(-1)?.systemIdleSec)).toBe(0);
});

test('an automation browser posts no presence at all', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
  });
  const first = installPresenceDom();
  vi.stubGlobal('navigator', { language: 'zh-CN', webdriver: true });
  const root = await mountPresence(first.host);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  });
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => {
    root.unmount();
    roots.pop();
  });

  const second = installPresenceDom();
  second.win.__cairnAutomation = true;
  await mountPresence(second.host);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(api.post).not.toHaveBeenCalled();
});

test('a desktop bridge without an OS idle value never reports fresh activity', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
  });
  const { host, win } = installPresenceDom({ hasFocus: () => true });
  const state: Record<string, unknown> = {
    clientId: 'desktop-1',
    mainWindowOpen: true,
    windowFocused: true,
    screenLocked: false,
  };
  (win as Record<string, unknown>).cairnDesktop = {
    presence: {
      state: async () => ({ ...state }),
      subscribe: () => () => {},
      nextSeq: () => 1,
    },
  };
  await mountPresence(host);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  const latest = postedPayloads().at(-1);
  expect(latest?.kind).toBe('desktop');
  expect(Number(latest?.systemIdleSec)).toBeGreaterThanOrEqual(600);
});

test('desktop presence refreshes live focus on blur and propagates OS canNotify=false', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
  });
  const { host, win } = installPresenceDom({ hasFocus: () => true });
  let desktopState = {
    clientId: 'tauri-mac-book',
    mainWindowOpen: true,
    windowFocused: true,
    screenLocked: false,
    systemIdleSec: 1,
    canNotify: true,
  };
  let seq = 1000;
  (win as Record<string, unknown>).cairnDesktop = {
    presence: {
      state: async () => ({ ...desktopState }),
      subscribe: () => () => {},
      nextSeq: () => {
        seq += 1;
        return seq;
      },
    },
  };
  await mountPresence(host);
  expect(postedPayloads().at(-1)).toMatchObject({
    clientId: 'tauri-mac-book',
    focused: true,
    canNotify: true,
  });

  desktopState = { ...desktopState, windowFocused: false, canNotify: false, systemIdleSec: 4 };
  await act(async () => {
    win.dispatchEvent({ type: 'blur' });
  });
  expect(postedPayloads().at(-1)).toMatchObject({
    clientId: 'tauri-mac-book',
    focused: false,
    canNotify: false,
    systemIdleSec: 4,
  });
});

test('unfocused native desktop window suppresses visibleThreadId and auto-read even when DOM document.hasFocus stays true', async () => {
  vi.useFakeTimers({
    toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'],
  });
  const { host, win } = installPresenceDom({ hasFocus: () => true });
  let sub: ((next: Record<string, unknown>) => void) | null = null;
  (win as Record<string, unknown>).cairnDesktop = {
    presence: {
      state: async () => ({
        clientId: 'tauri-mac-book',
        mainWindowOpen: true,
        windowFocused: false,
        screenLocked: false,
        systemIdleSec: 2,
        canNotify: true,
      }),
      subscribe: (listener: (next: Record<string, unknown>) => void) => {
        sub = listener;
        return () => {
          sub = null;
        };
      },
      nextSeq: () => 2000,
    },
  };
  function ThreadAndPresenceProbe() {
    useClientPresence('team', true);
    useThreadPresence('team', 'chief-main', true);
    return null;
  }
  const root = createRoot(host as HTMLElement);
  roots.push(root);
  await act(async () => {
    root.render(createElement(ThreadAndPresenceProbe));
  });
  expect(visibleThreadId()).toBeNull();
  expect(isWindowFocusedAndVisible()).toBe(false);

  await act(async () => {
    sub?.({
      clientId: 'tauri-mac-book',
      mainWindowOpen: true,
      windowFocused: true,
      screenLocked: false,
      systemIdleSec: 0,
      canNotify: true,
    });
  });
  expect(visibleThreadId()).toBe('chief-main');
  expect(isWindowFocusedAndVisible()).toBe(true);
});
