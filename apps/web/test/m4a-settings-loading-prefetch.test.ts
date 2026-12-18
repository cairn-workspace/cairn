import { toMachineView } from '../src/api/machine-view.js';
import type { MachineRecord, ProviderRecord } from '@cairn/shared';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, createElement, type ReactNode, StrictMode, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type ModelControl,
  useModelCatalog,
  useThreadModelControl,
} from '../src/api/conversation-model.js';
import { LiveDataContext } from '../src/api/provider.js';
import { type AccountHosts, useAccountHosts } from '../src/api/runner-accounts.js';
import {
  remoteRoutesQuery,
  serverAccountsQuery,
  SETTINGS_STALE_MS,
} from '../src/api/settings-queries.js';
import { useFirstRunSetup } from '../src/board/first-run-state.js';
import { useMentionGroups } from '../src/chief/chief-conversation.js';
import { useComposerModel } from '../src/chief/composer-model-chip.js';
import { openAccountDialog } from '../src/components/accounts/account-actions.js';
import { AccountDialogsHost } from '../src/components/accounts/account-dialogs.js';
import { PlaceMenu, usePlacesNeedYou } from '../src/components/accounts/place-menu.js';
import { useTaskAccount } from '../src/components/accounts/task-account.js';
import { retryableLazy } from '../src/components/subtree-error-boundary.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  prefetchSettingsSection,
  prefetchSettingsShell,
  scheduleIdlePrefetch,
} from '../src/lib/route-prefetch.js';
import { EmbeddedShell } from '../src/pages/shell.js';
import { ProvidersSection } from '../src/resources/providers-page.js';
import { shouldCheckSkillUpdates, SkillsPage } from '../src/resources/skills-page.js';
import { SETTINGS_SECTION_STORAGE_KEY } from '../src/settings/settings-href.js';
import { installPresenceDom } from './presence-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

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

function makeClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
}

function wrapLive(client: QueryClient, teamId: string, child: ReactNode): ReactNode {
  return createElement(I18nProvider, {
    initialLocale: 'zh',
    children: createElement(QueryClientProvider, {
      client,
      children: createElement(LiveDataContext.Provider, {
        value: {
          live: true,
          teamId,
          userName: 'Owner',
          user: { displayName: 'Owner', avatarUrl: null },
          instanceQuery: undefined,
        },
        children: createElement(MemoryRouter, {
          initialEntries: ['/app'],
          children: createElement(TooltipProvider, null, child),
        }),
      }),
    }),
  });
}

function mountLive(client: QueryClient, teamId: string, child: ReactNode): void {
  const { host } = installPresenceDom({ localStorage: createMemoryStorage() });
  const root = createRoot(host as HTMLElement);
  roots.push(root);
  act(() => {
    root.render(wrapLive(client, teamId, child));
  });
}

function makeRunnerMachine(id: string): MachineRecord {
  return {
    id,
    teamId: 'team-1',
    name: 'MacBook Pro',
    hostname: 'macbook.local',
    kind: 'local',
    online: true,
    lastSeenAt: 1_760_000_000_000,
    latestCliVersion: null,
    enabledRuntimes: ['claude-code'],
    capabilities: {
      mcpServers: [],
      skills: [],
      accounts: {
        claude: {
          activeAccountId: 'acc-1',
          accounts: [
            {
              id: 'acc-1',
              label: 'Work',
              identity: 'work@example.com',
              plan: 'max',
              state: 'signed-in',
              paused: false,
            },
          ],
        },
      },
    },
  };
}

