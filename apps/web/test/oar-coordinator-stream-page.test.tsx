import type { OarSession, StreamRecord } from '@cairn/shared';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { I18nProvider } from '../src/i18n/provider.js';
import type {
  CoordinatorThreadPageOptions,
  CoordinatorThreadStreamPage,
} from '../src/oar/coordinator-stream-client.js';
import {
  type CoordinatorStreamState,
  type CoordinatorThreadStreamHandle,
  CoordinatorStreamPageView,
  useCoordinatorThreadStream,
} from '../src/oar/coordinator-stream-page.js';
import {
  type SessionsListState,
  OarSessionsPageView,
  SessionsListPanel,
  useOarSessionList,
} from '../src/oar/sessions-list-panel.js';
import { displayItemOfStreamRecord, type OarStreamDisplayItem } from '../src/oar/stream-model.js';
import { installPresenceDom } from './presence-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.unstubAllGlobals();
});

function assistantItem(text: string, globalSeq = 1): OarStreamDisplayItem {
  const record: StreamRecord = {
    sessionId: 'thread-1',
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq,
    globalSeq,
    kind: 'assistant',
    payload: { text },
  };
  return displayItemOfStreamRecord(record);
}

function disclosureItem(
  kind: 'tool' | 'thinking',
  payload: Record<string, unknown>,
  globalSeq: number,
): OarStreamDisplayItem {
  const record: StreamRecord = {
    sessionId: 'thread-1',
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq,
    globalSeq,
    kind,
    payload,
  };
  return displayItemOfStreamRecord(record);
}

function coordinatorState(
  overrides: Partial<CoordinatorStreamState> & Pick<CoordinatorStreamState, 'status'>,
): CoordinatorStreamState {
  return {
    items: [],
    error: null,
    hasOlder: false,
    loadingOlder: false,
    olderLoaded: false,
    loadOlderError: null,
    ...overrides,
  };
}

function renderCoordinator(
  overrides: Partial<CoordinatorStreamState> & Pick<CoordinatorStreamState, 'status'>,
  onLoadOlder?: () => void,
): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(CoordinatorStreamPageView, {
        state: coordinatorState(overrides),
        onRetry: () => {},
        onLoadOlder,
      }),
    }),
  );
}

function pageOf(
  items: OarStreamDisplayItem[],
  hasMore = false,
): CoordinatorThreadStreamPage {
  return {
    records: items.map((item) => ({
      sessionId: item.sessionId,
      runEpoch: item.runEpoch,
      oarSeq: item.oarSeq,
      at: item.at,
      globalSeq: item.globalSeq,
      kind: 'assistant' as const,
      payload: {},
    })),
    items,
    hasMore,
    nextBeforeSeq: hasMore && items[0] !== undefined ? items[0].globalSeq : null,
  };
}

function renderSessions(state: SessionsListState): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(MemoryRouter, {
        initialEntries: ['/oar/sessions'],
        children: createElement(SessionsListPanel, { state, onRetry: () => {} }),
      }),
    }),
  );
}

function renderSessionsPage(state: SessionsListState): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(MemoryRouter, {
        initialEntries: ['/oar/sessions'],
        children: createElement(OarSessionsPageView, { state, onRetry: () => {} }),
      }),
    }),
  );
}

function session(
  id: string,
  kind: OarSession['kind'],
  status: OarSession['status'],
  runtimeSessionId: string | null = null,
): OarSession {
  return {
    id,
    teamId: 'team-1',
    kind,
    runtime: 'antigravity',
    runtimeSessionId,
    machineId: null,
    status,
    runEpoch: 1,
    nextGlobalSeq: 1,
    epochCursors: {},
    checkpointEveryRecords: 10,
    disposeAfterIdleMs: null,
    createdAt: 0,
    updatedAt: 0,
    closedAt: null,
  };
}

