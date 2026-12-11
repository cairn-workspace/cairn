import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { installPresenceDom } from './presence-dom.js';
import { FakeEventSource } from './tab-stream-harness.js';

const { mockGet, mockPost, mockPatch, mockDel } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
  mockPatch: vi.fn(),
  mockDel: vi.fn(),
}));

vi.mock('../src/api/client.js', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    reason?: string;
    hideServerText?: boolean;
    constructor(status: number, message: string, reason?: string) {
      super(message);
      this.status = status;
      this.reason = reason;
    }
  },
  api: {
    get: mockGet,
    post: mockPost,
    patch: mockPatch,
    put: vi.fn(async () => ({})),
    del: mockDel,
  },
}));

vi.mock('../src/pwa/thread-presence.js', () => ({
  useClientPresence: () => {},
}));

vi.mock('../src/api/sse.js', () => ({
  useTeamStream: () => {},
}));

import {
  useApiMutations,
  useModelSources,
  usePatchProject,
  useProjects,
  useProviders,
} from '../src/api/hooks.js';
import { usePickModel } from '../src/api/model-choices.js';
import { LiveDataBridge, LiveDataContext, useLiveData } from '../src/api/provider.js';
import { useSubscriptionQuota } from '../src/api/subscription-quota.js';
import { useConversationUsage, useDailyUsage } from '../src/api/usage-daily.js';
import { useFirstRunSetup } from '../src/board/first-run-setup.js';
import { I18nProvider } from '../src/i18n/provider.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(async () => {
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const SAMPLE_BOOTSTRAP = {
  user: { id: 'u1', displayName: 'ian', avatarUrl: null, locale: 'zh' },
  teams: [{ id: 't1', name: 'Workspace' }],
  teamId: 't1',
  projects: [
    {
      id: 'p1',
      teamId: 't1',
      name: 'Alpha Web',
      repoKind: 'hosted',
      repoName: 'alpha-web',
      githubRepo: null,
      localPath: null,
      archivedAt: null,
    },
  ],
  todos: [],
  archivedTodos: [],
  tasks: { entries: [] },
  chief: {
    chief: { id: 'c1', teamId: 't1', userId: 'u1', agent: { agentId: 'a1' }, lastTurnAt: null },
    agentActor: null,
    context: null,
    watches: [],
    wakes: [],
    conversationModel: null,
  },
  chiefThreads: [],
  machines: [],
  providers: { presets: [], providers: [], canTestConnection: true },
  modelSources: { sources: [] },
  modelRouting: { connections: [] },
  routingSettings: { rules: [], policies: [], ruleIssues: [] },
  topModels: { models: [] },
  skills: [],
  claudeSubscriptions: [],
  devinSubscriptions: [],
  antigravitySubscriptions: [],
  prs: [],
  notifications: { unreadThreadIds: [] },
  imPairingRequests: [],
};

function mount(qc: QueryClient, node: ReturnType<typeof createElement>): Root {
  const { host } = installPresenceDom();
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0', language: 'zh-CN' });
  const root = createRoot(host as HTMLElement);
  roots.push(root);
  act(() => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(MemoryRouter, { initialEntries: ['/app'] }, node),
      ),
    );
  });
  return root;
}

test('boots via single /api/bootstrap request without duplicate /api/user/me or child fanout', async () => {
  mockGet.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/bootstrap')) return SAMPLE_BOOTSTRAP;
    if (path === '/api/user/me') return SAMPLE_BOOTSTRAP.user;
    if (path === '/api/instance') return { instance: SAMPLE_BOOTSTRAP.teams[0], singleUser: true };
    return {};
  });

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 2_000 } },
  });

  function ChildConsumer() {
    const { teamId, live } = useLiveData();
    useModelSources(teamId, live);
    useProviders(teamId, live);
    useProjects(teamId, live);
    return null;
  }

  mount(
    qc,
    createElement(
      I18nProvider,
      null,
      createElement(
        Routes,
        null,
        createElement(
          Route,
          { element: createElement(LiveDataBridge) },
          createElement(Route, { path: '/app', element: createElement(ChildConsumer) }),
        ),
      ),
    ),
  );

  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });

  const calledPaths = mockGet.mock.calls.map((c) => String(c[0]));
  expect(calledPaths.some((p) => p.startsWith('/api/bootstrap'))).toBe(true);
  expect(calledPaths.filter((p) => p === '/api/user/me')).toHaveLength(0);
  expect(calledPaths.filter((p) => p === '/api/instance')).toHaveLength(0);
  expect(calledPaths.filter((p) => p.includes('/model-sources'))).toHaveLength(0);
  expect(calledPaths.filter((p) => p.includes('/providers'))).toHaveLength(0);
  expect(calledPaths.filter((p) => p.includes('/projects'))).toHaveLength(0);
});