afterEach(async () => {
  openAccountDialog(null);
  await act(async () => {
    while (roots.length > 0) roots.pop()?.unmount();
  });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('M4a F17: non-blocking ProvidersSection and zero /app home server/accounts fetches', () => {
  test('ProvidersSection renders cached providers immediately while server-accounts is still pending', () => {
    const teamId = 'team-cached';
    const client = makeClient();
    const record: ProviderRecord = {
      kind: 'custom',
      providerId: 'anthropic',
      id: 'prov-a',
      label: 'Anthropic Direct',
      baseUrl: 'https://api.anthropic.com',
      api: 'anthropic-messages',
      authHeader: true,
      compat: {},
      models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
      configurationFingerprint: 'a'.repeat(32),
      createdBy: 'owner',
      createdAt: 1_760_000_000_000,
      updatedAt: 1_760_000_000_000,
    };
    client.setQueryData(['machines', teamId], []);
    client.setQueryData(['model-sources', teamId], { sources: [] });
    client.setQueryData(['providers', teamId], { providers: [record], presets: [], order: null });

    const html = renderToStaticMarkup(wrapLive(client, teamId, createElement(ProvidersSection)));
    expect(html).toContain('data-instance-id="provider:prov-a"');
    expect(html).toContain('Anthropic Direct');
    expect(html).not.toContain('data-testid="query-loading"');
    expect(html).not.toContain('data-testid="query-error"');
  });

  test('useAccountHosts({ includeServer: false }), usePlacesNeedYou, PlaceMenu, AccountDialogsHost(null), and useTaskAccount(null) fire zero server/accounts requests', async () => {
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        return Response.json({ accounts: null });
      }),
    );

    const teamId = 'team-home';
    const client = makeClient();
    const runner = makeRunnerMachine('runner-1');
    client.setQueryData(['machines', teamId], [runner]);
    client.setQueryData(['instance'], { instance: { id: teamId }, singleUser: true });

    const captured: { runnerOnly: AccountHosts | null; placesNeedYou: boolean | null } = {
      runnerOnly: null,
      placesNeedYou: null,
    };

    function HomeProbes() {
      captured.runnerOnly = useAccountHosts({ includeServer: false });
      captured.placesNeedYou = usePlacesNeedYou();
      useTaskAccount(null, null);
      return createElement(AccountDialogsHost);
    }

    mountLive(client, teamId, createElement(HomeProbes));
    await act(async () => {
      await Promise.resolve();
    });

    const placeMenuHtml = renderToStaticMarkup(
      wrapLive(
        client,
        teamId,
        createElement(PlaceMenu, {
          machines: [toMachineView(runner)],
          search: '',
          trigger: createElement('button', { type: 'button' }, 'Places'),
        }),
      ),
    );
    expect(placeMenuHtml).toContain('Places');
    expect(captured.runnerOnly?.hosts.map((host) => host.id)).toEqual(['runner-1']);
    expect(captured.runnerOnly?.query.isPending).toBe(false);
    expect(captured.placesNeedYou).toBe(false);
    expect(requested.filter((url) => url.includes('/machines/server/accounts'))).toEqual([]);

    function SettingsHostProbe() {
      useAccountHosts();
      return null;
    }

    mountLive(client, teamId, createElement(SettingsHostProbe));
    await vi.waitFor(() => {
      expect(requested).toContain(`/api/teams/${teamId}/machines/server/accounts`);
    });
    expect(serverAccountsQuery(teamId).staleTime).toBe(SETTINGS_STALE_MS);
  });
});

describe('M4a F18: targeted Settings prefetch, per-section queries, and skills throttling', () => {
  test('prefetchSettingsShell warms only stored section and never blasts other 7 sections', async () => {
    const storage = createMemoryStorage();
    storage.setItem(SETTINGS_SECTION_STORAGE_KEY, 'account');
    vi.stubGlobal('window', {
      localStorage: storage,
      location: { href: 'http://localhost/app' },
    });
    vi.stubGlobal('localStorage', storage);

    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        return Response.json({});
      }),
    );

    const qc = makeClient();
    prefetchSettingsShell(qc, 'team-1');
    await vi.waitFor(() => {
      expect(requested).toContain('/api/server/version');
      expect(requested).toContain('/api/user/me');
    });

    for (const forbidden of [
      '/routing-settings',
      '/model-sources',
      '/providers',
      '/model-routing',
      '/top-models',
      '/machines/server/accounts',
      '/machines',
      '/api/skills',
      '/archived-skills',
      '/mcp-servers',
      '/mcp-connectors',
      '/secrets',
      '/remote/routes',
      '/im/connections',
    ]) {
      expect(requested.some((url) => url.includes(forbidden)), forbidden).toBe(false);
    }
  });

  test('prefetchSettingsSection warms exact queries per section across all 8 sections and never prefetches archived-skills', async () => {
    const requested: string[] = [];
    vi.stubGlobal('window', {
      localStorage: createMemoryStorage(),
      location: { href: 'http://localhost/app' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url === '/data/composio/toolkits.json') return Response.json({ toolkits: [] });
        return Response.json({});
      }),
    );

    const runSection = async (section: string, expected: string[]) => {
      requested.length = 0;
      const qc = makeClient();
      prefetchSettingsSection(section, qc, 'team-1');
      await vi.waitFor(() => {
        for (const pattern of expected) {
          expect(requested.some((url) => url.includes(pattern)), `${section}:${pattern}`).toBe(
            true,
          );
        }
      });
      return [...requested];
    };

    await runSection('account', ['/api/user/me', '/api/server/version']);
    await runSection('routing', [
      '/api/teams/team-1/routing-settings',
      '/api/teams/team-1/model-sources',
      '/api/teams/team-1/providers',
      '/api/teams/team-1/model-routing',
      '/api/teams/team-1/top-models',
      '/api/teams/team-1/machines/server/accounts',
    ]);
    await runSection('machines', ['/api/teams/team-1/machines', '/api/server/version']);

    const skillsUrls = await runSection('skills', ['/api/skills?teamId=team-1']);
    expect(skillsUrls.some((url) => url.includes('archived-skills'))).toBe(false);

    await runSection('mcp', [
      '/api/teams/team-1/mcp-servers',
      '/api/teams/team-1/mcp-connectors',
      '/api/teams/team-1/mcp-connectors/github',
      '/api/teams/team-1/mcp-connectors/composio',
      '/data/composio/toolkits.json',
    ]);
    await runSection('secrets', ['/api/teams/team-1/secrets']);
    await runSection('remote', [
      '/api/remote/routes',
      '/api/remote/devices',
      '/api/remote/pairing',
      '/api/remote/sign-in-password',
      '/api/auth/clerk/config',
    ]);
    await runSection('im', [
      '/api/teams/team-1/im/connections',
      '/api/teams/team-1/im/pairing-requests',
    ]);
  });

  test('scheduleIdlePrefetch forwards qc and teamId to stored section queries', async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    storage.setItem(SETTINGS_SECTION_STORAGE_KEY, 'secrets');
    const idleQueue: Array<() => void> = [];
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('window', {
      localStorage: storage,
      location: { href: 'http://localhost/app' },
      requestIdleCallback: (cb: () => void) => {
        idleQueue.push(cb);
        return idleQueue.length;
      },
      cancelIdleCallback: () => {},
    });

    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        requested.push(String(input));
        return Response.json({});
      }),
    );

    const qc = makeClient();
    const cancel = scheduleIdlePrefetch(qc, 'team-idle');
    vi.advanceTimersByTime(400);
    idleQueue.shift()?.();
    vi.advanceTimersByTime(48);
    idleQueue.shift()?.();
    cancel();

    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(requested).toContain('/api/teams/team-idle/secrets');
    });
  });

  test('shouldCheckSkillUpdates throttles per team within 5 minutes and re-allows after TTL', () => {
    const seen = new Map<string, number>();
    const t0 = 1_760_000_000_000;

    expect(shouldCheckSkillUpdates('team-a', t0, seen)).toBe(true);
    expect(shouldCheckSkillUpdates('team-a', t0 + 1_000, seen)).toBe(false);
    expect(shouldCheckSkillUpdates('team-a', t0 + 5 * 60_000 - 1, seen)).toBe(false);
    expect(shouldCheckSkillUpdates('team-b', t0 + 1_000, seen)).toBe(true);
    expect(shouldCheckSkillUpdates('team-b', t0 + 2_000, seen)).toBe(false);
    expect(shouldCheckSkillUpdates('team-a', t0 + 5 * 60_000, seen)).toBe(true);
    expect(shouldCheckSkillUpdates('team-a', t0 + 5 * 60_000 + 100, seen)).toBe(false);
  });

  test('retryableLazy exposes preload() that pre-resolves the wrapper and recovers from failed load', async () => {
    let attempts = 0;
    const Demo = () => createElement('span', null, 'loaded');
    const LazyDemo = retryableLazy(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('offline');
      return { default: Demo };
    });

    await expect(LazyDemo.preload()).rejects.toThrow('offline');
    const mod = await LazyDemo.preload();
    expect(mod.default).toBe(Demo);
    const cached = await LazyDemo.preload();
    expect(cached.default).toBe(Demo);
    expect(attempts).toBe(2);
  });
});

