import { expect, type Locator, type Page, type Route, test } from '@playwright/test';
import {
  AGENT,
  HISTORY,
  type MockState,
  mockLive,
  PROJECT,
  READY_MACHINE,
  type Row,
  TASK,
  TEAM,
  THREAD,
  USER,
} from './chief-home-mock.js';
import { measureScriptThroughput, scaledBudgetMs } from './vitals-budget.js';

interface DesktopHostConnectionStub {
  id: string;
  kind: 'local' | 'remote';
  name: string;
  url: string | null;
}

interface DesktopHostStatusStub {
  activeId: string;
  connections: DesktopHostConnectionStub[];
  residentSupported: boolean;
  residentInstalled: boolean;
  attachedToResident: boolean;
}

interface DesktopHostShellStub {
  status: () => Promise<DesktopHostStatusStub | null>;
  addRemote: (input: { name: string; url: string }) => Promise<DesktopHostStatusStub | null>;
  removeRemote: (id: string) => Promise<DesktopHostStatusStub | null>;
  pairRemote: (input: {
    origin: string;
    code: string;
    environmentId?: string;
    name: string;
  }) => Promise<string>;
  setResident: (enabled: boolean) => Promise<DesktopHostStatusStub | null>;
  switch: (id: string, pressedAtMs?: number) => Promise<DesktopHostStatusStub | null>;
}

interface HistoryOpRecord {
  op: 'push' | 'replace';
  pathname: string;
  search: string;
}

interface PanelAnimStartRecord {
  name: string;
  panel: string;
  opacity: string;
}

interface PerfLongTaskRecord {
  startTime: number;
  duration: number;
}

interface PerfShiftRecord {
  value: number;
  hadRecentInput: boolean;
  startTime: number;
  inDialog: boolean;
}

interface EventTimingLike extends PerformanceEntry {
  interactionId?: number;
}

interface LayoutShiftSourceLike {
  node?: Node | null;
}

interface LayoutShiftLike extends PerformanceEntry {
  value: number;
  hadRecentInput: boolean;
  sources?: ReadonlyArray<LayoutShiftSourceLike>;
}

declare global {
  interface Window {
    __perfHistoryOps?: HistoryOpRecord[];
    __perfPanelAnimStarts?: PanelAnimStartRecord[];
    __perfPanelChildListMutations?: number;
    __perfLongTasks?: PerfLongTaskRecord[];
    __perfShifts?: PerfShiftRecord[];
    __perfEventDurations?: number[];
    __perfHostStatusCalls?: number;
    __perfHostStatusPending?: number;
    __armHostStatusClickGate?: () => void;
    __releaseHostStatusClickGate?: () => void;
    cairnDesktop?: { host?: DesktopHostShellStub };
  }
}