test('useModelSources, usage hooks, and subscription quota retain fresh cache across remounts and window focus', async () => {
  mockGet.mockImplementation(async (path: string) => {
    if (path.includes('/model-sources')) return { sources: [] };
    if (path.includes('/usage/daily')) return { days: [], models: [], projects: [] };
    if (path.includes('/usage/conversations')) return { conversations: [] };
    if (path.includes('/subscription-quota/'))
      return {
        source: 'cairn',
        windows: [],
        balances: [],
        activity: { fiveHour: { runs: 2, limited: 0 }, sevenDay: { runs: 5, limited: 0 }, resetsAt: null },
      };
    return {};
  });

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 2_000 } },
  });

  function SourcesProbe() {
    useModelSources('t1', true);
    return null;
  }
  function UsageAndQuotaProbe() {
    useDailyUsage('t1', 30, 'UTC', true);
    useConversationUsage('t1', true);
    useSubscriptionQuota('t1', 'claude', 'acct-1', 1);
    return null;
  }

  const r1 = mount(qc, createElement(SourcesProbe));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  act(() => {
    r1.unmount();
  });

  const r2 = mount(qc, createElement(SourcesProbe));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  act(() => {
    r2.unmount();
  });

  const sourceCalls = mockGet.mock.calls.filter((c) => String(c[0]).includes('/model-sources'));
  expect(sourceCalls).toHaveLength(1);

  const rUsage = mount(qc, createElement(UsageAndQuotaProbe));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  const dailyQuery = qc.getQueryCache().find({ queryKey: ['usage-daily', 't1', 30, 'UTC'] });
  const convQuery = qc.getQueryCache().find({ queryKey: ['usage-conversations', 't1'] });
  const quotaQuery = qc.getQueryCache().find({
    queryKey: ['subscriptionQuota', 't1', 'claude', 'acct-1', 1],
  });
  expect(dailyQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);
  expect(convQuery?.observers[0]?.options.refetchOnWindowFocus).toBe(false);
  expect((quotaQuery?.gcTime ?? 0) > 0).toBe(true);

  act(() => {
    rUsage.unmount();
  });
  expect(qc.getQueryData(['subscriptionQuota', 't1', 'claude', 'acct-1', 1])).toBeDefined();
});

test('mutations invalidate targeted queryKeys and never wipe the whole QueryClient cache', async () => {
  mockPost.mockResolvedValue({ id: 'todo-new', title: 'Test', spec: 'Spec', teamId: 't1', projectId: 'p1' });
  mockPatch.mockResolvedValue({ id: 'p1', teamId: 't1', name: 'Renamed' });

  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  qc.setQueryData(['skills', 't1'], [{ id: 's1', name: 'keep-intact' }]);
  const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

  let pick!: ReturnType<typeof usePickModel>;
  let patchProj!: ReturnType<typeof usePatchProject>;
  let apiMuts!: ReturnType<typeof useApiMutations>;

  function Harness() {
    pick = usePickModel({ kind: 'chief', teamId: 't1', threadId: 'chief-1' });
    patchProj = usePatchProject('t1');
    apiMuts = useApiMutations('t1');
    return null;
  }

  mount(qc, createElement(Harness));

  await act(async () => {
    await pick.mutateAsync({ provider: 'openai', modelId: 'gpt-5', label: 'GPT-5' } as never);
    await patchProj.mutateAsync({ id: 'p1', body: { name: 'Renamed' } });
    await apiMuts.createTodo.mutateAsync({ projectId: 'p1', spec: 'Hello' });
  });

  expect(invalidateSpy).toHaveBeenCalled();
  for (const [filters] of invalidateSpy.mock.calls) {
    const hasFilter =
      (Array.isArray(filters?.queryKey) && filters.queryKey.length > 0) ||
      typeof filters?.predicate === 'function';
    expect(hasFilter, 'unfiltered qc.invalidateQueries() call detected').toBe(true);
  }
  expect(qc.getQueryState(['skills', 't1'])?.isInvalidated).toBe(false);
});

test('useFirstRunSetup skips secondary setup queries when onlyWhenEmpty is true and projects exist', async () => {
  mockGet.mockResolvedValue({});
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(['projects', 't1'], SAMPLE_BOOTSTRAP.projects);
  qc.setQueryData(['instance'], { instance: SAMPLE_BOOTSTRAP.teams[0], singleUser: true });

  function SetupProbe() {
    useFirstRunSetup({ onlyWhenEmpty: true } as never);
    return null;
  }

  mount(
    qc,
    createElement(
      LiveDataContext.Provider,
      {
        value: {
          live: true,
          teamId: 't1',
          userName: 'ian',
          user: { displayName: 'ian', avatarUrl: null },
          instanceQuery: undefined,
        },
      },
      createElement(SetupProbe),
    ),
  );

  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

  const paths = mockGet.mock.calls.map((c) => String(c[0]));
  expect(paths.some((p) => p.includes('/providers'))).toBe(false);
  expect(paths.some((p) => p.includes('/model-routing'))).toBe(false);
  expect(paths.some((p) => p.includes('/routing-settings'))).toBe(false);
  expect(paths.some((p) => p.includes('/model-sources'))).toBe(false);
});