interface InteractiveEvent {
  type: string;
  target: InteractiveEl;
  currentTarget: InteractiveEl;
  bubbles: boolean;
  cancelable: boolean;
  button: number;
  buttons: number;
  detail: number;
  timeStamp: number;
  defaultPrevented: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

class InteractiveTextNode {
  nodeType = 3;
  parentNode: InteractiveEl | null = null;
  ownerDocument: InteractiveDoc | null = null;
  childNodes: never[] = [];
  constructor(public data: string) {}
  get nodeValue() {
    return this.data;
  }
  get textContent() {
    return this.data;
  }
  set textContent(value: string) {
    this.data = value;
  }
}

class InteractiveEl {
  nodeType = 1;
  childNodes: Array<InteractiveEl | InteractiveTextNode> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: InteractiveEvent) => void>>();
  style: Record<string, string> = {};
  parentNode: InteractiveEl | null = null;
  ownerDocument: InteractiveDoc | null = null;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  disabled = false;
  inert = false;
  outerHTML = '';
  constructor(readonly tagName: string) {}
  get nodeName() {
    return this.tagName;
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, String(value));
  }
  getAttribute(key: string) {
    return this.attributes.get(key) ?? null;
  }
  removeAttribute(key: string) {
    this.attributes.delete(key);
  }
  hasAttribute(key: string) {
    return this.attributes.has(key);
  }
  closest(selector: string): InteractiveEl | null {
    if (selector !== '[contenteditable]') return null;
    let current: InteractiveEl | null = this;
    while (current !== null && current.nodeType === 1) {
      if (current.hasAttribute('contenteditable')) return current;
      current = current.parentNode;
    }
    return null;
  }
  get className() {
    return this.getAttribute('class') ?? '';
  }
  set className(value: string) {
    this.setAttribute('class', value);
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value && this.ownerDocument !== null) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }
  get firstChild(): InteractiveEl | InteractiveTextNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): InteractiveEl | InteractiveTextNode | null {
    const siblings = this.parentNode?.childNodes;
    if (siblings === undefined) return null;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  appendChild<T extends InteractiveEl | InteractiveTextNode>(node: T): T {
    return this.insertBefore(node, null);
  }
  insertBefore<T extends InteractiveEl | InteractiveTextNode>(
    node: T,
    ref: InteractiveEl | InteractiveTextNode | null,
  ): T {
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    const index = ref === null ? -1 : this.childNodes.indexOf(ref);
    if (index === -1) this.childNodes.push(node);
    else this.childNodes.splice(index, 0, node);
    return node;
  }
  removeChild<T extends InteractiveEl | InteractiveTextNode>(node: T): T {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }
  addEventListener(type: string, fn: (event: InteractiveEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (event: InteractiveEvent) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((item) => item !== fn),
    );
  }
  dispatch(type: string, target: InteractiveEl = this) {
    const event: InteractiveEvent = {
      type,
      target,
      currentTarget: this,
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 0,
      detail: 1,
      timeStamp: 0,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
}

class InteractiveDoc extends InteractiveEl {
  documentElement: InteractiveEl;
  body: InteractiveEl;
  defaultView: Record<string, unknown> | null = null;
  activeElement: InteractiveEl | null = null;
  visibilityState = 'visible';
  constructor() {
    super('#document');
    this.nodeType = 9;
    this.documentElement = this.createElement('html');
    this.body = this.createElement('body');
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  hasFocus() {
    return true;
  }
  createElement(tag: string) {
    const el = new InteractiveEl(tag.toUpperCase());
    el.ownerDocument = this;
    return el;
  }
  createElementNS(_ns: string, tag: string) {
    return this.createElement(tag);
  }
  createTextNode(text: string) {
    const node = new InteractiveTextNode(text);
    node.ownerDocument = this;
    return node;
  }
}

function installInteractiveDom(pathname = '/app'): {
  host: InteractiveEl;
  win: Record<string, unknown>;
} {
  const doc = new InteractiveDoc();
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const storage = createMemoryStorage();
  const winListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let historyState: unknown = null;
  const locationObj = {
    pathname,
    search: '',
    hash: '',
    origin: 'http://localhost',
    href: `http://localhost${pathname}`,
    assign: () => {},
    replace: () => {},
    reload: () => {},
  };
  const NodeCtor = class Node {};
  const HTMLIFrameElementCtor = class HTMLIFrameElement {};
  const SVGElementCtor = class SVGElement {};
  const win: Record<string, unknown> = {
    document: doc,
    location: locationObj,
    localStorage: storage,
    HTMLElement: InteractiveEl,
    Element: InteractiveEl,
    Node: NodeCtor,
    Text: InteractiveTextNode,
    HTMLIFrameElement: HTMLIFrameElementCtor,
    SVGElement: SVGElementCtor,
    history: {
      get state() {
        return historyState;
      },
      length: 1,
      pushState: (state: unknown, _title: string, url?: string | URL | null) => {
        historyState = state;
        if (typeof url === 'string') {
          const parsed = new URL(url, locationObj.origin);
          locationObj.pathname = parsed.pathname;
          locationObj.search = parsed.search;
          locationObj.hash = parsed.hash;
          locationObj.href = parsed.href;
        }
      },
      replaceState: (state: unknown, _title: string, url?: string | URL | null) => {
        historyState = state;
        if (typeof url === 'string') {
          const parsed = new URL(url, locationObj.origin);
          locationObj.pathname = parsed.pathname;
          locationObj.search = parsed.search;
          locationObj.hash = parsed.hash;
          locationObj.href = parsed.href;
        }
      },
      go: () => {},
      back: () => {},
      forward: () => {},
    },
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
    matchMedia: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
    addEventListener: (type: string, fn: (...args: unknown[]) => void) => {
      const set = winListeners.get(type) ?? new Set();
      set.add(fn);
      winListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: (...args: unknown[]) => void) => {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: { type: string }) => {
      for (const fn of [...(winListeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
  };
  doc.defaultView = win;
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('HTMLElement', InteractiveEl);
  vi.stubGlobal('Element', InteractiveEl);
  vi.stubGlobal('Node', NodeCtor);
  vi.stubGlobal('Text', InteractiveTextNode);
  vi.stubGlobal('HTMLIFrameElement', HTMLIFrameElementCtor);
  vi.stubGlobal('SVGElement', SVGElementCtor);
  vi.stubGlobal('navigator', { language: 'zh-CN', userAgent: '' });
  vi.stubGlobal('event', null);
  return { host, win };
}

function walkEls(node: InteractiveEl | InteractiveTextNode, acc: InteractiveEl[] = []): InteractiveEl[] {
  if (node instanceof InteractiveEl) {
    acc.push(node);
    for (const child of node.childNodes) walkEls(child, acc);
  }
  return acc;
}

function findByTestId(root: InteractiveEl, testId: string): InteractiveEl | undefined {
  return walkEls(root).find((node) => node.getAttribute('data-testid') === testId);
}

function mountRoot(host: unknown): Root {
  const root = createRoot(host as HTMLElement);
  roots.push(root);
  return root;
}

function clickEl(root: InteractiveEl, target: InteractiveEl): void {
  const delegate = walkEls(root).find((node) => node.listeners.has('click')) ?? root;
  act(() => {
    delegate.dispatch('click', target);
  });
}

describe('M4a Round 2 regressions: T2.1, T2.5, App bus lifecycle, clock skew, archived-skills error', () => {
  test('useFirstRunSetup({ onlyWhenEmpty: true }) waits for projects to resolve empty before firing detail queries', async () => {
    let resolveProjects!: (value: Response) => void;
    const projectsResponse = new Promise<Response>((resolve) => {
      resolveProjects = resolve;
    });
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.startsWith('/api/projects')) return projectsResponse;
        if (url.endsWith('/providers')) return Response.json({ providers: [], presets: [], order: null });
        if (url.endsWith('/model-routing')) return Response.json({ connections: [], rules: [] });
        if (url.endsWith('/routing-settings')) return Response.json({ rules: [] });
        if (url.endsWith('/model-sources')) return Response.json({ sources: [] });
        if (url.endsWith('/machines')) return Response.json([]);
        if (url.endsWith('/chief')) return Response.json({ agentActor: null });
        return Response.json({});
      }),
    );

    const teamId = 't-r2-empty';
    const client = makeClient();
    function FirstRunProbe() {
      useFirstRunSetup({ onlyWhenEmpty: true });
      return null;
    }

    const { host } = installInteractiveDom('/app');
    const root = mountRoot(host);
    act(() => {
      root.render(wrapLive(client, teamId, createElement(FirstRunProbe)));
    });
    await vi.waitFor(() => {
      expect(requested.some((url) => url.startsWith('/api/projects'))).toBe(true);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(requested.some((url) => url.includes('/routing-settings'))).toBe(false);
    expect(requested.some((url) => url.includes('/model-routing'))).toBe(false);
    expect(requested.some((url) => url.includes('/providers'))).toBe(false);
    expect(requested.some((url) => url.includes('/model-sources'))).toBe(false);

    await act(async () => {
      resolveProjects(Response.json([]));
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(requested.some((url) => url.includes('/routing-settings'))).toBe(true);
      expect(requested.some((url) => url.includes('/model-routing'))).toBe(true);
      expect(requested.some((url) => url.includes('/providers'))).toBe(true);
      expect(requested.some((url) => url.includes('/model-sources'))).toBe(true);
    });
  });

  test('failed prefetchSettingsSection evicts observer-less data-less error cache entry while preserving observed or cached queries', async () => {
    const requested: string[] = [];
    vi.stubGlobal('window', {
      localStorage: createMemoryStorage(),
      location: { href: 'http://localhost/app' },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url === '/api/remote/routes') return new Response('server error', { status: 500 });
        return Response.json({});
      }),
    );

    const qc = makeClient();
    prefetchSettingsSection('remote', qc);
    await vi.waitFor(() => {
      expect(requested).toContain('/api/remote/routes');
    });
    await vi.waitFor(() => {
      expect(qc.getQueryCache().find({ queryKey: ['remoteRoutes'], exact: true })).toBeUndefined();
    });

    const qcWithData = makeClient();
    qcWithData.setQueryData(['remoteRoutes'], { routes: [] }, { updatedAt: 0 });
    prefetchSettingsSection('remote', qcWithData);
    await vi.waitFor(() => {
      expect(requested.filter((url) => url === '/api/remote/routes').length).toBe(2);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const preserved = qcWithData.getQueryCache().find({ queryKey: ['remoteRoutes'], exact: true });
    expect(preserved?.state.data).toEqual({ routes: [] });

    const qcObserved = makeClient();
    const observer = new QueryObserver(qcObserved, { ...remoteRoutesQuery(), enabled: false });
    const unsubscribe = observer.subscribe(() => {});
    prefetchSettingsSection('remote', qcObserved);
    await vi.waitFor(() => {
      const entry = qcObserved.getQueryCache().find({ queryKey: ['remoteRoutes'], exact: true });
      expect(entry?.state.status).toBe('error');
    });
    unsubscribe();
  });

  test('shouldCheckSkillUpdates recovers immediately when wall clock jumps backward', () => {
    const seen = new Map<string, number>();
    const future = 1_760_003_600_000;

    expect(shouldCheckSkillUpdates('team-skew', future, seen)).toBe(true);
    const corrected = future - 3_600_000;
    expect(shouldCheckSkillUpdates('team-skew', corrected, seen)).toBe(true);
    expect(seen.get('team-skew')).toBe(corrected);
    expect(shouldCheckSkillUpdates('team-skew', corrected + 1_000, seen)).toBe(false);
    expect(shouldCheckSkillUpdates('team-skew', corrected + 5 * 60_000, seen)).toBe(true);
  });

  test('SkillsPage shows inline error and Retry inside archived Disclosure on HTTP 500 and recovers on Retry', async () => {
    let archivedCalls = 0;
    const teamId = 'team-archived-500';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/api/skills')) {
          return Response.json([
            { name: 'skill-alpha', description: 'Alpha skill', enabled: true, origin: 'managed' },
          ]);
        }
        if (url.endsWith('/skills/check-updates')) {
          return Response.json([]);
        }
        if (url.endsWith('/archived-skills')) {
          archivedCalls += 1;
          if (archivedCalls === 1) return new Response('boom', { status: 500 });
          return Response.json([
            {
              id: 'arch-1',
              name: 'legacy-skill',
              description: 'Archived desc',
              archivedAt: 1_760_000_000_000,
            },
          ]);
        }
        return Response.json({});
      }),
    );

    const { host } = installInteractiveDom('/app/settings/skills');
    const client = makeClient();
    const root = mountRoot(host);
    act(() => {
      root.render(
        wrapLive(
          client,
          teamId,
          createElement(
            EmbeddedShell.Provider,
            { value: { titleMetaSlot: null } },
            createElement(SkillsPage),
          ),
        ),
      );
    });

    await vi.waitFor(() => {
      expect(findByTestId(host, 'archived-skills-toggle')).toBeDefined();
    });
    expect(archivedCalls).toBe(0);
    const toggle = findByTestId(host, 'archived-skills-toggle');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent).toContain('已归档');

    if (toggle !== undefined) clickEl(host, toggle);

    await vi.waitFor(() => {
      expect(archivedCalls).toBe(1);
      const errEl = findByTestId(host, 'archived-skills-error');
      const retryEl = findByTestId(host, 'archived-skills-retry');
      expect(errEl).toBeDefined();
      expect(errEl?.textContent).toContain('技能未能加载');
      expect(retryEl).toBeDefined();
      expect(retryEl?.textContent).toContain('重试');
    });

    const toggleAfterError = findByTestId(host, 'archived-skills-toggle');
    expect(toggleAfterError?.getAttribute('aria-expanded')).toBe('true');

    const retryBtn = findByTestId(host, 'archived-skills-retry');
    if (retryBtn !== undefined) clickEl(host, retryBtn);

    await vi.waitFor(() => {
      expect(archivedCalls).toBe(2);
      expect(findByTestId(host, 'archived-skills-error')).toBeUndefined();
      const row = findByTestId(host, 'archived-skill-row');
      expect(row?.textContent).toContain('legacy-skill');
      expect(findByTestId(host, 'archived-skills-toggle')?.textContent).toContain('已归档（1）');
    });
  });

  test('useThreadModelControl and desktop useComposerModel skip /model-sources until a model picker surface is active', async () => {
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.includes('/chief')) return Response.json({ conversationModel: null });
        if (url.endsWith('/model-sources')) return Response.json({ sources: [] });
        if (url.endsWith('/top-models')) return Response.json({ models: [] });
        return Response.json({});
      }),
    );

    const teamId = 't-r2-catalog';
    const client = makeClient();
    const control: ModelControl = {
      model: {
        choice: null,
        next: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
        projectDefault: { provider: 'anthropic', modelId: 'claude-sonnet-4-6' },
        fromNextTurn: false,
        out: null,
      },
      noModel: false,
      choose: () => {},
    };

    function IdleDesktopHomeProbe() {
      useModelCatalog(false);
      useThreadModelControl('thread-1', false);
      useComposerModel(control, false);
      return null;
    }

    const { host } = installInteractiveDom('/app');
    const root = mountRoot(host);
    act(() => {
      root.render(wrapLive(client, teamId, createElement(IdleDesktopHomeProbe)));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(requested.some((url) => url.includes('/model-sources'))).toBe(false);
    expect(requested.some((url) => url.includes('/top-models'))).toBe(false);

    function ActiveMarkProbe() {
      useComposerModel(control, false, { mark: true });
      return null;
    }

    act(() => {
      root.render(wrapLive(client, teamId, createElement(ActiveMarkProbe)));
    });

    await vi.waitFor(() => {
      expect(requested.some((url) => url.includes('/model-sources'))).toBe(true);
      expect(requested.some((url) => url.includes('/top-models'))).toBe(true);
    });
  });

  test('useMentionGroups defers cold /api/skills until composer focusin or 1800ms idle while serving cached skills at t=0', async () => {
    vi.useFakeTimers();
    const requested: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(url);
        if (url.startsWith('/api/skills')) {
          return Response.json([
            { id: 'sk-1', name: 'deploy-helper', description: 'Deploy skill', enabled: true },
          ]);
        }
        return Response.json([]);
      }),
    );

    let capturedSkills: Array<{ id: string; label: string }> = [];
    function MentionProbe() {
      const groups = useMentionGroups();
      capturedSkills = groups.skill;
      return null;
    }

    const cachedClient = makeClient();
    cachedClient.setQueryData(
      ['skills', 't-cached'],
      [{ id: 'sk-boot', name: 'boot-skill', description: 'From bootstrap', enabled: true }],
    );
    const cachedDom = installInteractiveDom('/app');
    const cachedRoot = mountRoot(cachedDom.host);
    act(() => {
      cachedRoot.render(wrapLive(cachedClient, 't-cached', createElement(MentionProbe)));
    });
    expect(capturedSkills.map((s) => s.label)).toEqual(['boot-skill']);
    expect(requested.some((url) => url.startsWith('/api/skills'))).toBe(false);
    await act(async () => {
      cachedRoot.unmount();
    });
    roots.pop();

    requested.length = 0;
    const focusClient = makeClient();
    const focusDom = installInteractiveDom('/app');
    const focusRoot = mountRoot(focusDom.host);
    act(() => {
      focusRoot.render(wrapLive(focusClient, 't-focus', createElement(MentionProbe)));
    });
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(requested.some((url) => url.startsWith('/api/skills'))).toBe(false);

    const doc = focusDom.win.document as InteractiveDoc;
    const disabledHost = doc.createElement('div');
    disabledHost.setAttribute('contenteditable', 'false');
    act(() => {
      doc.dispatch('focusin', disabledHost);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(requested.some((url) => url.startsWith('/api/skills'))).toBe(false);

    const composer = doc.createElement('div');
    composer.setAttribute('contenteditable', 'plaintext-only');
    const nestedDisabled = doc.createElement('span');
    nestedDisabled.setAttribute('contenteditable', 'false');
    const nestedButton = doc.createElement('button');
    nestedDisabled.appendChild(nestedButton);
    composer.appendChild(nestedDisabled);
    const editableSpan = doc.createElement('span');
    composer.appendChild(editableSpan);
    doc.body.appendChild(composer);

    act(() => {
      doc.dispatch('focusin', nestedButton);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(requested.some((url) => url.startsWith('/api/skills'))).toBe(false);

    act(() => {
      doc.dispatch('focusin', editableSpan);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(requested.some((url) => url.startsWith('/api/skills'))).toBe(true);
    await act(async () => {
      focusRoot.unmount();
    });
    roots.pop();

    requested.length = 0;
    const activeClient = makeClient();
    const activeDom = installInteractiveDom('/app');
    const activeDoc = activeDom.win.document as InteractiveDoc;
    const activeComposer = activeDoc.createElement('div');
    activeComposer.setAttribute('contenteditable', 'plaintext-only');
    activeDoc.activeElement = activeComposer;
    const activeRoot = mountRoot(activeDom.host);
    act(() => {
      activeRoot.render(wrapLive(activeClient, 't-active', createElement(MentionProbe)));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(requested.some((url) => url.startsWith('/api/skills'))).toBe(true);
    await act(async () => {
      activeRoot.unmount();
    });
    roots.pop();

    requested.length = 0;
    const idleClient = makeClient();
    const idleDom = installInteractiveDom('/app');
    const idleRoot = mountRoot(idleDom.host);
    act(() => {
      idleRoot.render(wrapLive(idleClient, 't-idle', createElement(MentionProbe)));
    });
    await act(async () => {
      vi.advanceTimersByTime(1_799);
      await Promise.resolve();
    });
    expect(requested.some((url) => url.startsWith('/api/skills'))).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(requested.some((url) => url.startsWith('/api/skills'))).toBe(true);
  });

  test('App registers route-prefetch-bus handlers before pre-resolved ChiefRoot useEffect and disposes cleanly on unmount', async () => {
    vi.resetModules();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({})),
    );
    const { host } = installInteractiveDom('/app');
    const order: string[] = [];
    const stopInner = vi.fn();
    const warmupSpy = vi.fn(() => {
      order.push('route-prefetch:scheduleWorkbenchChunkWarmup');
      return stopInner;
    });
    const prefetchSettingsShellSpy = vi.fn();
    let chiefLoaded = false;

    try {
      vi.doMock('../src/api/provider.js', () => ({
        ApiProvider: ({ children }: { children: ReactNode }) => children,
        LiveDataBridge: () => createElement(Outlet),
      }));
      vi.doMock('../src/routes/board-page.js', () => ({
        BoardPage: () => createElement('div', null, 'board'),
      }));
      vi.doMock('../src/overlay/token-gate.js', () => ({
        TokenGate: () => null,
      }));
      vi.doMock('../src/overlay/im-pairing-request-banner.js', () => ({
        ImPairingRequestBanner: () => null,
      }));
      vi.doMock('../src/components/panel-aware-toaster.js', () => ({
        PanelAwareToaster: () => null,
      }));
      vi.doMock('../src/pwa/register.js', () => ({
        startPwaBridge: () => () => {},
      }));
      vi.doMock('../src/lib/route-prefetch.js', () => ({
        prefetchSettingsShell: prefetchSettingsShellSpy,
        prefetchNewProjectRoute: vi.fn(),
        prefetchProjectChannel: vi.fn(),
        prefetchProjectSettingsRoute: vi.fn(),
        prefetchRunTraceRoute: vi.fn(),
        scheduleWorkbenchChunkWarmup: warmupSpy,
        scheduleIdlePrefetch: vi.fn(() => () => {}),
      }));
      const bus = await import('../src/lib/route-prefetch-bus.js');
      vi.doMock('../src/chief/chief-root.js', () => {
        chiefLoaded = true;
        return {
          ChiefRoot: function PreResolvedChiefRoot() {
            useEffect(() => {
              order.push('ChiefRoot.useEffect:scheduleWorkbenchChunkWarmup');
              return bus.scheduleWorkbenchChunkWarmup();
            }, []);
            return createElement('div', { 'data-testid': 'chief-ready' }, 'chief');
          },
        };
      });

      const appMod = await import('../src/App.js');
      await vi.waitFor(() => {
        expect(chiefLoaded).toBe(true);
      });
      await new Promise((resolve) => setImmediate(resolve));

      vi.useFakeTimers();
      const root = mountRoot(host);
      act(() => {
        root.render(createElement(appMod.App));
      });

      expect(order).toContain('ChiefRoot.useEffect:scheduleWorkbenchChunkWarmup');
      expect(host.textContent).toContain('chief');

      await act(async () => {
        vi.advanceTimersByTime(1_800);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(warmupSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.unmount();
      });
      roots.pop();
      expect(stopInner).toHaveBeenCalledTimes(1);

      bus.prefetchSettingsShell(makeClient(), 'team-after-unmount');
      bus.scheduleWorkbenchChunkWarmup();
      await act(async () => {
        vi.advanceTimersByTime(1_800);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(prefetchSettingsShellSpy).toHaveBeenCalledTimes(0);
      expect(warmupSpy).toHaveBeenCalledTimes(1);

      const customSpy = vi.fn();
      bus.registerRoutePrefetchHandlers({
        prefetchSettingsShell: customSpy,
        prefetchNewProjectRoute: () => {},
        prefetchProjectChannel: () => {},
        prefetchProjectSettingsRoute: () => {},
        prefetchRunTraceRoute: () => {},
        scheduleWorkbenchChunkWarmup: () => () => {},
      });
      bus.resetRoutePrefetchHandlers();
      bus.prefetchSettingsShell(makeClient(), 'team-after-reset');
      expect(customSpy).toHaveBeenCalledTimes(0);

      const strictHost = installInteractiveDom('/app').host;
      const strictRoot = mountRoot(strictHost);
      act(() => {
        strictRoot.render(createElement(StrictMode, null, createElement(appMod.App)));
      });
      await act(async () => {
        vi.advanceTimersByTime(1_800);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(warmupSpy).toHaveBeenCalledTimes(2);
      await act(async () => {
        strictRoot.unmount();
      });
      roots.pop();

      vi.useRealTimers();
      vi.resetModules();
      const inflightGate: { release: (() => void) | null } = { release: null };
      const inflightSpy = vi.fn();
      vi.doMock('../src/api/provider.js', () => ({
        ApiProvider: ({ children }: { children: ReactNode }) => children,
        LiveDataBridge: () => createElement(Outlet),
      }));
      vi.doMock('../src/routes/board-page.js', () => ({
        BoardPage: () => createElement('div', null, 'board'),
      }));
      vi.doMock('../src/overlay/token-gate.js', () => ({
        TokenGate: () => null,
      }));
      vi.doMock('../src/overlay/im-pairing-request-banner.js', () => ({
        ImPairingRequestBanner: () => null,
      }));
      vi.doMock('../src/components/panel-aware-toaster.js', () => ({
        PanelAwareToaster: () => null,
      }));
      vi.doMock('../src/pwa/register.js', () => ({
        startPwaBridge: () => () => {},
      }));
      vi.doMock('../src/chief/chief-root.js', () => ({
        ChiefRoot: () => createElement('div', null, 'chief'),
      }));
      vi.doMock('../src/lib/route-prefetch.js', async () => {
        await new Promise<void>((resolve) => {
          inflightGate.release = resolve;
        });
        return {
          prefetchSettingsShell: inflightSpy,
          prefetchNewProjectRoute: vi.fn(),
          prefetchProjectChannel: vi.fn(),
          prefetchProjectSettingsRoute: vi.fn(),
          prefetchRunTraceRoute: vi.fn(),
          scheduleWorkbenchChunkWarmup: vi.fn(() => () => {}),
          scheduleIdlePrefetch: vi.fn(() => () => {}),
        };
      });

      const inflightHost = installInteractiveDom('/app').host;
      const busInflight = await import('../src/lib/route-prefetch-bus.js');
      const appInflight = await import('../src/App.js');
      await new Promise((resolve) => setImmediate(resolve));
      const inflightRoot = mountRoot(inflightHost);
      act(() => {
        inflightRoot.render(createElement(appInflight.App));
      });
      busInflight.prefetchSettingsShell(makeClient(), 'team-inflight');
      await act(async () => {
        inflightRoot.unmount();
      });
      roots.pop();
      inflightGate.release?.();
      await new Promise((resolve) => setImmediate(resolve));
      expect(inflightSpy).toHaveBeenCalledTimes(0);
    } finally {
      vi.doUnmock('../src/api/provider.js');
      vi.doUnmock('../src/routes/board-page.js');
      vi.doUnmock('../src/overlay/token-gate.js');
      vi.doUnmock('../src/overlay/im-pairing-request-banner.js');
      vi.doUnmock('../src/components/panel-aware-toaster.js');
      vi.doUnmock('../src/pwa/register.js');
      vi.doUnmock('../src/lib/route-prefetch.js');
      vi.doUnmock('../src/chief/chief-root.js');
      vi.resetModules();
    }
  });
});