interface ProviderFixture {
  id: string;
  teamId: string;
  kind: 'custom' | 'preset';
  providerId: string;
  label: string;
  accountName: string | null;
  baseUrl: string;
  api: 'anthropic-messages' | 'openai-completions';
  authHeader: boolean;
  compat: Record<string, unknown>;
  models: Array<{ id: string; name: string }>;
  hasApiKey: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

interface SettingsMockOptions {
  bootstrap?: boolean;
  activeRun?: { phase: string } | null;
  state?: Partial<MockState>;
  providers?: ProviderFixture[];
  machines?: unknown[];
  serverAccounts?: Record<string, unknown>;
  skills?: unknown[];
  archivedSkills?: unknown[];
  secrets?: unknown[];
  remoteRoutes?: {
    environmentId: string;
    routes: Array<{ kind: string; url: string; label?: string }>;
  };
  remoteDevices?: unknown[];
  remotePairing?: unknown[];
  signInPassword?: { available: boolean; set: boolean };
  imConnections?: unknown[];
  imPairingRequests?: unknown[];
  delays?: Record<string, number>;
  globalDelayMs?: number;
  gates?: Record<string, Promise<void>>;
  failures?: Record<string, number>;
}

type JsonFulfill = (body: unknown, status?: number) => Promise<void>;

const SETTINGS_SECTIONS = [
  'account',
  'routing',
  'machines',
  'skills',
  'mcp',
  'im',
  'remote',
  'secrets',
] as const;

function makeProvider(id: string, label: string, modelCount = 2): ProviderFixture {
  const models: Array<{ id: string; name: string }> = [];
  for (let i = 1; i <= modelCount; i += 1) {
    models.push({ id: `${id}-model-${i}`, name: `${label} Model ${i}` });
  }
  return {
    id,
    teamId: TEAM.id,
    kind: 'custom',
    providerId: id,
    label,
    accountName: null,
    baseUrl: `https://${id}.example.local/v1`,
    api: 'anthropic-messages',
    authHeader: true,
    compat: {},
    models,
    hasApiKey: true,
    createdBy: USER.id,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function defaultProviders(): ProviderFixture[] {
  return [
    makeProvider('prov-a', 'Anthropic Direct', 2),
    makeProvider('prov-b', 'OpenAI Relay', 2),
    makeProvider('prov-c', 'Gemini Gateway', 2),
  ];
}

function defaultServerAccounts(): Record<string, unknown> {
  return {
    codex: {
      activeAccountId: 'acct-codex-1',
      accounts: [
        {
          id: 'acct-codex-1',
          label: 'Codex Primary',
          identity: 'codex@local.test',
          state: 'signed-in',
          plan: 'pro',
          paused: false,
        },
      ],
    },
  };
}

function defaultBootstrapPayload(
  state: MockState,
  providers: ProviderFixture[],
  machines: unknown[],
  skills: unknown[],
  imPairingRequests: unknown[],
  activeRun: { phase: string } | null,
) {
  const threads =
    activeRun === null
      ? state.threads
      : state.threads.map((t) => (t.id === THREAD.id ? { ...t, activeRun } : t));
  return {
    user: { ...USER, type: 'user', locale: 'zh' },
    teams: [{ ...TEAM, createdAt: 1, plan: 'free', avatarStyle: 'notionist' }],
    teamId: TEAM.id,
    projects: state.projects ?? [PROJECT],
    todos: state.todos ?? [TASK],
    archivedTodos: state.archivedTodos ?? [],
    tasks: { entries: state.tasks ?? [] },
    chief: {
      chief: {
        id: 'chief-u1-t1',
        userId: USER.id,
        teamId: TEAM.id,
        agent: { agentId: AGENT.id },
        lastTurnAt: null,
        createdAt: 0,
        tz: null,
      },
      agentActor: AGENT,
      context: null,
      watches: [],
      wakes: [],
    },
    chiefThreads: threads,
    machines,
    providers: {
      presets: [],
      providers,
      order: null,
      canTestConnection: true,
    },
    modelSources: {
      sources: providers.map((prov) => ({
        runtime: 'pi',
        provider: prov.providerId,
        label: prov.label,
        models: prov.models.map((m) => ({ id: m.id, name: m.name, liveness: 'alive' })),
      })),
    },
    modelRouting: { connections: [] },
    routingSettings: {
      rules: [
        {
          id: 'rule-coord',
          teamId: TEAM.id,
          use: 'coordinator',
          provider: providers[0]?.providerId ?? 'prov-a',
          modelId: providers[0]?.models[0]?.id ?? 'prov-a-model-1',
          thinkingLevel: null,
          machineId: null,
          requiredCapabilities: null,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      policies: [],
    },
    topModels: { models: [] },
    skills,
    prs: [],
    notifications: { unreadThreadIds: [] },
    imPairingRequests,
  };
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolver: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    resolver = resolve;
  });
  return { promise, resolve: resolver };
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function settingsDialog(page: Page): Locator {
  return page.getByRole('dialog', { name: '设置' });
}

function settingsNavItem(page: Page, section: string): Locator {
  return settingsDialog(page).locator(`[data-settings-section="${section}"]`);
}

async function createSettingsMock(page: Page, options: SettingsMockOptions = {}) {
  const providers = options.providers ?? defaultProviders();
  const machines = options.machines ?? [
    {
      ...READY_MACHINE,
      kind: 'remote',
      lastSeenAt: Date.now(),
      capabilities: { accounts: {} },
    },
  ];
  const skills = options.skills ?? [
    {
      id: 'skill-alpha',
      name: 'skill-alpha',
      description: 'Alpha workspace helper',
      enabled: true,
      origin: 'cairn',
      useCount: 3,
      lastUsedAt: Date.now() - 3_600_000,
    },
  ];
  const archivedSkills = options.archivedSkills ?? [
    {
      id: 'skill-old',
      name: 'skill-old',
      description: 'Archived helper',
      archivedAt: Date.now() - 86_400_000,
    },
  ];
  const secrets = options.secrets ?? [];
  const serverAccounts = options.serverAccounts ?? defaultServerAccounts();
  const remoteRoutes = options.remoteRoutes ?? {
    environmentId: 'env-perf-1',
    routes: [{ kind: 'lan', url: 'http://10.0.0.5:8787' }],
  };
  const remoteDevices = options.remoteDevices ?? [
    {
      id: 'dev-1',
      name: 'Browser',
      masked: '****abcd',
      current: true,
      createdAt: Date.now() - 3_600_000,
      lastSeenAt: Date.now() - 60_000,
    },
  ];
  const remotePairing = options.remotePairing ?? [];
  const signInPassword = options.signInPassword ?? { available: true, set: false };
  const imConnections = options.imConnections ?? [];
  const imPairingRequests = options.imPairingRequests ?? [];

  const state: MockState = {
    threads: options.state?.threads ?? [THREAD],
    messages: options.state?.messages ?? [...HISTORY],
    projects: options.state?.projects ?? [PROJECT],
    todos: options.state?.todos ?? [TASK],
    archivedTodos: options.state?.archivedTodos ?? [],
    tasks: options.state?.tasks ?? [],
    machines,
    channels: options.state?.channels,
    hereMachineId: options.state?.hereMachineId ?? READY_MACHINE.id,
  };

  const counts = new Map<string, number>();
  const methodCounts = new Map<string, number>();
  const failures = options.failures ?? {};
  const delays = options.delays ?? {};
  const gates = options.gates ?? {};

  await mockLive(page, state, (path: string, route: Route, json: JsonFulfill) => {
    const method = route.request().method();
    counts.set(path, (counts.get(path) ?? 0) + 1);
    methodCounts.set(`${method} ${path}`, (methodCounts.get(`${method} ${path}`) ?? 0) + 1);

    const run = async (): Promise<void> => {
      const gate = gates[path];
      if (gate !== undefined) await gate;
      const waitMs = delays[path] ?? 0;
      if (waitMs > 0) await delayMs(waitMs);
      const failStatus = failures[path];
      if (failStatus !== undefined) {
        await json({ error: `injected failure ${failStatus}` }, failStatus);
        return;
      }

      if (path === '/api/bootstrap') {
        if (options.bootstrap === true) {
          await json(
            defaultBootstrapPayload(
              state,
              providers,
              machines,
              skills,
              imPairingRequests,
              options.activeRun ?? null,
            ),
          );
          return;
        }
        await json([]);
        return;
      }
      if (path === '/api/teams/t1/chief/threads' && method === 'GET') {
        const activeRun = options.activeRun ?? null;
        const threads =
          activeRun === null
            ? state.threads
            : state.threads.map((t) => (t.id === THREAD.id ? { ...t, activeRun } : t));
        await json(threads);
        return;
      }
      if (path === '/api/server/version') {
        await json({ version: '0.1.774', commit: 'abcdef1', busy: false, updater: null });
        return;
      }
      if (path === '/api/teams/t1/providers') {
        await json({
          presets: [],
          providers,
          order: null,
          canTestConnection: true,
        });
        return;
      }
      if (path === '/api/teams/t1/machines/server/accounts') {
        await json({ accounts: serverAccounts });
        return;
      }
      if (path === '/api/teams/t1/model-sources') {
        await json({
          sources: providers.map((prov) => ({
            runtime: 'pi',
            provider: prov.providerId,
            label: prov.label,
            models: prov.models.map((m) => ({ id: m.id, name: m.name, liveness: 'alive' })),
          })),
        });
        return;
      }
      if (path === '/api/teams/t1/model-routing') {
        await json({ connections: [] });
        return;
      }
      if (path === '/api/teams/t1/top-models') {
        await json({ models: [] });
        return;
      }
      if (path === '/api/skills') {
        await json(skills);
        return;
      }
      if (path === '/api/teams/t1/archived-skills') {
        await json(archivedSkills);
        return;
      }
      if (path === '/api/teams/t1/skills/check-updates') {
        await json(skills);
        return;
      }
      if (path === '/api/teams/t1/mcp-servers') {
        await json([]);
        return;
      }
      if (path === '/api/teams/t1/mcp-connectors') {
        await json([]);
        return;
      }
      if (path === '/api/teams/t1/mcp-connectors/github') {
        await json({ available: false, installUrl: null, connectionReady: false });
        return;
      }
      if (path === '/api/teams/t1/mcp-connectors/composio') {
        await json({ configured: false, apps: [] });
        return;
      }
      if (path === '/api/teams/t1/mail/accounts') {
        await json({ accounts: [] });
        return;
      }
      if (path === '/api/teams/t1/im/connections') {
        await json({ connections: imConnections });
        return;
      }
      if (path === '/api/teams/t1/im/pairing-requests') {
        await json({ requests: imPairingRequests });
        return;
      }
      if (path === '/api/remote/routes') {
        await json(remoteRoutes);
        return;
      }
      if (path === '/api/remote/devices') {
        await json(remoteDevices);
        return;
      }
      if (path === '/api/remote/pairing') {
        await json(remotePairing);
        return;
      }
      if (path === '/api/remote/sign-in-password') {
        await json(signInPassword);
        return;
      }
      if (path === '/api/auth/clerk/config') {
        await json({ enabled: false, issuer: null, publishableKey: null });
        return;
      }
      if (path === '/api/teams/t1/secrets') {
        await json(secrets);
        return;
      }
      if (path === '/api/computers') {
        await json({ computers: [] });
        return;
      }
      if (path === '/api/teams/t1/memories') {
        await json([]);
        return;
      }
      if (path === '/api/teams/t1/memory-edits/current') {
        await json(null);
        return;
      }
      if (path === '/api/teams/t1/chief/memory-usage') {
        await json({ usage: null });
        return;
      }
      if (path === '/api/teams/t1/chief/memory-corrections') {
        await json({ corrections: [] });
        return;
      }
      if (path === '/api/teams/t1/machines') {
        await json(machines);
        return;
      }
      if (path === '/api/teams/t1/routing-settings') {
        await json({
          rules: [
            {
              id: 'rule-coord',
              teamId: TEAM.id,
              use: 'coordinator',
              provider: providers[0]?.providerId ?? 'prov-a',
              modelId: providers[0]?.models[0]?.id ?? 'prov-a-model-1',
              thinkingLevel: null,
              machineId: null,
              requiredCapabilities: null,
              createdAt: 1000,
              updatedAt: 1000,
            },
          ],
          policies: [],
        });
        return;
      }
      await route.fallback();
    };

    const handledPaths = new Set([
      '/api/bootstrap',
      '/api/server/version',
      '/api/teams/t1/providers',
      '/api/teams/t1/machines/server/accounts',
      '/api/teams/t1/model-sources',
      '/api/teams/t1/model-routing',
      '/api/teams/t1/top-models',
      '/api/skills',
      '/api/teams/t1/archived-skills',
      '/api/teams/t1/skills/check-updates',
      '/api/teams/t1/mcp-servers',
      '/api/teams/t1/mcp-connectors',
      '/api/teams/t1/mcp-connectors/github',
      '/api/teams/t1/mcp-connectors/composio',
      '/api/teams/t1/mail/accounts',
      '/api/teams/t1/im/connections',
      '/api/teams/t1/im/pairing-requests',
      '/api/remote/routes',
      '/api/remote/devices',
      '/api/remote/pairing',
      '/api/remote/sign-in-password',
      '/api/auth/clerk/config',
      '/api/teams/t1/secrets',
      '/api/computers',
      '/api/teams/t1/memories',
      '/api/teams/t1/memory-edits/current',
      '/api/teams/t1/chief/memory-usage',
      '/api/teams/t1/chief/memory-corrections',
      '/api/teams/t1/machines',
      '/api/teams/t1/routing-settings',
    ]);

    if (
      handledPaths.has(path) ||
      (path === '/api/teams/t1/chief/threads' && method === 'GET') ||
      gates[path] !== undefined ||
      delays[path] !== undefined ||
      failures[path] !== undefined
    ) {
      return run();
    }
    return undefined;
  });

  if ((options.globalDelayMs ?? 0) > 0) {
    const waitMs = options.globalDelayMs ?? 0;
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (delays[path] === undefined && gates[path] === undefined) {
        await delayMs(waitMs);
      }
      await route.fallback();
    });
  }

  const emitTeam = async (event: unknown): Promise<void> => {
    await page.evaluate((payload) => {
      const target = window.__es.find((es) => es.url.includes('/api/teams/t1/stream'));
      target?.emit(payload);
    }, event);
  };

  const emitConversation = async (event: unknown, threadId = THREAD.id): Promise<void> => {
    await page.evaluate(
      ({ id, payload }) => {
        const target = window.__es.find((es) => es.url.includes(`/api/conversations/${id}/stream`));
        target?.emit(payload);
      },
      { id: threadId, payload: event },
    );
  };

  const waitStreamsReady = async (includeConversation = false): Promise<void> => {
    await page.waitForFunction(
      ({ checkConv, id }) => {
        const hasTeam = window.__es.some((es) => es.url.includes('/api/teams/t1/stream'));
        if (!checkConv) return hasTeam;
        return hasTeam && window.__es.some((es) => es.url.includes(`/api/conversations/${id}/stream`));
      },
      { checkConv: includeConversation, id: THREAD.id },
    );
  };

  const resetCounts = (): void => {
    counts.clear();
    methodCounts.clear();
  };

  return {
    counts,
    methodCounts,
    failures,
    state,
    emitTeam,
    emitConversation,
    waitStreamsReady,
    resetCounts,
  };
}

async function installHistorySpy(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__perfHistoryOps = [];
    const origPush = window.history.pushState.bind(window.history);
    const origReplace = window.history.replaceState.bind(window.history);
    const record = (op: 'push' | 'replace', url?: string | URL | null) => {
      try {
        const resolved =
          url === undefined || url === null
            ? new URL(window.location.href)
            : new URL(String(url), window.location.href);
        window.__perfHistoryOps?.push({
          op,
          pathname: resolved.pathname,
          search: resolved.search,
        });
      } catch {
        window.__perfHistoryOps?.push({
          op,
          pathname: window.location.pathname,
          search: window.location.search,
        });
      }
    };
    window.history.pushState = (data, unused, url) => {
      record('push', url);
      origPush(data, unused, url);
    };
    window.history.replaceState = (data, unused, url) => {
      record('replace', url);
      origReplace(data, unused, url);
    };
  });
}

