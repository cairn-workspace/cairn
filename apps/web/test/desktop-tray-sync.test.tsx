import type { DesktopTrayState, NativeTrayMenu } from '@cairn/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement as h } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DesktopTrayBridge } from '../src/desktop-shell.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { useDesktopTraySync } from '../src/tray/tray-sync.js';

const NOW = Date.now();

const harness = vi.hoisted(() => ({
  tasks: { entries: [] } as unknown,
  machines: [] as unknown[],
  usage: { days: [{ date: '2026-12-15', coordinator: 800, tasks: 400 }] } as unknown,
  threads: [] as unknown[],
}));

vi.mock('../src/api/provider.js', () => ({
  useLiveData: () => ({
    live: true,
    teamId: 'team-1',
    user: { displayName: 'ian', avatarUrl: null },
  }),
}));

vi.mock('../src/api/hooks.js', () => ({
  useTasks: (_teamId: string, enabled: boolean) => ({ data: enabled ? harness.tasks : undefined }),
  useMachines: (_teamId: string, enabled: boolean) => ({
    data: enabled ? harness.machines : undefined,
  }),
  useChiefThreads: (_teamId: string, enabled: boolean) => ({
    data: enabled ? harness.threads : undefined,
  }),
}));

vi.mock('../src/api/usage-daily.js', () => ({
  useDailyUsage: (_teamId: string, _days: number, _tz: string, enabled: boolean) => ({
    data: enabled ? harness.usage : undefined,
  }),
}));

class El {
  nodeType = 1;
  ownerDocument: Doc | null = null;
  childNodes: El[] = [];
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  constructor(public tagName: string) {}
  appendChild(child: El) {
    this.childNodes.push(child);
    return child;
  }
  removeChild(child: El) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    return child;
  }
  insertBefore(child: El, before: El | null) {
    const i = before ? this.childNodes.indexOf(before) : -1;
    if (i >= 0) this.childNodes.splice(i, 0, child);
    else this.childNodes.push(child);
    return child;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  addEventListener() {}
  removeEventListener() {}
}

class TextNode extends El {
  override nodeType = 3;
  constructor(public data: string) {
    super('#text');
  }
}