describe('CoordinatorStreamPageView', () => {
  test('shows the loading line until records arrive', () => {
    const html = renderCoordinator({ status: 'loading', items: [], error: null });
    expect(html).toContain('data-status="loading"');
    expect(html).toContain('正在加载轨迹…');
    expect(html).not.toContain('data-testid="oar-coordinator-stream-empty"');
  });

  test('shows an honest empty state once a ready thread has no records', () => {
    const html = renderCoordinator({ status: 'ready', items: [], error: null });
    expect(html).toContain('data-status="ready"');
    expect(html).toContain('data-testid="oar-coordinator-stream-empty"');
    expect(html).toContain('暂无记录');
    expect(html).toContain('Coordinator 开始回复后，它的每一步会出现在这里。');
    expect(html).not.toContain('data-display-mode="coordinator"');
  });

  test('keeps a failed load from claiming the thread is empty', () => {
    const html = renderCoordinator({ status: 'error', items: [], error: '服务器返回 500' });
    expect(html).toContain('data-status="error"');
    expect(html).toContain('未能加载轨迹');
    expect(html).toContain('data-testid="oar-coordinator-stream-retry"');
    expect(html).toContain('data-testid="failure-marker-detail"');
    expect(html).not.toContain('data-testid="oar-coordinator-stream-empty"');
  });

  test('renders coordinator records through OarStreamView in coordinator mode', () => {
    const html = renderCoordinator({
      status: 'ready',
      items: [assistantItem('先查看仓库。')],
      error: null,
    });
    expect(html).toContain('data-display-mode="coordinator"');
    expect(html).toContain('data-testid="oar-stream-assistant"');
    expect(html).toContain('先查看仓库。');
    expect(html).not.toContain('data-testid="oar-coordinator-stream-empty"');
  });

  test('offers the older-page control when the thread has more history', () => {
    const onLoadOlder = vi.fn();
    const html = renderCoordinator(
      {
        status: 'ready',
        items: [assistantItem('先查看仓库。')],
        hasOlder: true,
      },
      onLoadOlder,
    );
    expect(html).toContain('data-testid="oar-stream-load-older"');
    expect(html).toContain('加载更早');
    expect(html).not.toContain('data-testid="oar-coordinator-older-error"');
  });

  test('shows a retryable notice when an older page fails', () => {
    const html = renderCoordinator(
      {
        status: 'ready',
        items: [assistantItem('先查看仓库。')],
        hasOlder: true,
        loadOlderError: '服务器返回 500',
      },
      () => {},
    );
    expect(html).toContain('data-testid="oar-coordinator-older-error"');
    expect(html).toContain('未能加载，重试');
    expect(html).toContain('data-testid="oar-coordinator-older-retry"');
    expect(html).toContain('data-testid="failure-marker-detail"');
    expect(html).toContain('data-testid="oar-stream-load-older"');
  });

  test('keeps disclosure triggers at the target size and status text at AA contrast', () => {
    const html = renderCoordinator({
      status: 'ready',
      items: [
        disclosureItem('thinking', { thinking: '先确认路由。' }, 1),
        disclosureItem(
          'tool',
          {
            name: 'read_file',
            status: 'done',
            input: { path: 'apps/web/src/oar/stream-view.tsx' },
          },
          2,
        ),
      ],
      error: null,
    });
    const triggerClasses = [
      ...html.matchAll(/<button[^>]*(?:data-testid="[^"]+-toggle"|aria-label="展开思考")[^>]*>/g),
    ].map((match) => match[0]);
    expect(triggerClasses.length).toBe(2);
    for (const trigger of triggerClasses) {
      expect(trigger).toContain('min-h-6');
      expect(trigger).toContain('pointer-coarse:min-h-11');
    }
    expect(html).toContain('data-slot="trace-description"');
    expect(html).toContain('text-muted-foreground tabular-nums');
    expect(html).not.toContain('text-muted-foreground/70');
  });
});

function HookProbe({
  threadId,
  loadPage,
  onUpdate,
}: {
  threadId: string;
  loadPage: (
    threadId: string,
    options?: CoordinatorThreadPageOptions,
  ) => Promise<CoordinatorThreadStreamPage>;
  onUpdate: (handle: CoordinatorThreadStreamHandle) => void;
}) {
  const handle = useCoordinatorThreadStream({ threadId, loadPage });
  onUpdate(handle);
  return null;
}

describe('useCoordinatorThreadStream', () => {
  test('loads display items with the injected loader', async () => {
    const { host } = installPresenceDom();
    const items = [assistantItem('记录一')];
    const loadPage = vi.fn(async (_threadId: string) => pageOf(items));
    let handle: CoordinatorThreadStreamHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(HookProbe, {
          threadId: 'thread/1?',
          loadPage,
          onUpdate: (next) => {
            handle = next;
          },
        }),
      );
    });

    expect(loadPage).toHaveBeenCalledWith('thread/1?');
    expect(handle?.state.status).toBe('ready');
    expect(handle?.state.items).toEqual(items);
    expect(handle?.state.hasOlder).toBe(false);
  });

  test('reports the failure message when the loader rejects', async () => {
    const { host } = installPresenceDom();
    const loadPage = vi.fn(
      async (_threadId: string): Promise<CoordinatorThreadStreamPage> => {
        throw new Error('网络中断');
      },
    );
    let handle: CoordinatorThreadStreamHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(HookProbe, {
          threadId: 'thread-1',
          loadPage,
          onUpdate: (next) => {
            handle = next;
          },
        }),
      );
    });

    expect(handle?.state.status).toBe('error');
    expect(handle?.state.error).toBe('网络中断');
  });

  test('loads older pages before the earliest record and keeps them mounted', async () => {
    const { host } = installPresenceDom();
    const tail = [assistantItem('第五', 5), assistantItem('第六', 6)];
    const older = [assistantItem('第三', 3), assistantItem('第四', 4)];
    const loadPage = vi.fn(
      async (_threadId: string, options?: CoordinatorThreadPageOptions) =>
        options?.beforeSeq === undefined ? pageOf(tail, true) : pageOf(older, true),
    );
    let handle: CoordinatorThreadStreamHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(HookProbe, {
          threadId: 'thread-1',
          loadPage,
          onUpdate: (next) => {
            handle = next;
          },
        }),
      );
    });

    expect(handle?.state.hasOlder).toBe(true);
    await act(async () => {
      await handle?.loadOlder();
    });

    expect(loadPage).toHaveBeenLastCalledWith('thread-1', { beforeSeq: 5 });
    expect(handle?.state.items.map((item) => item.globalSeq)).toEqual([3, 4, 5, 6]);
    expect(handle?.state.loadingOlder).toBe(false);
    expect(handle?.state.olderLoaded).toBe(true);
    expect(handle?.state.loadOlderError).toBeNull();
  });

  test('surfaces a failed older page and lets the same button retry it', async () => {
    const { host } = installPresenceDom();
    const tail = [assistantItem('第五', 5), assistantItem('第六', 6)];
    const older = [assistantItem('第四', 4)];
    let olderAttempt = 0;
    const loadPage = vi.fn(
      async (_threadId: string, options?: CoordinatorThreadPageOptions) => {
        if (options?.beforeSeq === undefined) return pageOf(tail, true);
        olderAttempt += 1;
        if (olderAttempt === 1) throw new Error('网络中断');
        return pageOf(older, false);
      },
    );
    let handle: CoordinatorThreadStreamHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(HookProbe, {
          threadId: 'thread-1',
          loadPage,
          onUpdate: (next) => {
            handle = next;
          },
        }),
      );
    });

    await act(async () => {
      await handle?.loadOlder();
    });

    expect(handle?.state.loadOlderError).toBe('网络中断');
    expect(handle?.state.loadingOlder).toBe(false);
    expect(handle?.state.hasOlder).toBe(true);
    expect(handle?.state.olderLoaded).toBe(false);

    await act(async () => {
      await handle?.loadOlder();
    });

    expect(olderAttempt).toBe(2);
    expect(handle?.state.loadOlderError).toBeNull();
    expect(handle?.state.items.map((item) => item.globalSeq)).toEqual([4, 5, 6]);
    expect(handle?.state.hasOlder).toBe(false);
    expect(handle?.state.olderLoaded).toBe(true);
  });
});