async function installPerfObservers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__perfLongTasks = [];
    window.__perfShifts = [];
    window.__perfEventDurations = [];
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__perfLongTasks?.push({ startTime: entry.startTime, duration: entry.duration });
        }
      }).observe({ type: 'longtask', buffered: true });
    } catch {}
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const shift = entry as LayoutShiftLike;
          if (typeof shift.value === 'number') {
            const sources = Array.isArray(shift.sources) ? shift.sources : [];
            const inDialog = sources.some(
              (source) =>
                source.node instanceof Element && source.node.closest('[role="dialog"]') !== null,
            );
            window.__perfShifts?.push({
              value: shift.value,
              hadRecentInput: shift.hadRecentInput === true,
              startTime: entry.startTime,
              inDialog,
            });
          }
        }
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {}
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const ev = entry as EventTimingLike;
          if (typeof ev.interactionId === 'number' && ev.interactionId > 0) {
            window.__perfEventDurations?.push(entry.duration);
          }
        }
      }).observe({
        type: 'event',
        buffered: true,
        durationThreshold: 16,
      } as PerformanceObserverInit);
    } catch {}
  });
}

async function installControllableDesktopHostStub(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__perfHostStatusCalls = 0;
    window.__perfHostStatusPending = 0;
    let clickGateArmed = false;
    const clickResolvers: Array<() => void> = [];
    const statusPayload: DesktopHostStatusStub = {
      activeId: 'remote-perf',
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        { id: 'remote-perf', kind: 'remote', name: 'Perf VPS', url: 'https://perf.example.local' },
      ],
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
    };
    window.__armHostStatusClickGate = () => {
      clickGateArmed = true;
    };
    window.__releaseHostStatusClickGate = () => {
      clickGateArmed = false;
      while (clickResolvers.length > 0) {
        const next = clickResolvers.shift();
        next?.();
      }
    };
    const hostStub: DesktopHostShellStub = {
      status: () => {
        window.__perfHostStatusCalls = (window.__perfHostStatusCalls ?? 0) + 1;
        window.__perfHostStatusPending = (window.__perfHostStatusPending ?? 0) + 1;
        if (clickGateArmed) {
          return new Promise((resolve) => {
            clickResolvers.push(() => {
              window.__perfHostStatusPending = Math.max(0, (window.__perfHostStatusPending ?? 1) - 1);
              resolve(statusPayload);
            });
          });
        }
        return new Promise((resolve) => {
          setTimeout(() => {
            window.__perfHostStatusPending = Math.max(0, (window.__perfHostStatusPending ?? 1) - 1);
            resolve(statusPayload);
          }, 20);
        });
      },
      addRemote: () => Promise.resolve(statusPayload),
      removeRemote: () => Promise.resolve(statusPayload),
      pairRemote: () => Promise.resolve('token-perf'),
      setResident: () => Promise.resolve(statusPayload),
      switch: () => Promise.resolve(statusPayload),
    };
    window.cairnDesktop = { host: hostStub };
  });
}

async function installSettingsPanelWatch(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__perfPanelAnimStarts = [];
    window.__perfPanelChildListMutations = 0;
    const body = document.querySelector('[data-testid="settings-body"]');
    if (body === null) return;
    body.addEventListener(
      'animationstart',
      (event) => {
        const anim = event as AnimationEvent;
        const target = event.target instanceof Element ? event.target : null;
        const panel =
          target?.closest('[data-settings-panel]')?.getAttribute('data-settings-panel') ?? '';
        const opacity = target === null ? '' : getComputedStyle(target).opacity;
        window.__perfPanelAnimStarts?.push({ name: anim.animationName, panel, opacity });
      },
      true,
    );
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'childList') {
          window.__perfPanelChildListMutations =
            (window.__perfPanelChildListMutations ?? 0) +
            record.addedNodes.length +
            record.removedNodes.length;
        }
      }
    });
    observer.observe(body, { childList: true });
  });
}

async function readHistoryIdx(page: Page): Promise<number> {
  return page.evaluate(() => {
    const state = window.history.state;
    if (typeof state === 'object' && state !== null && 'idx' in state) {
      const idx = (state as { idx?: unknown }).idx;
      if (typeof idx === 'number') return idx;
    }
    return 0;
  });
}

async function readSettingsPanelOrder(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="settings-body"] [data-settings-panel]')].map(
      (el) => el.getAttribute('data-settings-panel') ?? '',
    ),
  );
}