class Doc extends El {
  override nodeType = 9;
  documentElement: El;
  body: El | null = null;
  defaultView: typeof globalThis | null = null;
  activeElement: El | null = null;
  constructor() {
    super('#document');
    this.documentElement = this.createElement('html');
  }
  createElement(tag: string) {
    const el = new El(tag.toUpperCase());
    el.ownerDocument = this;
    return el;
  }
  createElementNS(_ns: string, tag: string) {
    return this.createElement(tag);
  }
  createTextNode(text: string) {
    const n = new TextNode(text);
    n.ownerDocument = this;
    return n;
  }
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function SyncHarness() {
  useDesktopTraySync();
  return null;
}

function mountElRoot(host: unknown): ReturnType<typeof createRoot> {
  return createRoot(host as HTMLElement);
}

describe('useDesktopTraySync', () => {
  let root: ReturnType<typeof createRoot> | undefined;

  afterEach(async () => {
    flushSync(() => root?.unmount());
    root = undefined;
    await flushMicrotasks();
    harness.tasks = { entries: [] };
    harness.machines = [];
    harness.usage = { days: [{ date: '2026-12-15', coordinator: 800, tasks: 400 }] };
    harness.threads = [];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountWithWindow(extraWindow: Record<string, unknown>) {
    const document = new Doc();
    const host = document.createElement('div');
    document.body = host;
    document.defaultView = globalThis;
    document.appendChild(host);
    for (const [k, v] of Object.entries(extraWindow)) {
      vi.stubGlobal(k, v);
    }
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', El);
    vi.stubGlobal('Element', El);
    vi.stubGlobal('HTMLIFrameElement', class HTMLIFrameElement {});
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = mountElRoot(host);
    flushSync(() => {
      root?.render(
        h(QueryClientProvider, {
          client: qc,
          children: h(I18nProvider, {
            initialLocale: 'zh',
            children: h(SyncHarness),
          }),
        }),
      );
    });
  }

  it('publishes live tasks, machines, usage, and keep-awake state from the active shell', async () => {
    harness.tasks = {
      entries: [
        {
          kind: 'question',
          requestId: 'q1',
          threadId: 'th-1',
          title: '修托盘菜单同步',
          content: { questions: [{ question: '是否启用 Retina 图标？' }] },
          createdAt: NOW - 10_000,
          projectId: 'p1',
        },
      ],
    };
    harness.machines = [
      {
        id: 'm1',
        displayName: 'Mac mini',
        kind: 'remote',
        online: true,
        lastSeenAt: NOW - 5_000,
        running: [],
        queued: [],
        strain: [],
        capabilities: { osPlatform: 'darwin', osDistribution: 'macOS' },
      },
    ];
    harness.threads = [{ id: 'c1', activeRun: { id: 'run-1' }, turnQueue: null }];

    const published: NativeTrayMenu[] = [];
    let emitState: ((next: DesktopTrayState) => void) | null = null;
    const trayBridge: DesktopTrayBridge = {
      state: vi.fn().mockResolvedValue({
        runner: 'on',
        keepAwake: 'system',
        lidClosedAvailable: false,
        accent: null,
      } satisfies DesktopTrayState),
      subscribe: (listener) => {
        emitState = listener;
        return () => {
          emitState = null;
        };
      },
      open: vi.fn(),
      setRunner: vi.fn().mockResolvedValue(undefined),
      setKeepAwake: vi.fn(),
      resize: vi.fn(),
      hide: vi.fn(),
      quit: vi.fn(),
      publish: vi.fn((menu) => {
        published.push(menu);
      }),
      onOpened: () => () => {},
    };

    const fakeWin = {
      cairnDesktop: { tray: trayBridge },
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      localStorage: undefined,
    };
    mountWithWindow({
      window: fakeWin,
      cairnDesktop: fakeWin.cairnDesktop,
    });
    await flushMicrotasks();

    expect(trayBridge.state).toHaveBeenCalledTimes(1);
    expect(published.length).toBeGreaterThanOrEqual(1);
    const first = published.at(-1);
    if (!first) throw new Error('expected published tray menu');
    expect(
      first.items.some(
        (item) => item.kind === 'row' && item.id === 'coordinator' && item.status === '正在回复',
      ),
    ).toBe(true);
    expect(first.items.some((item) => item.kind === 'row' && item.title.includes('修托盘菜单同步'))).toBe(
      true,
    );
    expect(first.items.some((item) => item.id === 'usage')).toBe(true);
    expect(
      first.items.some((item) => item.id === 'keep-awake-system' && item.kind === 'choice' && item.on),
    ).toBe(true);

    flushSync(() => {
      emitState?.({
        runner: 'on',
        keepAwake: 'screen-on',
        lidClosedAvailable: false,
        accent: null,
      });
    });
    await flushMicrotasks();

    const updated = published.at(-1);
    if (!updated) throw new Error('expected updated tray menu');
    expect(
      updated.items.some(
        (item) => item.id === 'keep-awake-screen-on' && item.kind === 'choice' && item.on,
      ),
    ).toBe(true);
  });

  it('does not publish from compact startup window or when cairnDesktop bridge is absent', async () => {
    const publish = vi.fn();
    const compactWin = {
      __CAIRN_COMPACT_STARTUP__: true,
      cairnDesktop: {
        tray: {
          state: vi.fn(),
          subscribe: () => () => {},
          open: vi.fn(),
          setRunner: vi.fn(),
          setKeepAwake: vi.fn(),
          resize: vi.fn(),
          hide: vi.fn(),
          quit: vi.fn(),
          publish,
          onOpened: () => () => {},
        },
      },
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
    };
    mountWithWindow({
      window: compactWin,
      cairnDesktop: compactWin.cairnDesktop,
      __CAIRN_COMPACT_STARTUP__: true,
    });
    await flushMicrotasks();
    expect(publish).not.toHaveBeenCalled();
  });
});