describe('SessionsListPanel', () => {
  test('links worker sessions to their worker stream route', () => {
    const html = renderSessions({
      status: 'ready',
      sessions: [
        session('worker/1', 'worker', 'active'),
        session('coordinator-1', 'coordinator', 'warm_idle'),
      ],
      error: null,
    });

    expect(html).toContain('data-testid="oar-sessions-panel"');
    expect(html).toContain('href="/oar/sessions/worker%2F1"');
    expect(html).toContain('运行中');
    expect(html).not.toContain('href="/oar/sessions/coordinator-1"');
    expect(html).toContain('data-testid="oar-session-static"');
    expect(html).toContain('data-session-id="coordinator-1"');
  });

  test('links a coordinator session that carries a parent thread target to its stream route', () => {
    const html = renderSessions({
      status: 'ready',
      sessions: [
        {
          ...session('coordinator-1', 'coordinator', 'warm_idle'),
          parentChiefThreadId: 'thread/coord 1',
        },
        session('coordinator-2', 'coordinator', 'warm_idle', '   '),
      ],
      error: null,
    });

    expect(html).toContain('data-testid="oar-coordinator-session-link"');
    expect(html).toContain('href="/oar/coordinator/thread%2Fcoord%201"');
    expect(html).toContain('data-session-id="coordinator-2"');
    expect(html).toContain('data-testid="oar-session-static"');
    expect(html).not.toContain('href="/oar/coordinator/coordinator-2"');
  });

  test('shows an honest empty state when there are no sessions, saying what will appear', () => {
    const html = renderSessions({ status: 'ready', sessions: [], error: null });
    expect(html).toContain('data-testid="oar-sessions-empty"');
    expect(html).toContain('暂无记录');
    expect(html).toContain('Coordinator 或任务运行后，每一次运行会列在这里。');
  });
});

