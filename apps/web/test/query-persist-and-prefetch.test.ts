import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return {
    ...react,
    useSyncExternalStore: <T>(
      subscribe: (onChange: () => void) => () => void,
      snapshot: () => T,
      serverSnapshot = snapshot,
    ) => react.useSyncExternalStore(subscribe, snapshot, serverSnapshot),
  };
});
import { redeemPairingCode, signOutSession } from '../src/api/auth.js';
import {
  type BootstrapPayload,
  hydrateBootstrapCache,
  isBootstrapOnlyTodos,
} from '../src/api/bootstrap.js';
import { useChiefThreadById } from '../src/api/hooks.js';
import { LiveDataContext } from '../src/api/provider.js';
import {
  clearPersistedQueryCache,
  hydratePersistedQueryClient,
  installQueryCachePersistence,
  PERSIST_MAX_AGE_MS,
  persistQueryClientNow,
  QUERY_CACHE_STORAGE_KEY,
} from '../src/api/query-persist.js';
import { streamEventQueryEffect } from '../src/api/sse-team-events.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  prefetchNewProjectRoute,
  prefetchProjectChannel,
  prefetchSettingsSection,
  prefetchSettingsShell,
  prefetchUsageRoute,
  scheduleIdlePrefetch,
  scheduleWorkbenchChunkWarmup,
} from '../src/lib/route-prefetch.js';
import {
  captureSectionScrollTop,
  planVisitedSettingsPanels,
  restoreSectionScrollTop,
} from '../src/settings/settings-page.js';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Slice 3: persisted SWR query cache', () => {
  test('persists allowlisted read queries across reloads and excludes secrets/credentials/errors', () => {
    const storage = createMemoryStorage();
    storage.setItem('cairn.settings-section', 'routing');
    const sourceQc = makeClient();
    sourceQc.setQueryData(['session'], { id: 'user-1', email: 'ian@example.com' });
    sourceQc.setQueryData(['instance'], { instance: { id: 'team-1', name: 'Cairn' }, singleUser: true });
    sourceQc.setQueryData(['projects', 'team-1'], [{ id: 'proj-1', name: 'Core' }]);
    sourceQc.setQueryData(['todos', 'team-1'], [{ id: 'todo-1', title: 'Keep speed', latestBuildId: 'b1' }]);
    sourceQc.setQueryData(['chief', 'team-1', null], { running: false });
    sourceQc.setQueryData(['skills', 'team-1'], [{ id: 'skill-1', name: 'verify' }]);
    sourceQc.setQueryData(['usage-daily', 'team-1', 371, 'UTC'], { days: [], models: [], projects: [] });
    sourceQc.setQueryData(['secrets', 'team-1'], [{ id: 'sec-1', value: 'TOP_SECRET_VALUE' }]);
    sourceQc.setQueryData(['pairingGrants'], [{ code: 'SECRET_PAIRING_CODE' }]);
    sourceQc.setQueryData(['remoteDevices'], [{ token: 'SECRET_DEVICE_TOKEN' }]);
    sourceQc.setQueryData(['ownerPasswordState'], { hasPassword: true });

    persistQueryClientNow(sourceQc, { buster: '/assets/index-aaa.js', storage, now: 1_000_000 });
    const raw = storage.getItem(QUERY_CACHE_STORAGE_KEY);
    expect(raw).not.toBeNull();
    expect(raw).not.toContain('TOP_SECRET_VALUE');
    expect(raw).not.toContain('SECRET_PAIRING_CODE');
    expect(raw).not.toContain('SECRET_DEVICE_TOKEN');
    expect(raw).not.toContain('ownerPasswordState');

    const freshQc = makeClient();
    const hydrated = hydratePersistedQueryClient(freshQc, {
      buster: '/assets/index-aaa.js',
      storage,
      now: 1_000_500,
    });
    expect(hydrated).toBe(true);
    expect(freshQc.getQueryData(['session'])).toEqual({ id: 'user-1', email: 'ian@example.com' });
    expect(freshQc.getQueryData(['projects', 'team-1'])).toEqual([{ id: 'proj-1', name: 'Core' }]);
    expect(freshQc.getQueryData(['secrets', 'team-1'])).toBeUndefined();
    expect(freshQc.getQueryData(['pairingGrants'])).toBeUndefined();
    expect(storage.getItem('cairn.settings-section')).toBe('routing');
  });

  test('drops persisted cache when build buster mismatches or TTL expired', () => {
    const storage = createMemoryStorage();
    const sourceQc = makeClient();
    sourceQc.setQueryData(['instance'], { instance: { id: 'team-1' }, singleUser: true });
    persistQueryClientNow(sourceQc, { buster: '/assets/index-old.js', storage, now: 10_000 });

    const mismatchQc = makeClient();
    expect(
      hydratePersistedQueryClient(mismatchQc, {
        buster: '/assets/index-new.js',
        storage,
        now: 11_000,
      }),
    ).toBe(false);
    expect(mismatchQc.getQueryData(['instance'])).toBeUndefined();
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();

    persistQueryClientNow(sourceQc, { buster: '/assets/index-new.js', storage, now: 10_000 });
    const expiredQc = makeClient();
    expect(
      hydratePersistedQueryClient(expiredQc, {
        buster: '/assets/index-new.js',
        storage,
        now: 10_000 + PERSIST_MAX_AGE_MS + 1,
      }),
    ).toBe(false);
    expect(expiredQc.getQueryData(['instance'])).toBeUndefined();
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
  });

  test('signOutSession and account switch clear persisted cache while keeping unrelated UI keys', async () => {
    const storage = createMemoryStorage();
    storage.setItem('cairn.settings-section', 'machines');
    vi.stubGlobal('window', { localStorage: storage });
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));

    const qc = makeClient();
    qc.setQueryData(['session'], { id: 'user-a' });
    qc.setQueryData(['todos', 'team-a'], [{ id: 'todo-a' }]);
    persistQueryClientNow(qc, { buster: 'v1', storage, now: 1_000 });
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).not.toBeNull();

    const stop = installQueryCachePersistence(qc, { buster: 'v1', storage, throttleMs: 0 });
    qc.setQueryData(['session'], { id: 'user-b' });
    expect(qc.getQueryData(['todos', 'team-a'])).toBeUndefined();
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toContain('user-b');
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).not.toContain('todo-a');
    stop();

    await signOutSession();
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
    expect(storage.getItem('cairn.settings-section')).toBe('machines');

    persistQueryClientNow(qc, { buster: 'v1', storage, now: 2_000 });
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).not.toBeNull();
    const pairResult = await redeemPairingCode('ABCD1234');
    expect(pairResult).toBe(true);
    expect(storage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();

    vi.stubGlobal('window', {});
    expect(() => clearPersistedQueryCache(qc)).not.toThrow();
  });

  test('handles storage QuotaExceededError cleanly by dropping large message pages without throwing', () => {
    const store = new Map<string, string>();
    let failOnBigWrite = true;
    const tightStorage: Storage = {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (k) => store.get(k) ?? null,
      key: (i) => [...store.keys()][i] ?? null,
      removeItem: (k) => {
        store.delete(k);
      },
      setItem: (k, v) => {
        if (failOnBigWrite && v.includes('giant-message-body')) {
          failOnBigWrite = false;
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        store.set(k, v);
      },
    };
    const qc = makeClient();
    qc.setQueryData(['instance'], { instance: { id: 'team-1' }, singleUser: true });
    qc.setQueryData(['messages', 'b1', 'pages'], {
      pages: [{ messages: [{ id: 'm1', content: 'giant-message-body' }] }],
      pageParams: [null],
    });

    expect(() => persistQueryClientNow(qc, { buster: 'v1', storage: tightStorage, now: 1_000 })).not.toThrow();
    const freshQc = makeClient();
    expect(hydratePersistedQueryClient(freshQc, { buster: 'v1', storage: tightStorage, now: 1_500 })).toBe(true);
    expect(freshQc.getQueryData(['instance'])).toEqual({ instance: { id: 'team-1' }, singleUser: true });
    expect(freshQc.getQueryData(['messages', 'b1', 'pages'])).toBeUndefined();

    clearPersistedQueryCache(freshQc, tightStorage);
    expect(store.get(QUERY_CACHE_STORAGE_KEY)).toBeUndefined();
  });
});