async function readUnforcedCls(page: Page): Promise<number> {
  return page.evaluate(() => {
    const entries = window.__perfShifts ?? [];
    return entries.filter((item) => !item.hadRecentInput).reduce((sum, item) => sum + item.value, 0);
  });
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test.describe('Tier 1: Settings core perceived performance contracts', () => {
  test('T1.1 default 模型 tab renders bootstrapped cached providers immediately while server/accounts is pending', async ({
    page,
  }) => {
    const gate = createDeferred();
    await page.addInitScript(() => {
      localStorage.setItem('cairn.settings-section', 'routing');
    });
    await createSettingsMock(page, {
      bootstrap: true,
      providers: [
        makeProvider('prov-a', 'Anthropic Direct', 2),
        makeProvider('prov-b', 'OpenAI Relay', 2),
      ],
      gates: { '/api/teams/t1/machines/server/accounts': gate.promise },
    });

    await page.goto('/app');
    await expect(page.getByTestId('sidebar-settings')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('sidebar-settings').click();

    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(
      dialog.locator('[data-testid="provider-instance"][data-instance-id="provider:prov-a"]'),
    ).toBeVisible({ timeout: 2000 });
    await expect(
      dialog.locator('[data-testid="provider-instance"][data-instance-id="provider:prov-b"]'),
    ).toBeVisible({ timeout: 2000 });
    await expect(dialog.getByTestId('query-loading')).toHaveCount(0);

    gate.resolve();
    await expect(dialog.getByTestId('query-error')).toHaveCount(0);
    await expect(
      dialog.locator('[data-testid="provider-instance"][data-instance-id="provider:prov-a"]'),
    ).toBeVisible();
  });

  test('T1.2 opening Settings via sidebar, ControlOrMeta+, and 高级→设置 performs one direct URL transition with zero double nav', async ({
    page,
  }) => {
    await installHistorySpy(page);
    await page.addInitScript(() => {
      localStorage.setItem('cairn.settings-section', 'routing');
    });
    await createSettingsMock(page, { bootstrap: true });

    await page.goto('/app');
    await expect(page.getByTestId('sidebar-settings')).toBeVisible({ timeout: 15_000 });

    await page.evaluate(() => {
      window.__perfHistoryOps = [];
    });
    await page.getByTestId('sidebar-settings').click();
    await expect(settingsDialog(page)).toBeVisible();
    await expect(page).toHaveURL(/\/app\/settings\/routing/);
    const sidebarOps = await page.evaluate(() => window.__perfHistoryOps ?? []);
    expect(sidebarOps.filter((op) => op.pathname === '/app/settings')).toEqual([]);
    expect(sidebarOps.filter((op) => op.pathname === '/app/settings/routing').length).toBe(1);

    await page.keyboard.press('Escape');
    await expect(settingsDialog(page)).toHaveCount(0);
    await page.evaluate(() => {
      const el = document.activeElement;
      if (el instanceof HTMLElement) el.blur();
      window.__perfHistoryOps = [];
    });

    await page.keyboard.press('ControlOrMeta+,');
    await expect(settingsDialog(page)).toBeVisible();
    await expect(page).toHaveURL(/\/app\/settings\/routing/);
    const shortcutOps = await page.evaluate(() => window.__perfHistoryOps ?? []);
    expect(shortcutOps.filter((op) => op.pathname === '/app/settings')).toEqual([]);
    expect(shortcutOps.filter((op) => op.pathname === '/app/settings/routing').length).toBe(1);

    await page.keyboard.press('Escape');
    await expect(settingsDialog(page)).toHaveCount(0);
    await page.getByTestId('drawer-toggle').click();
    await page.getByTestId('drawer-tab-advanced').click();
    await page.evaluate(() => {
      window.__perfHistoryOps = [];
    });
    await page.getByTestId('advanced-row-settings').click();
    await expect(settingsDialog(page)).toBeVisible();
    await expect(page).toHaveURL(/\/app\/settings\/routing/);
    const advancedOps = await page.evaluate(() => window.__perfHistoryOps ?? []);
    expect(advancedOps.filter((op) => op.pathname === '/app/settings')).toEqual([]);
    expect(advancedOps.filter((op) => op.pathname === '/app/settings/routing').length).toBe(1);
  });

  test('T1.3 switching visited Settings tabs preserves DOM order, avoids childList reorders, keeps display stable, preserves scrollTop, and fires zero opacity-0 swap flash', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 520 });
    const manyProviders: ProviderFixture[] = [];
    for (let i = 1; i <= 12; i += 1) {
      manyProviders.push(makeProvider(`prov-${i}`, `Provider Cluster ${i}`, 3));
    }
    await createSettingsMock(page, { bootstrap: true, providers: manyProviders });

    await page.goto('/app/settings/account');
    await expect(settingsDialog(page)).toBeVisible({ timeout: 15_000 });
    await expect(settingsDialog(page).getByTestId('account-appearance')).toBeVisible({
      timeout: 15_000,
    });
    const initialAccountDisplay = await page.evaluate(() => {
      const panel = document.querySelector('[data-settings-panel="account"]');
      return panel === null ? '' : getComputedStyle(panel).display;
    });

    await settingsNavItem(page, 'routing').click();
    await expect(
      settingsDialog(page).locator(
        '[data-testid="provider-instance"][data-instance-id="provider:prov-1"]',
      ),
    ).toBeVisible();

    await settingsNavItem(page, 'machines').click();
    await expect(settingsNavItem(page, 'machines')).toHaveAttribute('aria-current', 'page');

    await settingsNavItem(page, 'routing').click();
    await expect(settingsNavItem(page, 'routing')).toHaveAttribute('aria-current', 'page');

    const initialScroll = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        '[data-settings-panel="routing"] .overflow-y-auto',
      );
      if (scroller === null) return -1;
      scroller.scrollTop = 140;
      return scroller.scrollTop;
    });
    expect(initialScroll).toBeGreaterThan(0);

    const routingDisplayWhileActive = await page.evaluate(() => {
      const panel = document.querySelector('[data-settings-panel="routing"]');
      return panel === null ? '' : getComputedStyle(panel).display;
    });

    await installSettingsPanelWatch(page);

    await settingsNavItem(page, 'machines').click();
    await expect(settingsNavItem(page, 'machines')).toHaveAttribute('aria-current', 'page');
    const orderOnMachines = await readSettingsPanelOrder(page);

    await settingsNavItem(page, 'routing').click();
    await expect(settingsNavItem(page, 'routing')).toHaveAttribute('aria-current', 'page');
    const orderOnRouting = await readSettingsPanelOrder(page);

    const routingDisplayAfterReturn = await page.evaluate(() => {
      const panel = document.querySelector('[data-settings-panel="routing"]');
      return panel === null ? '' : getComputedStyle(panel).display;
    });
    const scrollAfterReturn = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        '[data-settings-panel="routing"] .overflow-y-auto',
      );
      return scroller?.scrollTop ?? -1;
    });

    await settingsNavItem(page, 'account').click();
    await expect(settingsNavItem(page, 'account')).toHaveAttribute('aria-current', 'page');
    const orderOnAccount = await readSettingsPanelOrder(page);

    await settingsNavItem(page, 'routing').click();
    await expect(settingsNavItem(page, 'routing')).toHaveAttribute('aria-current', 'page');

    const watchResult = await page.evaluate(() => ({
      childListMutations: window.__perfPanelChildListMutations ?? 0,
      animStarts: window.__perfPanelAnimStarts ?? [],
      activeOpacity: (() => {
        const panel = document.querySelector('[data-settings-panel="routing"]');
        return panel === null ? '' : getComputedStyle(panel).opacity;
      })(),
    }));

    expect(orderOnMachines).toEqual(['account', 'routing', 'machines']);
    expect(orderOnRouting).toEqual(['account', 'routing', 'machines']);
    expect(orderOnAccount).toEqual(['account', 'routing', 'machines']);
    expect(watchResult.childListMutations).toBe(0);
    expect(initialAccountDisplay).not.toBe('contents');
    expect(routingDisplayWhileActive).not.toBe('contents');
    expect(routingDisplayWhileActive).toBe(initialAccountDisplay);
    expect(routingDisplayAfterReturn).toBe(routingDisplayWhileActive);
    expect(scrollAfterReturn).toBe(initialScroll);
    expect(
      watchResult.animStarts.filter(
        (entry) =>
          entry.name === 'panel-tab-swap' ||
          entry.name === 'settings-pane-swap' ||
          entry.opacity === '0',
      ),
    ).toEqual([]);
    expect(watchResult.activeOpacity).toBe('1');
  });

  test('T1.4 clicking provider rows replaces URL query without pushing history entries so single goBack closes Settings', async ({
    page,
  }) => {
    await createSettingsMock(page, { bootstrap: true });

    await page.goto('/app');
    await expect(page.getByTestId('sidebar-settings')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('sidebar-settings').click();
    await expect(settingsDialog(page)).toBeVisible({ timeout: 15_000 });
    await settingsNavItem(page, 'routing').click();

    const dialog = settingsDialog(page);
    await expect(
      dialog.locator('[data-testid="provider-instance"][data-instance-id="provider:prov-a"]'),
    ).toBeVisible({ timeout: 15_000 });

    const idxBeforeClicks = await readHistoryIdx(page);

    for (const id of ['prov-a', 'prov-b', 'prov-c']) {
      const row = dialog.locator(
        `[data-testid="provider-instance"][data-instance-id="provider:${id}"]`,
      );
      await row.locator('button').first().click();
      await expect(page).toHaveURL(new RegExp(`item=provider%3A${id}`));
      await expect(row).toHaveAttribute('aria-current', 'true');
    }

    const idxAfterClicks = await readHistoryIdx(page);
    expect(idxAfterClicks).toBe(idxBeforeClicks);

    await page.goBack();
    await expect(settingsDialog(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/app$/);
  });

  test('T1.5 RemoteAccessPage renders staggered endpoints without multi-stage vertical pop-in or CLS', async ({
    page,
  }) => {
    await installPerfObservers(page);
    await createSettingsMock(page, {
      bootstrap: true,
      delays: {
        '/api/remote/routes': 40,
        '/api/remote/devices': 600,
        '/api/remote/sign-in-password': 1200,
      },
      signInPassword: { available: true, set: false },
    });

    await page.goto('/app/settings/remote');
    const dialog = settingsDialog(page);
    const routesSection = dialog.getByTestId('remote-routes-section');
    await expect(routesSection).toBeVisible({ timeout: 15_000 });
    const firstBox = await routesSection.boundingBox();
    expect(firstBox).not.toBeNull();

    await expect(dialog.getByTestId('sign-in-password-row')).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByTestId('remote-devices-section')).toBeVisible({ timeout: 10_000 });
    await delayMs(120);

    const settledBox = await routesSection.boundingBox();
    expect(settledBox).not.toBeNull();
    const deltaY = Math.round((settledBox?.y ?? 0) - (firstBox?.y ?? 0));
    const cls = await readUnforcedCls(page);

    expect(deltaY).toBe(0);
    expect(cls).toBeLessThanOrEqual(0.01);
  });

  test('T1.6 我 (SidebarAccount) popover opens at final height with zero vertical jump and caches host.status', async ({
    page,
  }) => {
    await installControllableDesktopHostStub(page);
    await createSettingsMock(page, { bootstrap: true });

    await page.goto('/app');
    const trigger = page.getByTestId('sidebar-account');
    await expect(trigger).toBeVisible({ timeout: 15_000 });
    await trigger.hover();
    await delayMs(200);
    await expect
      .poll(() => page.evaluate(() => window.__perfHostStatusPending ?? 0))
      .toBe(0);

    await page.evaluate(() => {
      window.__armHostStatusClickGate?.();
    });

    await trigger.click();
    const popover = page.getByTestId('sidebar-account-popover');
    await expect(popover).toBeVisible();
    const boxInitial = await popover.boundingBox();
    expect(boxInitial).not.toBeNull();

    await page.evaluate(() => {
      window.__releaseHostStatusClickGate?.();
    });
    await expect(popover.getByTestId('account-host-change')).toBeVisible({ timeout: 5000 });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );

    const boxSettled = await popover.boundingBox();
    expect(boxSettled).not.toBeNull();
    expect(Math.abs((boxSettled?.y ?? 0) - (boxInitial?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((boxSettled?.height ?? 0) - (boxInitial?.height ?? 0))).toBeLessThanOrEqual(1);

    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);

    await trigger.click();
    await expect(popover).toBeVisible();
    await delayMs(150);
    const calls = await page.evaluate(() => window.__perfHostStatusCalls ?? 0);
    expect(calls).toBeLessThanOrEqual(1);
  });

  test('T1.7 plain /app home avoids eager server/accounts fetch before Settings is opened', async ({
    page,
  }) => {
    const mock = await createSettingsMock(page, { bootstrap: true });

    await page.goto('/app');
    await expect(page.getByTestId('sidebar-settings')).toBeVisible({ timeout: 15_000 });
    await delayMs(600);

    expect(mock.counts.get('/api/teams/t1/machines/server/accounts') ?? 0).toBe(0);

    await page.getByTestId('sidebar-settings').click();
    await expect(settingsDialog(page)).toBeVisible({ timeout: 15_000 });
    await settingsNavItem(page, 'routing').click();
    await expect
      .poll(() => mock.counts.get('/api/teams/t1/machines/server/accounts') ?? 0)
      .toBeGreaterThanOrEqual(1);
  });
});