describe('OarSessionsPageView', () => {
  test('shows the loading line while the session list request is pending', () => {
    const html = renderSessionsPage({ status: 'loading', sessions: [], error: null });
    expect(html).toContain('data-status="loading"');
    expect(html).toContain('正在加载轨迹…');
    expect(html).not.toContain('data-testid="oar-sessions-empty"');
  });

  test('shows a retryable error without claiming the list is empty', () => {
    const html = renderSessionsPage({
      status: 'error',
      sessions: [],
      error: '服务器返回 500',
    });
    expect(html).toContain('data-status="error"');
    expect(html).toContain('未能加载轨迹');
    expect(html).toContain('data-testid="oar-sessions-retry"');
    expect(html).toContain('data-testid="failure-marker-detail"');
    expect(html).not.toContain('data-testid="oar-sessions-empty"');
  });

  test('renders the ready list with worker links and a non-clickable coordinator row', () => {
    const html = renderSessionsPage({
      status: 'ready',
      sessions: [
        session('worker-1', 'worker', 'active'),
        session('coordinator-1', 'coordinator', 'warm_idle'),
      ],
      error: null,
    });
    expect(html).toContain('data-status="ready"');
    expect(html).toContain('href="/oar/sessions/worker-1"');
    expect(html).toContain('data-testid="oar-session-static"');
    expect(html).not.toContain('href="/oar/sessions/coordinator-1"');
    expect(html).not.toContain('data-testid="oar-sessions-empty"');
  });
});

type SessionListHandle = ReturnType<typeof useOarSessionList>;

function SessionListProbe({
  load,
  onHandle,
}: {
  load: () => Promise<OarSession[]>;
  onHandle: (handle: SessionListHandle) => void;
}) {
  const handle = useOarSessionList({ load });
  onHandle(handle);
  return null;
}

describe('useOarSessionList', () => {
  test('reports loading until the injected loader resolves a ready list', async () => {
    const { host } = installPresenceDom();
    let resolveLoad: (sessions: OarSession[]) => void = () => undefined;
    const load = vi.fn(
      () =>
        new Promise<OarSession[]>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    let handle: SessionListHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(SessionListProbe, {
          load,
          onHandle: (next) => {
            handle = next;
          },
        }),
      );
    });

    expect(load).toHaveBeenCalledTimes(1);
    expect(handle?.state.status).toBe('loading');

    await act(async () => {
      resolveLoad([session('worker-1', 'worker', 'active')]);
    });

    expect(handle?.state.status).toBe('ready');
    expect(handle?.state.sessions.map((row) => row.id)).toEqual(['worker-1']);
    expect(handle?.state.error).toBeNull();
  });

  test('reports the failure and retries through the same loader', async () => {
    const { host } = installPresenceDom();
    let attempt = 0;
    const load = vi.fn(async (): Promise<OarSession[]> => {
      attempt += 1;
      if (attempt === 1) throw new Error('网络中断');
      return [session('worker-1', 'worker', 'active')];
    });
    let handle: SessionListHandle | undefined;
    const root = createRoot(host as HTMLElement);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(SessionListProbe, {
          load,
          onHandle: (next) => {
            handle = next;
          },
        }),
      );
    });

    expect(handle?.state.status).toBe('error');
    expect(handle?.state.error).toBe('网络中断');

    await act(async () => {
      handle?.retry();
    });

    expect(load).toHaveBeenCalledTimes(2);
    expect(handle?.state.status).toBe('ready');
    expect(handle?.state.sessions.map((row) => row.id)).toEqual(['worker-1']);
  });
});