describe('Slice 3: hover/idle prefetch and list-to-detail cache seeding', () => {
  test('prefetchProjectChannel warms project Coordinator messages & chief state and route prefetchers respect saveData', async () => {
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.endsWith('/messages')) return Response.json({ messages: [], nextCursor: null });
        return Response.json({ ok: true });
      }),
    );

    const qc = makeClient();
    qc.setQueryData(['chiefThreads', 'team-1'], [{ id: 'ch-p1', projectId: 'proj-1', title: 'Core' }]);

    prefetchProjectChannel(qc, 'team-1', 'proj-1');
    await vi.waitFor(() => expect(requested).toContain('/api/conversations/ch-p1/messages'));
    expect(requested).toContain('/api/teams/team-1/chief?threadId=ch-p1');

    prefetchSettingsShell(qc, 'team-1');
    prefetchSettingsSection('routing', qc, 'team-1');
    prefetchUsageRoute(qc, 'team-1');
    prefetchNewProjectRoute();
    await vi.waitFor(() => expect(requested).toContain('/api/teams/team-1/routing-settings'));
    expect(requested.some((u) => u.startsWith('/api/teams/team-1/usage/daily'))).toBe(true);

    requested.length = 0;
    vi.stubGlobal('navigator', { connection: { saveData: true } });
    const cancel = scheduleIdlePrefetch(qc, 'team-1');
    cancel();
    expect(requested).toEqual([]);
  });

  test('useChiefThreadById seeds from list cache', () => {
    vi.stubGlobal('document', { visibilityState: 'visible', hasFocus: () => true });
    const qc = makeClient();
    qc.setQueryData(['chiefThreads', 'team-1'], [
      { id: 'ch-42', teamId: 'team-1', projectId: 'proj-1', title: 'Alpha channel', createdAt: 1, lastTurnAt: 2 },
    ]);

    function Probe() {
      const channel = useChiefThreadById('team-1', 'ch-42');
      return createElement('div', {
        'data-channel': channel.data?.title ?? '',
      });
    }

    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, {
        client: qc,
        children: createElement(LiveDataContext.Provider, {
          value: {
            live: true,
            teamId: 'team-1',
            userName: 'Owner',
            user: { displayName: 'Owner', avatarUrl: null },
            instanceQuery: undefined,
          },
          children: createElement(MemoryRouter, {
            children: createElement(I18nProvider, {
              initialLocale: 'en',
              children: createElement(Probe),
            }),
          }),
        }),
      }),
    );

    expect(html).toContain('data-channel="Alpha channel"');
  });
});