test.describe('Tier 2: Settings boundary and corner cases', () => {
  test('T2.1 cold Settings hover before 1.4s warms active section only without 8-section prefetch storm', async ({
    page,
  }) => {
    const startTime = 1_760_000_000_000;
    await page.clock.install({ time: startTime });
    await page.clock.pauseAt(startTime);
    await page.addInitScript(() => {
      localStorage.setItem('cairn.settings-section', 'account');
    });
    const mock = await createSettingsMock(page, { bootstrap: false });

    await page.goto('/app', { waitUntil: 'domcontentloaded' });
    const settingsBtn = page.getByTestId('sidebar-settings');
    let elapsedFakeMs = 0;
    for (let step = 0; step < 120; step += 1) {
      if (await settingsBtn.isVisible()) break;
      await page.clock.runFor(5);
      elapsedFakeMs += 5;
      await delayMs(120);
    }
    await expect(settingsBtn).toBeVisible({ timeout: 5000 });
    expect(elapsedFakeMs).toBeLessThan(650);

    await settingsBtn.hover();
    await page.clock.runFor(250);
    await delayMs(200);

    expect(mock.counts.get('/api/server/version') ?? 0).toBeGreaterThanOrEqual(1);
    expect(mock.counts.get('/api/teams/t1/routing-settings') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/model-sources') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/mcp-servers') ?? 0).toBe(0);
    expect(mock.counts.get('/api/skills') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/secrets') ?? 0).toBe(0);
    expect(mock.counts.get('/api/remote/routes') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/im/connections') ?? 0).toBe(0);

    await page.clock.resume();
    await settingsBtn.click();
    await expect(page.getByTestId('settings-loading-dialog')).toHaveCount(0);
    await expect(settingsDialog(page).getByTestId('account-appearance')).toBeVisible({
      timeout: 15_000,
    });
  });

  test('T2.2 hidden visited remote and im Settings tabs pause polling and resume when reactivated', async ({
    page,
  }) => {
    const mock = await createSettingsMock(page, { bootstrap: false });
    await page.clock.install();

    await page.goto('/app/settings/remote');
    await expect(settingsDialog(page).getByTestId('remote-routes-section')).toBeVisible({
      timeout: 15_000,
    });
    await page.clock.runFor(50);
    await expect.poll(() => mock.counts.get('/api/remote/routes') ?? 0).toBeGreaterThanOrEqual(1);
    await expect.poll(() => mock.counts.get('/api/remote/devices') ?? 0).toBeGreaterThanOrEqual(1);
    await expect.poll(() => mock.counts.get('/api/remote/pairing') ?? 0).toBeGreaterThanOrEqual(1);

    await settingsNavItem(page, 'im').click();
    await expect(settingsDialog(page).getByTestId('im-platforms')).toBeVisible({
      timeout: 15_000,
    });
    await page.clock.runFor(50);
    await expect
      .poll(() => mock.counts.get('/api/teams/t1/im/connections') ?? 0)
      .toBeGreaterThanOrEqual(1);

    await settingsNavItem(page, 'account').click();
    await expect(settingsDialog(page).getByTestId('account-appearance')).toBeVisible({
      timeout: 15_000,
    });
    await page.clock.runFor(50);

    const watched = [
      '/api/remote/routes',
      '/api/remote/devices',
      '/api/remote/pairing',
      '/api/teams/t1/im/connections',
    ];
    const snapshotBefore = Object.fromEntries(watched.map((p) => [p, mock.counts.get(p) ?? 0]));

    await page.clock.runFor(11_000);
    await delayMs(100);

    for (const path of watched) {
      expect(mock.counts.get(path) ?? 0, `hidden poll on ${path}`).toBe(snapshotBefore[path]);
    }

    const remoteDevicesBeforeResume = mock.counts.get('/api/remote/devices') ?? 0;
    const imConnectionsBeforeResume = mock.counts.get('/api/teams/t1/im/connections') ?? 0;

    await settingsNavItem(page, 'remote').click();
    await expect(settingsNavItem(page, 'remote')).toHaveAttribute('aria-current', 'page');
    await page.clock.runFor(4_000);
    await delayMs(100);

    expect(mock.counts.get('/api/remote/devices') ?? 0).toBeGreaterThan(remoteDevicesBeforeResume);
    expect(mock.counts.get('/api/teams/t1/im/connections') ?? 0).toBe(imConnectionsBeforeResume);
  });

  test('T2.3 400ms slow network keeps Settings controls responsive with honest loading states and zero false empty flashes', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await installPerfObservers(page);
    await createSettingsMock(page, {
      bootstrap: false,
      globalDelayMs: 400,
      secrets: [],
    });

    await page.goto('/app');
    const settingsBtn = page.getByTestId('sidebar-settings');
    await expect(settingsBtn).toBeVisible({ timeout: 15_000 });
    const opsPerMs = await measureScriptThroughput(page);

    await settingsBtn.click();
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible({ timeout: 15_000 });

    await settingsNavItem(page, 'account').click();
    await expect(dialog.getByTestId('account-appearance')).toBeVisible({ timeout: 15_000 });
    const lightBtn = dialog.getByRole('radio', { name: '浅色' });
    const darkBtn = dialog.getByRole('radio', { name: '深色' });
    await lightBtn.click();
    await darkBtn.click();

    await settingsNavItem(page, 'routing').click();
    const provB = dialog.locator(
      '[data-testid="provider-instance"][data-instance-id="provider:prov-b"]',
    );
    await expect(provB).toBeVisible({ timeout: 15_000 });
    await provB.locator('button').first().click();
    await expect(provB).toHaveAttribute('aria-current', 'true');

    await settingsNavItem(page, 'machines').click();
    await expect(dialog.getByTestId('machine-list')).toBeVisible({ timeout: 15_000 });

    await settingsNavItem(page, 'secrets').click();
    const secretsPanel = dialog.locator('[data-settings-panel="secrets"]');
    await delayMs(150);
    const earlyEmptyCount = await secretsPanel.getByTestId('resource-empty').count();
    expect(earlyEmptyCount).toBe(0);
    await expect(secretsPanel.getByTestId('resource-empty')).toBeVisible({ timeout: 15_000 });

    const durations = await page.evaluate(() => window.__perfEventDurations ?? []);
    const sorted = [...durations].sort((a, b) => a - b);
    const p98 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.98))] ?? 0;
    expect(p98).toBeLessThanOrEqual(scaledBudgetMs(200, opsPerMs));
    expect(pageErrors).toEqual([]);
  });

  test('T2.4 50ms rapid Settings tab and provider-row repeat sweep settles on final target with stable DOM and zero history pollution', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await createSettingsMock(page, {
      bootstrap: true,
      globalDelayMs: 400,
      providers: [
        makeProvider('prov-a', 'Anthropic Direct', 2),
        makeProvider('prov-b', 'OpenAI Relay', 2),
        makeProvider('prov-c', 'Gemini Gateway', 2),
        makeProvider('prov-d', 'DeepSeek Cluster', 2),
      ],
    });

    await page.goto('/app/settings/account');
    const dialog = settingsDialog(page);
    await expect(dialog.getByTestId('account-appearance')).toBeVisible({ timeout: 15_000 });

    const sweep = ['routing', 'machines', 'skills', 'mcp', 'im', 'remote', 'secrets', 'routing'];
    for (const slug of sweep) {
      await settingsNavItem(page, slug).click();
      await delayMs(50);
    }

    await expect(settingsNavItem(page, 'routing')).toHaveAttribute('aria-current', 'page');
    await expect(page).toHaveURL(/\/app\/settings\/routing/);
    await expect(dialog.getByTestId('settings-head')).toContainText('模型');

    const panelOrder = await readSettingsPanelOrder(page);
    expect(new Set(panelOrder).size).toBe(panelOrder.length);
    expect(panelOrder.length).toBeGreaterThanOrEqual(2);
    expect(panelOrder[0]).toBe('account');
    expect(panelOrder.indexOf('account')).toBeLessThan(panelOrder.indexOf('routing'));

    await expect(
      dialog.locator('[data-testid="provider-instance"][data-instance-id="provider:prov-a"]'),
    ).toBeVisible({ timeout: 15_000 });
    const idxBefore = await readHistoryIdx(page);
    for (const id of ['prov-a', 'prov-b', 'prov-c', 'prov-d']) {
      await dialog
        .locator(`[data-testid="provider-instance"][data-instance-id="provider:${id}"]`)
        .locator('button')
        .first()
        .click();
      await delayMs(50);
    }

    await expect(
      dialog.locator('[data-testid="provider-instance"][data-instance-id="provider:prov-d"]'),
    ).toHaveAttribute('aria-current', 'true');
    const idxAfter = await readHistoryIdx(page);
    expect(idxAfter).toBe(idxBefore);
    expect(pageErrors).toEqual([]);
  });

  test('T2.5 error and empty states across providers, remote/routes, machines, and secrets recover cleanly on Retry', async ({
    page,
  }) => {
    const failures: Record<string, number> = {
      '/api/teams/t1/providers': 500,
      '/api/remote/routes': 500,
    };
    await createSettingsMock(page, {
      bootstrap: false,
      failures,
      machines: [],
      secrets: [],
    });

    await page.goto('/app/settings/routing');
    const dialog = settingsDialog(page);
    const partialErr = dialog.getByTestId('providers-partial-error');
    await expect(partialErr).toBeVisible({ timeout: 15_000 });
    delete failures['/api/teams/t1/providers'];
    await partialErr.getByRole('button', { name: '重试' }).click();
    await expect(partialErr).toHaveCount(0);
    await expect(
      dialog.locator('[data-testid="provider-instance"][data-instance-id="provider:prov-a"]'),
    ).toBeVisible({ timeout: 15_000 });

    await settingsNavItem(page, 'remote').click();
    const remotePanel = dialog.locator('[data-settings-panel="remote"]');
    const routesErr = remotePanel.locator(
      '[data-testid="remote-routes-error"], [data-testid="query-error"]',
    );
    await expect(routesErr.first()).toBeVisible({ timeout: 15_000 });
    delete failures['/api/remote/routes'];
    await remotePanel.getByRole('button', { name: '重试' }).click();
    await expect(routesErr).toHaveCount(0);
    await expect(dialog.getByTestId('remote-routes-section')).toBeVisible({ timeout: 15_000 });

    await settingsNavItem(page, 'machines').click();
    const machinesPanel = dialog.locator('[data-settings-panel="machines"]');
    await expect(machinesPanel.getByTestId('resource-empty')).toBeVisible({ timeout: 15_000 });
    await expect(machinesPanel.getByTestId('query-loading')).toHaveCount(0);

    await settingsNavItem(page, 'secrets').click();
    const secretsPanel = dialog.locator('[data-settings-panel="secrets"]');
    await expect(secretsPanel.getByTestId('resource-empty')).toBeVisible({ timeout: 15_000 });
    await expect(secretsPanel.getByTestId('query-loading')).toHaveCount(0);
  });

  test('T2.6 技能 tab gates archived-skills on expand and throttles POST skills/check-updates across revisits', async ({
    page,
  }) => {
    const mock = await createSettingsMock(page, { bootstrap: true });

    await page.goto('/app/settings/skills');
    const dialog = settingsDialog(page);
    await expect(dialog.getByTestId('skills-toolbar')).toBeVisible({ timeout: 15_000 });
    await delayMs(200);

    expect(mock.counts.get('/api/teams/t1/archived-skills') ?? 0).toBe(0);

    const archivedToggle = dialog.getByTestId('archived-skills-toggle');
    await expect(archivedToggle).toBeVisible({ timeout: 10_000 });
    await archivedToggle.click();
    await expect
      .poll(() => mock.counts.get('/api/teams/t1/archived-skills') ?? 0)
      .toBe(1);

    await dialog.getByRole('button', { name: '关闭设置' }).click();
    await expect(dialog).toHaveCount(0);

    await page.getByTestId('sidebar-settings').click();
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await settingsNavItem(page, 'skills').click();
    await expect(dialog.getByTestId('skills-toolbar')).toBeVisible({ timeout: 15_000 });
    await delayMs(200);

    expect(mock.methodCounts.get('POST /api/teams/t1/skills/check-updates') ?? 0).toBeLessThanOrEqual(
      1,
    );
  });
});

test.describe('Tier 3: Settings cross-feature combinations', () => {
  test('T3.1 concurrent 60fps Coordinator SSE streaming while Settings is open and switching tabs stays free of scaled Long Tasks and CLS', async ({
    page,
  }) => {
    test.slow();
    await installPerfObservers(page);
    const mock = await createSettingsMock(page, {
      bootstrap: true,
      activeRun: { phase: 'chief' },
      state: { threads: [THREAD], messages: [...HISTORY] },
    });

    await page.goto('/app');
    await expect(page.getByTestId('sidebar-settings')).toBeVisible({ timeout: 15_000 });
    await mock.waitStreamsReady(true);
    const opsPerMs = await measureScriptThroughput(page);

    await page.getByTestId('sidebar-settings').click();
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await settingsNavItem(page, 'routing').click();
    await expect(page).toHaveURL(/\/app\/settings\/routing/);
    await expect(dialog.getByTestId('routing-tab-providers')).toBeVisible({ timeout: 15_000 });
    await expect(
      dialog.locator('[data-testid="provider-instance"][data-instance-id="provider:prov-a"]'),
    ).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => mock.counts.get('/api/teams/t1/machines/server/accounts') ?? 0)
      .toBeGreaterThanOrEqual(1);
    await expect(dialog.getByTestId('routing-tab-providers')).toContainText(/\(\d+\)/);
    await expect(dialog.getByTestId('routing-tab-routing')).toBeVisible({ timeout: 15_000 });
    await dialog.evaluate(async (dialogEl) => {
      const panel = dialogEl.querySelector('[data-settings-panel="routing"]');
      const animations = [
        ...dialogEl.getAnimations(),
        ...(panel === null ? [] : panel.getAnimations()),
      ];
      if (animations.length > 0) {
        await Promise.allSettled(animations.map((anim) => anim.finished));
      }
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });

    await installSettingsPanelWatch(page);
    await page.evaluate(() => {
      window.__perfLongTasks = [];
      window.__perfShifts = [];
    });

    let stopStream = false;
    const streamPromise = (async () => {
      for (let i = 1; i <= 40; i += 1) {
        if (stopStream) break;
        await mock.emitConversation({
          type: i % 3 === 0 ? 'thinking_delta' : 'text_delta',
          text: i % 3 === 0 ? `思考步骤${i} ` : `流式回复片段${i} `,
        });
        await delayMs(25);
      }
    })();

    let switchElapsed = 0;
    try {
      const routingTab = dialog.getByTestId('routing-tab-routing');
      const providersTab = dialog.getByTestId('routing-tab-providers');

      const t0 = Date.now();
      await routingTab.click();
      await expect(dialog.getByTestId('routing-section')).toBeVisible({ timeout: 5000 });
      await providersTab.click();
      await expect(providersTab).toHaveAttribute('aria-checked', 'true');
      await settingsNavItem(page, 'account').click();
      await expect(settingsNavItem(page, 'account')).toHaveAttribute('aria-current', 'page');
      await dialog.getByRole('radio', { name: '浅色' }).click();
      await dialog.getByRole('radio', { name: '深色' }).click();
      await settingsNavItem(page, 'machines').click();
      await expect(settingsNavItem(page, 'machines')).toHaveAttribute('aria-current', 'page');
      await settingsNavItem(page, 'routing').click();
      await expect(settingsNavItem(page, 'routing')).toHaveAttribute('aria-current', 'page');
      switchElapsed = Date.now() - t0;

      await streamPromise;
    } finally {
      stopStream = true;
      await streamPromise.catch(() => {});
    }

    const metrics = await page.evaluate(() => ({
      longTasks: window.__perfLongTasks ?? [],
      dialogCls: (window.__perfShifts ?? [])
        .filter((s) => !s.hadRecentInput && s.inDialog)
        .reduce((sum, s) => sum + s.value, 0),
      swapAnimations: (window.__perfPanelAnimStarts ?? []).filter(
        (entry) =>
          entry.name === 'panel-tab-swap' ||
          entry.name === 'settings-pane-swap' ||
          entry.opacity === '0',
      ),
    }));

    const longTaskBudget = scaledBudgetMs(50, opsPerMs);
    const maxLongTaskBudget = scaledBudgetMs(80, opsPerMs);
    const overBudget = metrics.longTasks.filter((t) => t.duration > longTaskBudget);
    const maxTask = metrics.longTasks.reduce((m, t) => Math.max(m, t.duration), 0);

    expect(switchElapsed).toBeLessThan(scaledBudgetMs(3000, opsPerMs));
    expect(overBudget.length).toBeLessThanOrEqual(1);
    expect(maxTask).toBeLessThanOrEqual(maxLongTaskBudget);
    expect(metrics.dialogCls).toBeLessThanOrEqual(0.01);
    expect(metrics.swapAnimations).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('chief-streaming-text')).toContainText('流式回复片段');
  });

  test('T3.2 machine_presence SSE bursts on Settings 模型 tab respect facets and avoid refetch storm', async ({
    page,
  }) => {
    const mock = await createSettingsMock(page, { bootstrap: true });

    await page.goto('/app/settings/routing');
    await mock.waitStreamsReady(false);
    await expect(
      settingsDialog(page).locator(
        '[data-testid="provider-instance"][data-instance-id="provider:prov-a"]',
      ),
    ).toBeVisible({ timeout: 15_000 });
    await delayMs(200);

    mock.resetCounts();

    for (let i = 0; i < 5; i += 1) {
      await mock.emitTeam({
        type: 'machine_presence',
        machineId: READY_MACHINE.id,
        online: true,
        facets: ['strain'],
      });
      await delayMs(40);
    }
    await delayMs(300);

    expect(mock.counts.get('/api/teams/t1/machines') ?? 0).toBeGreaterThanOrEqual(1);
    expect(mock.counts.get('/api/teams/t1/machines/server/accounts') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/model-sources') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/model-routing') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/chief') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/chief/threads') ?? 0).toBe(0);

    mock.resetCounts();
    await mock.emitTeam({
      type: 'machine_presence',
      machineId: READY_MACHINE.id,
      online: true,
      facets: ['accounts'],
    });
    await delayMs(300);

    const accountsOrRouting =
      (mock.counts.get('/api/teams/t1/machines/server/accounts') ?? 0) +
      (mock.counts.get('/api/teams/t1/model-routing') ?? 0);
    expect(accountsOrRouting).toBeGreaterThanOrEqual(1);
    expect(mock.counts.get('/api/teams/t1/chief') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/chief/threads') ?? 0).toBe(0);
  });

  test('T3.3 full 8-tab Settings tour across desktop and mobile has zero overflow, zero errors, zero reloads, and zero opacity-0 swap flashes', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await createSettingsMock(page, { bootstrap: true });

    await page.setViewportSize({ width: 1440, height: 732 });
    await page.goto('/app');
    await expect(page.getByTestId('sidebar-settings')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('sidebar-settings').click();
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await installSettingsPanelWatch(page);

    for (const slug of [...SETTINGS_SECTIONS, 'account']) {
      await settingsNavItem(page, slug).click();
      await expect(settingsNavItem(page, slug)).toHaveAttribute('aria-current', 'page');
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `desktop overflow on ${slug}`).toBeLessThanOrEqual(1);
    }

    const desktopFlashes = await page.evaluate(() =>
      (window.__perfPanelAnimStarts ?? []).filter(
        (entry) =>
          entry.name === 'panel-tab-swap' ||
          entry.name === 'settings-pane-swap' ||
          entry.opacity === '0',
      ),
    );
    expect(desktopFlashes).toEqual([]);

    const navCountDesktop = await page.evaluate(
      () => performance.getEntriesByType('navigation').length,
    );
    expect(navCountDesktop).toBe(1);

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/app$/);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/app/settings/account');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(dialog.getByTestId('settings-tabs')).toBeVisible({ timeout: 15_000 });

    for (const slug of SETTINGS_SECTIONS) {
      await settingsNavItem(page, slug).click();
      await expect(settingsNavItem(page, slug)).toHaveAttribute('aria-current', 'page');
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `mobile overflow on ${slug}`).toBeLessThanOrEqual(1);
    }

    await dialog.getByRole('button', { name: '关闭设置' }).click();
    await expect(dialog).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});