describe('Slice 3: Settings keep-alive order and scroll restoration', () => {
  test('keeps visited panels in state while always placing active section first in DOM order and restores scrollTop', () => {
    const visit1 = planVisitedSettingsPanels([], 'routing');
    expect(visit1).toEqual(['routing']);

    const visit2 = planVisitedSettingsPanels(visit1, 'machines');
    expect(visit2).toEqual(['machines', 'routing']);

    const visit3 = planVisitedSettingsPanels(visit2, 'routing');
    expect(visit3).toEqual(['routing', 'machines']);

    const offsets = new Map<string, number>();
    const scroller = { scrollTop: 340 };
    const panel = {
      querySelector: (selector: string) => (selector === '.overflow-y-auto' ? scroller : null),
    };
    captureSectionScrollTop(offsets, 'routing', panel);
    expect(offsets.get('routing')).toBe(340);

    scroller.scrollTop = 0;
    restoreSectionScrollTop(offsets, 'routing', panel);
    expect(scroller.scrollTop).toBe(340);
  });

  test('strips queuedMessages and activeRun from persisted single-page message caches', () => {
    const storage = createMemoryStorage();
    const sourceQc = makeClient();
    sourceQc.setQueryData(['messages', 'build-single', 'pages'], {
      pages: [
        {
          messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 1 }],
          nextCursor: null,
          queuedMessages: [{ id: 'q1', text: 'stale' }],
          activeRun: { id: 'run-1', status: 'running' },
        },
      ],
      pageParams: [null],
    });

    persistQueryClientNow(sourceQc, { buster: '/assets/index-aaa.js', storage, now: 1_000_000 });
    const targetQc = makeClient();
    hydratePersistedQueryClient(targetQc, {
      buster: '/assets/index-aaa.js',
      storage,
      now: 1_001_000,
    });

    const restored = targetQc.getQueryData<{
      pages: Array<{
        messages: unknown[];
        queuedMessages: unknown[];
        activeRun: unknown;
      }>;
    }>(['messages', 'build-single', 'pages']);
    expect(restored?.pages).toHaveLength(1);
    expect(restored?.pages[0]?.messages).toHaveLength(1);
    expect(restored?.pages[0]?.queuedMessages).toEqual([]);
    expect(restored?.pages[0]?.activeRun).toBeNull();
  });

  test('ignores SSE reconnect for bootstrap and tracks bootstrap-only todos until real query updates', () => {
    expect(streamEventQueryEffect({ type: 'reconnect' } as never, ['bootstrap'])).toBe('ignore');
    expect(streamEventQueryEffect({ type: 'reconnect' } as never, ['todos', 'team-1'])).toBe(
      'cancel',
    );

    const qc = makeClient();
    expect(isBootstrapOnlyTodos(qc, 'team-1')).toBe(false);
    hydrateBootstrapCache(qc, {
      user: { id: 'u1', displayName: 'Owner', avatarUrl: null } as unknown as BootstrapPayload['user'],
      teams: [{ id: 'team-1', name: 'Team' } as unknown as BootstrapPayload['teams'][number]],
      teamId: 'team-1',
      projects: [],
      todos: [],
      archivedTodos: [],
      tasks: { entries: [] },
      chief: {} as unknown as BootstrapPayload['chief'],
      chiefThreads: [],
      machines: [],
      providers: { presets: [], providers: [], order: null, canTestConnection: true },
      modelSources: {} as unknown as BootstrapPayload['modelSources'],
      modelRouting: {} as unknown as BootstrapPayload['modelRouting'],
      routingSettings: {} as unknown as BootstrapPayload['routingSettings'],
      topModels: {} as unknown as BootstrapPayload['topModels'],
      skills: [],
      prs: [],
      notifications: { entries: [], unreadCount: 0 } as unknown as BootstrapPayload['notifications'],
      imPairingRequests: [],
    });

    expect(isBootstrapOnlyTodos(qc, 'team-1')).toBe(true);
    qc.setQueryData(['todos', 'team-1'], []);
    expect(isBootstrapOnlyTodos(qc, 'team-1')).toBe(false);
  });

  test('scheduleWorkbenchChunkWarmup defers and yields warmup steps across idle callbacks', () => {
    vi.useFakeTimers();
    const idleQueue: Array<() => void> = [];
    const cancelIdle = vi.fn();
    vi.stubGlobal('window', {
      requestIdleCallback: vi.fn((cb: () => void) => {
        idleQueue.push(cb);
        return idleQueue.length;
      }),
      cancelIdleCallback: cancelIdle,
    });

    try {
      const cancel = scheduleWorkbenchChunkWarmup();
      expect(idleQueue).toHaveLength(0);
      vi.advanceTimersByTime(450);
      expect(idleQueue).toHaveLength(1);
      cancel();
      expect(cancelIdle).toHaveBeenCalledWith(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