test.describe('Tier 4: Settings realistic end-to-end user journeys', () => {
  test('T4.1 owner workspace flow: 我 popover, ControlOrMeta+, slow 模型 providers, 远程访问, 聊天应用, 账号 theme + hidden poll pause, single goBack', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await installHistorySpy(page);
    await installPerfObservers(page);
    await installControllableDesktopHostStub(page);
    await page.addInitScript(() => {
      localStorage.setItem('cairn.settings-section', 'routing');
    });

    const mock = await createSettingsMock(page, {
      bootstrap: true,
      delays: {
        '/api/teams/t1/machines/server/accounts': 2000,
        '/api/remote/routes': 40,
        '/api/remote/devices': 600,
        '/api/remote/sign-in-password': 1200,
      },
    });

    await page.goto('/app');
    const accountTrigger = page.getByTestId('sidebar-account');
    await expect(accountTrigger).toBeVisible({ timeout: 15_000 });
    await accountTrigger.hover();
    await delayMs(200);
    await expect
      .poll(() => page.evaluate(() => window.__perfHostStatusPending ?? 0))
      .toBe(0);
    await page.evaluate(() => {
      window.__armHostStatusClickGate?.();
    });

    await accountTrigger.click();
    const popover = page.getByTestId('sidebar-account-popover');
    await expect(popover).toBeVisible();
    const popBox0 = await popover.boundingBox();
    expect(popBox0).not.toBeNull();
    await page.evaluate(() => {
      window.__releaseHostStatusClickGate?.();
    });
    await expect(popover.getByTestId('account-host-change')).toBeVisible({ timeout: 5000 });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const popBox1 = await popover.boundingBox();
    expect(popBox1).not.toBeNull();
    expect(Math.abs((popBox1?.y ?? 0) - (popBox0?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((popBox1?.height ?? 0) - (popBox0?.height ?? 0))).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
    await expect(popover).toHaveCount(0);

    await page.evaluate(() => {
      window.__perfHistoryOps = [];
    });
    await page.keyboard.press('ControlOrMeta+,');
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/app\/settings\/routing/);

    const openOps = await page.evaluate(() => window.__perfHistoryOps ?? []);
    expect(openOps.filter((op) => op.pathname === '/app/settings')).toEqual([]);

    await expect(
      dialog.locator('[data-testid="provider-instance"][data-instance-id="provider:prov-a"]'),
    ).toBeVisible({ timeout: 1200 });

    const idxBeforeProviders = await readHistoryIdx(page);
    for (const id of ['prov-a', 'prov-b', 'prov-c']) {
      await dialog
        .locator(`[data-testid="provider-instance"][data-instance-id="provider:${id}"]`)
        .locator('button')
        .first()
        .click();
    }
    expect(await readHistoryIdx(page)).toBe(idxBeforeProviders);

    await installSettingsPanelWatch(page);

    await settingsNavItem(page, 'remote').click();
    await expect(dialog.getByTestId('remote-routes-section')).toBeVisible();
    const routesBox0 = await dialog.getByTestId('remote-routes-section').boundingBox();
    await expect(dialog.getByTestId('sign-in-password-row')).toBeVisible();
    await expect(dialog.getByTestId('remote-devices-section')).toBeVisible();
    const routesBox1 = await dialog.getByTestId('remote-routes-section').boundingBox();
    expect(Math.round((routesBox1?.y ?? 0) - (routesBox0?.y ?? 0))).toBe(0);

    await settingsNavItem(page, 'im').click();
    await expect(dialog.getByTestId('im-platforms')).toBeVisible();

    await settingsNavItem(page, 'account').click();
    await expect(dialog.getByTestId('account-appearance')).toBeVisible();
    await dialog.getByRole('radio', { name: '浅色' }).click();
    await dialog.getByRole('radio', { name: '深色' }).click();

    const hiddenBefore = {
      devices: mock.counts.get('/api/remote/devices') ?? 0,
      pairing: mock.counts.get('/api/remote/pairing') ?? 0,
      imConn: mock.counts.get('/api/teams/t1/im/connections') ?? 0,
    };
    await delayMs(5_500);
    expect(mock.counts.get('/api/remote/devices') ?? 0).toBe(hiddenBefore.devices);
    expect(mock.counts.get('/api/remote/pairing') ?? 0).toBe(hiddenBefore.pairing);
    expect(mock.counts.get('/api/teams/t1/im/connections') ?? 0).toBe(hiddenBefore.imConn);

    const panelState = await page.evaluate(() => ({
      order: [...document.querySelectorAll('[data-testid="settings-body"] [data-settings-panel]')].map(
        (el) => el.getAttribute('data-settings-panel') ?? '',
      ),
      flashes: (window.__perfPanelAnimStarts ?? []).filter(
        (entry) =>
          entry.name === 'panel-tab-swap' ||
          entry.name === 'settings-pane-swap' ||
          entry.opacity === '0',
      ),
    }));
    expect(panelState.order).toEqual(['routing', 'remote', 'im', 'account']);
    expect(panelState.flashes).toEqual([]);

    await page.goBack();
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/app$/);
    expect(pageErrors).toEqual([]);
  });

  test('T4.2 mid-chat Settings reconfiguration under active streaming, machine_presence ticks, query cache persistence, and reload hydration', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await installPerfObservers(page);
    await page.addInitScript(() => {
      if (localStorage.getItem('cairn.settings-section') === null) {
        localStorage.setItem('cairn.settings-section', 'routing');
      }
    });
    const messages: Row[] = [
      ...HISTORY,
      { id: 'm-extra', role: 'user', content: '正在处理配置调整', createdAt: 30 },
    ];
    const mock = await createSettingsMock(page, {
      bootstrap: true,
      activeRun: { phase: 'chief' },
      state: { threads: [THREAD], messages },
    });

    await page.goto('/app');
    await expect(page.getByTestId('drawer-toggle')).toBeVisible({ timeout: 15_000 });
    await mock.waitStreamsReady(true);
    const opsPerMs = await measureScriptThroughput(page);

    await page.getByTestId('drawer-toggle').click();
    await page.getByTestId('drawer-tab-advanced').click();
    await page.getByTestId('advanced-row-settings').click();

    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/app\/settings\/routing/);
    await installSettingsPanelWatch(page);

    await page.evaluate(() => {
      window.__perfLongTasks = [];
      window.__perfShifts = [];
    });
    mock.resetCounts();

    for (let i = 1; i <= 24; i += 1) {
      await mock.emitConversation({ type: 'text_delta', text: `配置期间输出${i} ` });
      if (i % 6 === 0) {
        await mock.emitTeam({
          type: 'machine_presence',
          machineId: READY_MACHINE.id,
          online: true,
          facets: ['strain'],
        });
      }
      await delayMs(25);
    }

    await dialog.getByTestId('routing-tab-routing').click();
    await expect(dialog.getByTestId('routing-section')).toBeVisible();

    expect(mock.counts.get('/api/teams/t1/chief') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/chief/threads') ?? 0).toBeLessThanOrEqual(1);

    const maxTask = await page.evaluate(() =>
      (window.__perfLongTasks ?? []).reduce((m, t) => Math.max(m, t.duration), 0),
    );
    expect(maxTask).toBeLessThanOrEqual(scaledBudgetMs(100, opsPerMs));

    const flashes = await page.evaluate(() =>
      (window.__perfPanelAnimStarts ?? []).filter(
        (entry) =>
          entry.name === 'panel-tab-swap' ||
          entry.name === 'settings-pane-swap' ||
          entry.opacity === '0',
      ),
    );
    expect(flashes).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('chief-streaming-text')).toContainText('配置期间输出');

    await expect
      .poll(() =>
        page.evaluate(() => {
          const raw = localStorage.getItem('cairn.query-cache.v1');
          return raw !== null && raw.length > 20;
        }),
      )
      .toBe(true);

    await page.reload();
    await expect(page.getByTestId('sidebar-settings')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('正在连接…')).toHaveCount(0);

    await page.getByTestId('sidebar-settings').click();
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/app\/settings\/routing/);
    expect(pageErrors).toEqual([]);
  });
});
