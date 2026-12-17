import { expect, type Page, type Route, test } from '@playwright/test';
import {
  AGENT,
  HISTORY,
  type MockState,
  mockLive,
  PROJECT,
  READY_MACHINE,
  READY_PROVIDER,
  type Row,
  TASK,
  TEAM,
  THREAD,
  USER,
} from './chief-home-mock.js';
import { remounts, watchRemounts } from './live-stability.js';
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

interface LayoutShiftLike extends PerformanceEntry {
  value: number;
  hadRecentInput: boolean;
}

interface ShellWatchState {
  shell: Element | null;
  sidebar: Element | null;
  home: Element | null;
  sawRouteLoading: boolean;
  shellDisconnected: boolean;
  sidebarDisconnected: boolean;
}

interface OpacitySampleResult {
  minOpacity: number;
  swapAnimations: string[];
  framesSampled: number;
}

interface DrawerFlashWatchState {
  active: boolean;
  rafId: number;
  minOpacity: number;
  swapSet: Set<string>;
  framesSampled: number;
  onAnimStart: (event: Event) => void;
}

interface StreamMutationCounters {
  sidebarMutations: number;
  historicalTableMutations: number;
  tableWidth100vwCount: number;
  observedTableCount: number;
}

declare global {
  interface Window {
    __btnShellWatch?: ShellWatchState;
    __btnFlashWatch?: DrawerFlashWatchState;
    __btnLongTasks?: Array<{ startTime: number; duration: number }>;
    __btnShifts?: Array<{ value: number; hadRecentInput: boolean }>;
    __btnStreamCounters?: StreamMutationCounters;
    __btnNodeRef?: Element | null;
    __btnDrawerBodyRef?: Element | null;
    __btnHostCalls?: number;
    __btnHostPending?: number;
    __armHostStatusClickGate?: () => void;
    __releaseHostStatusClickGate?: () => void;
    cairnDesktop?: { host?: DesktopHostShellStub };
  }
}

interface ButtonMockOptions {
  activeRun?: { phase: string } | null;
  state?: Partial<MockState>;
  computers?: unknown[];
  memories?: unknown[];
  machines?: unknown[];
  delays?: Record<string, number>;
  gates?: Record<string, Promise<void>>;
  globalDelayMs?: number;
  htmlAttachments?: Record<string, string>;
  markdownAttachments?: Record<string, string>;
}

type JsonFulfill = (body: unknown, status?: number) => Promise<void>;

const BASE_NOW = 1_760_000_000_000;

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolver: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    resolver = resolve;
  });
  return { promise, resolve: resolver };
}

function memoryReceiptMessage(id = 'm-save-mem', createdAt = BASE_NOW + 1000): Row {
  return {
    id,
    role: 'assistant',
    content: {
      kind: 'toolcall',
      call: {
        id: `call-${id}`,
        name: 'save_memory',
        arguments: { scope: 'team', file: 'workflow-rules.md', content: '推送前先跑定向测试' },
        startedAt: createdAt - 10,
        endedAt: createdAt,
        result: [
          {
            type: 'text',
            text: JSON.stringify({
              id: 'm-verify',
              file: 'workflow-rules.md',
              content: '推送前先跑定向测试',
            }),
          },
        ],
      },
    },
    createdAt,
  };
}

function browserEntryMessage(id = 'm-browse-1', createdAt = BASE_NOW + 2000): Row {
  return {
    id,
    role: 'assistant',
    content: {
      kind: 'toolcall',
      call: {
        id: `call-${id}`,
        name: 'browser_navigate',
        arguments: { url: 'https://example.com/dashboard' },
        startedAt: createdAt - 10,
        endedAt: createdAt,
      },
    },
    createdAt,
  };
}

function channelMirrorMessage(id = 'm-mirror-1', createdAt = BASE_NOW + 3000): Row {
  return {
    id,
    role: 'system',
    content: JSON.stringify({
      kind: 'thread-report',
      todoId: 'todo-1',
      phase: 'done',
      seqNum: 9,
      title: '修复看板拖拽后计数不刷新',
      fromThreadId: 'chief-proj-1',
    }),
    createdAt,
  };
}

function inlineHtmlArtifactMessage(id = 'm-artifact-html', createdAt = BASE_NOW + 4000): Row {
  return {
    id,
    role: 'assistant',
    content: '做好了\n![report.html](attachment:att-html-1)',
    createdAt,
  };
}

function sentDocMessage(id = 'm-artifact-doc', createdAt = BASE_NOW + 4500): Row {
  return {
    id,
    role: 'user',
    content: '![plan.md](attachment:team-files/att-plan.md)\n看看这份方案',
    createdAt,
  };
}

function defaultMemoryRecords() {
  return [
    {
      id: 'm-verify',
      agentId: TEAM.id,
      teamId: TEAM.id,
      title: '验证命令',
      content: '推送代码前先跑定向测试和受影响的端到端用例。',
      projectId: null,
      sourceTodoId: null,
      sourceBuildId: null,
      layer: 'core',
      createdAt: BASE_NOW,
      updatedAt: BASE_NOW,
    },
    {
      id: 'm-review',
      agentId: TEAM.id,
      teamId: TEAM.id,
      title: '评审交接',
      content: '交付前写清验证证据与性能前后对比。',
      projectId: null,
      sourceTodoId: null,
      sourceBuildId: null,
      layer: 'core',
      createdAt: BASE_NOW - 86_400_000,
      updatedAt: BASE_NOW - 86_400_000,
    },
  ];
}

function runningBrowserComputer() {
  return {
    id: 'comp-browser',
    kind: 'browser',
    scopeKey: 'chief:u1',
    state: 'running',
    controlHolder: 'none',
    handoffReason: null,
    machine: { id: READY_MACHINE.id, name: READY_MACHINE.name, online: true },
    activity: {
      inUse: true,
      title: 'example.com',
      todoId: null,
      threadId: null,
      at: BASE_NOW,
    },
  };
}

function wideMarkdownTable(label: string): string {
  return [
    `### ${label}`,
    '',
    '| 服务模块 | 路由路径 | 冷启动耗时 | 热命中耗时 | 缓存策略 | 备注说明 |',
    '| --- | --- | --- | --- | --- | --- |',
    `| 设置面板 | \`/app/settings/routing\` | 180ms | 12ms | stale-while-revalidate | 保持已缓存供应商立即渲染 (${label}) |`,
    `| 远程访问 | \`/api/remote/lan/hosts\` | 1200ms | 18ms | ttl-singleflight | 合并并发 mDNS 发现请求 (${label}) |`,
    `| 记忆面板 | \`/api/teams/t1/memories\` | 90ms | 8ms | local-suspense | 避免整页卸载闪烁 (${label}) |`,
    `| 对话流 | \`/api/conversations/stream\` | 16ms | 4ms | leaf-subscription | 隔离 60fps 增量渲染 (${label}) |`,
  ].join('\n');
}

function makePopulatedMessages(count: number, includeTables: boolean): Row[] {
  const rows: Row[] = [];
  const start = BASE_NOW;
  for (let i = 1; i <= count; i += 1) {
    const isUser = i % 2 === 1;
    let content = isUser
      ? `用户问题 ${i}：请核对第 ${i} 项性能优化验证结果。`
      : `已完成第 ${i} 项检查，界面保持稳定且没有闪烁。`;
    const isEarlyTable = i === 4 || i === 12 || i === 24 || i === 36;
    const isNearBottomTable =
      count >= 10 && (i === count - 6 || i === count - 4 || i === count - 2);
    if (includeTables && !isUser && (isEarlyTable || isNearBottomTable)) {
      content = `这是第 ${i} 组性能对照表：\n\n${wideMarkdownTable(`批次-${i}`)}`;
    }
    rows.push({
      id: `m${i}`,
      role: isUser ? 'user' : 'assistant',
      content,
      createdAt: start + i * 1000,
    });
  }
  return rows;
}

function makeResearchTodoWithDeliverable() {
  return {
    ...TASK,
    id: 'todo-made-1',
    seqNum: 11,
    title: '性能基准对比页面',
    phase: 'done',
    output: 'info',
    latestBuildId: 'build-made-1',
    deliverables: {
      items: [
        {
          attachmentId: 'att-made-page',
          kind: 'page',
          name: 'benchmark.html',
          sizeBytes: 2048,
        },
      ],
      skipped: [],
    },
  };
}

async function createWorkbenchMock(page: Page, options: ButtonMockOptions = {}) {
  const machines = options.machines ?? [
    {
      ...READY_MACHINE,
      kind: 'remote',
      lastSeenAt: Date.now(),
      capabilities: { accounts: {} },
    },
    {
      id: 'm-second',
      name: 'mac-studio',
      kind: 'remote',
      online: true,
      lastSeenAt: Date.now(),
      capabilities: { accounts: {} },
    },
  ];
  const computers = options.computers ?? [];
  const memories = options.memories ?? defaultMemoryRecords();
  const htmlAttachments = options.htmlAttachments ?? {
    'att-html-1': '<!doctype html><html><body><h1>Perf Report</h1><p>Loaded OK</p></body></html>',
    'att-made-page':
      '<!doctype html><html><body><h1>Benchmark</h1><p>Deliverable OK</p></body></html>',
  };
  const markdownAttachments = options.markdownAttachments ?? {
    'att-plan': '# 性能改造方案\n\n- 消除闪烁\n- 隔离流式渲染',
  };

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
  const fullCounts = new Map<string, number>();
  const delays = options.delays ?? {};
  const gates = options.gates ?? {};

  await page.routeWebSocket('**/ws/browser-stream', (ws) => {
    ws.send(
      `${JSON.stringify({
        type: 'status',
        viewportWidth: 1280,
        viewportHeight: 800,
        url: 'https://example.com/dashboard',
      })}\n`,
    );
  });

  await mockLive(page, state, (path: string, route: Route, json: JsonFulfill) => {
    const fullPath = `${path}${new URL(route.request().url()).search}`;
    counts.set(path, (counts.get(path) ?? 0) + 1);
    fullCounts.set(fullPath, (fullCounts.get(fullPath) ?? 0) + 1);

    const run = async (): Promise<void> => {
      const gate = gates[path];
      if (gate !== undefined) await gate;
      const waitMs = delays[path] ?? 0;
      if (waitMs > 0) await delayMs(waitMs);

      if (/^\/api\/attachments\/[^/]+\/artifact$/.test(path)) {
        await json(null);
        return;
      }

      const attMatch = /^\/api\/attachments\/([^/]+)$/.exec(path);
      if (attMatch !== null) {
        const attId = attMatch[1] ?? '';
        const html = htmlAttachments[attId];
        if (html !== undefined) {
          await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
          return;
        }
        const md = markdownAttachments[attId];
        if (md !== undefined) {
          await route.fulfill({
            status: 200,
            contentType: 'text/markdown; charset=utf-8',
            body: md,
          });
          return;
        }
      }

      if (path === '/api/conversations/build-made-1/messages') {
        await json({
          messages: [
            {
              id: 'info-report-made-1',
              role: 'system',
              createdAt: BASE_NOW + 5000,
              content: JSON.stringify({
                kind: 'info-report',
                attachmentId: 'att-report-made-1',
                attachmentToken: '![report.md](attachment:t1/att-report-made-1.md)',
                content: '## 基准测试报告\n\n性能提升显著。',
              }),
            },
          ],
          chips: null,
          historyEpoch: 0,
          activeRun: null,
          nextCursor: null,
        });
        return;
      }

      if (path === '/api/computers') {
        await json({ computers });
        return;
      }
      if (/^\/api\/teams\/t1\/computers\/[^/]+\/screen$/.test(path)) {
        await json({
          path: '/ws/browser-stream',
          wsProtocols: [],
          kind: 'view',
          expiresAt: Date.now() + 60_000,
          generation: 1,
        });
        return;
      }
      if (path === '/api/teams/t1/memories') {
        await json(memories);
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
      if (path === '/api/teams/t1/machines/server/accounts') {
        await json({ accounts: {} });
        return;
      }
      if (path === '/api/teams/t1/model-sources') {
        await json({ sources: [] });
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
      if (path === '/api/teams/t1/im/pairing-requests') {
        await json({ requests: [] });
        return;
      }
      if (path === '/api/teams/t1/providers') {
        await json({ presets: [], providers: [READY_PROVIDER], order: null });
        return;
      }
      if (path === '/api/teams/t1/machines') {
        await json(state.machines ?? machines);
        return;
      }
      if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET') {
        const activeRun = options.activeRun ?? null;
        const threads =
          activeRun === null
            ? state.threads
            : state.threads.map((t) => (t.id === THREAD.id ? { ...t, activeRun } : t));
        await json(threads);
        return;
      }
      if (path === '/api/teams/t1/machines/here') {
        await json({ machineId: state.hereMachineId ?? null });
        return;
      }
      await route.fallback();
    };

    const customHandled =
      path === '/api/computers' ||
      /^\/api\/teams\/t1\/computers\/[^/]+\/screen$/.test(path) ||
      path === '/api/teams/t1/memories' ||
      path === '/api/teams/t1/memory-edits/current' ||
      path === '/api/teams/t1/chief/memory-usage' ||
      path === '/api/teams/t1/chief/memory-corrections' ||
      path === '/api/teams/t1/machines/server/accounts' ||
      path === '/api/teams/t1/model-sources' ||
      path === '/api/teams/t1/model-routing' ||
      path === '/api/teams/t1/top-models' ||
      path === '/api/teams/t1/im/pairing-requests' ||
      path === '/api/teams/t1/providers' ||
      path === '/api/teams/t1/machines' ||
      path === '/api/teams/t1/machines/here' ||
      path === '/api/conversations/build-made-1/messages' ||
      /^\/api\/attachments\/[^/]+\/artifact$/.test(path) ||
      /^\/api\/attachments\/[^/]+$/.test(path);

    if (
      customHandled ||
      (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET') ||
      gates[path] !== undefined ||
      delays[path] !== undefined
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
    fullCounts.clear();
  };

  return {
    state,
    counts,
    fullCounts,
    emitTeam,
    emitConversation,
    waitStreamsReady,
    resetCounts,
  };
}

async function delayChunkAsset(page: Page, chunkPattern: string, delay: number): Promise<void> {
  await page.route(`**/assets/*${chunkPattern}*.js`, async (route) => {
    await delayMs(delay);
    await route.continue();
  });
}

async function installPerfObservers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__btnLongTasks = [];
    window.__btnShifts = [];
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__btnLongTasks?.push({ startTime: entry.startTime, duration: entry.duration });
        }
      }).observe({ type: 'longtask', buffered: true });
    } catch {}
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          const shift = entry as LayoutShiftLike;
          if (typeof shift.value === 'number') {
            window.__btnShifts?.push({
              value: shift.value,
              hadRecentInput: shift.hadRecentInput === true,
            });
          }
        }
      }).observe({ type: 'layout-shift', buffered: true });
    } catch {}
  });
}

async function installShellWatch(page: Page): Promise<void> {
  await page.evaluate(() => {
    const shell = document.querySelector('.board-shell');
    const sidebar = document.querySelector('.board-sidebar');
    const home = document.querySelector('[data-testid="home-c"]');
    const state: ShellWatchState = {
      shell,
      sidebar,
      home,
      sawRouteLoading: false,
      shellDisconnected: false,
      sidebarDisconnected: false,
    };
    window.__btnShellWatch = state;

    const checkNode = (node: Node) => {
      if (!(node instanceof Element)) return;
      if (
        node.matches('[data-testid="route-loading"]') ||
        node.querySelector('[data-testid="route-loading"]') !== null
      ) {
        state.sawRouteLoading = true;
      }
    };

    const observer = new MutationObserver((records) => {
      if (state.shell !== null && !state.shell.isConnected) state.shellDisconnected = true;
      if (state.sidebar !== null && !state.sidebar.isConnected) state.sidebarDisconnected = true;
      for (const record of records) {
        for (const added of record.addedNodes) checkNode(added);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

async function readShellWatch(page: Page) {
  return page.evaluate(() => {
    const state = window.__btnShellWatch;
    const currentShell = document.querySelector('.board-shell');
    return {
      sawRouteLoading: state?.sawRouteLoading ?? false,
      shellDisconnected: state?.shellDisconnected ?? false,
      sidebarDisconnected: state?.sidebarDisconnected ?? false,
      sameShellNode: state?.shell !== null && currentShell === state?.shell,
    };
  });
}

async function startDrawerFlashWatch(page: Page, selector: string): Promise<void> {
  await page.evaluate((sel) => {
    const prev = window.__btnFlashWatch;
    if (prev !== undefined) {
      prev.active = false;
      cancelAnimationFrame(prev.rafId);
      document.removeEventListener('animationstart', prev.onAnimStart, true);
    }

    const swapSet = new Set<string>();
    const state: DrawerFlashWatchState = {
      active: true,
      rafId: 0,
      minOpacity: 1,
      swapSet,
      framesSampled: 0,
      onAnimStart: (event: Event) => {
        const anim = event as AnimationEvent;
        const name = anim.animationName;
        const isSwapAnim = name === 'panel-tab-swap' || name === 'settings-pane-swap';
        const target = event.target instanceof Element ? event.target : null;
        if (target === null) return;
        const withinScope =
          target.matches(sel) || target.closest(sel) !== null || target.querySelector(sel) !== null;
        if (isSwapAnim && withinScope) {
          state.swapSet.add(name);
        }
        if (target.matches(sel) || (isSwapAnim && withinScope)) {
          const val = Number.parseFloat(getComputedStyle(target).opacity);
          if (Number.isFinite(val)) {
            state.minOpacity = Math.min(state.minOpacity, val);
          }
        }
      },
    };
    window.__btnFlashWatch = state;
    document.addEventListener('animationstart', state.onAnimStart, true);

    const tick = () => {
      if (!state.active) return;
      state.framesSampled += 1;
      for (const el of document.querySelectorAll(sel)) {
        const val = Number.parseFloat(getComputedStyle(el).opacity);
        if (Number.isFinite(val)) state.minOpacity = Math.min(state.minOpacity, val);
      }
      for (const anim of document.getAnimations()) {
        if (
          anim instanceof CSSAnimation &&
          (anim.animationName === 'panel-tab-swap' || anim.animationName === 'settings-pane-swap')
        ) {
          state.swapSet.add(anim.animationName);
        }
      }
      state.rafId = requestAnimationFrame(tick);
    };
    state.rafId = requestAnimationFrame(tick);
  }, selector);
}

async function stopDrawerFlashWatch(page: Page): Promise<OpacitySampleResult> {
  return page.evaluate(
    () =>
      new Promise<OpacitySampleResult>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const state = window.__btnFlashWatch;
            if (state === undefined) {
              resolve({ minOpacity: 1, swapAnimations: [], framesSampled: 0 });
              return;
            }
            state.active = false;
            cancelAnimationFrame(state.rafId);
            document.removeEventListener('animationstart', state.onAnimStart, true);
            window.__btnFlashWatch = undefined;
            resolve({
              minOpacity: state.minOpacity,
              swapAnimations: [...state.swapSet],
              framesSampled: state.framesSampled,
            });
          });
        });
      }),
  );
}

async function installControllableDesktopHostStub(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__btnHostCalls = 0;
    window.__btnHostPending = 0;
    let clickGateArmed = false;
    const clickResolvers: Array<() => void> = [];
    const statusPayload: DesktopHostStatusStub = {
      activeId: 'remote-vps',
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        { id: 'remote-vps', kind: 'remote', name: 'Cairn VPS', url: 'https://vps.example.local' },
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
        window.__btnHostCalls = (window.__btnHostCalls ?? 0) + 1;
        window.__btnHostPending = (window.__btnHostPending ?? 0) + 1;
        if (clickGateArmed) {
          return new Promise((resolve) => {
            clickResolvers.push(() => {
              window.__btnHostPending = Math.max(0, (window.__btnHostPending ?? 1) - 1);
              resolve(statusPayload);
            });
          });
        }
        return new Promise((resolve) => {
          setTimeout(() => {
            window.__btnHostPending = Math.max(0, (window.__btnHostPending ?? 1) - 1);
            resolve(statusPayload);
          }, 20);
        });
      },
      addRemote: () => Promise.resolve(statusPayload),
      removeRemote: () => Promise.resolve(statusPayload),
      pairRemote: () => Promise.resolve('token-vps'),
      setResident: () => Promise.resolve(statusPayload),
      switch: () => Promise.resolve(statusPayload),
    };
    window.cairnDesktop = { host: hostStub };
  });
}

async function readCdpMetrics(cdp: Awaited<ReturnType<ReturnType<Page['context']>['newCDPSession']>>) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const map = new Map(metrics.map((m) => [m.name, m.value]));
  return {
    layoutCount: map.get('LayoutCount') ?? 0,
    recalcStyleCount: map.get('RecalcStyleCount') ?? 0,
    scriptDuration: map.get('ScriptDuration') ?? 0,
  };
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test.describe('Tier 1: Buttons (查看/去看/打开/电脑/我) and flicker core contracts', () => {
  test('T1.1 查看 memory receipt and 高级→记忆 keep board shell mounted with zero DelayedRouteFrame flash under 400ms chunk delay', async ({
    page,
  }) => {
    await delayChunkAsset(page, 'memory-panel', 400);
    await createWorkbenchMock(page, {
      state: { messages: [...HISTORY, memoryReceiptMessage()] },
    });

    await page.goto('/app');
    const viewBtn = page.getByTestId('memory-receipt-view');
    await expect(viewBtn).toBeVisible({ timeout: 15_000 });
    await installShellWatch(page);

    await viewBtn.click();
    await expect(page.getByTestId('memory-side-panel')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('li[data-memory-id="m-verify"]')).toBeVisible({ timeout: 10_000 });

    const receiptWatch = await readShellWatch(page);
    expect(receiptWatch.sawRouteLoading).toBe(false);
    expect(receiptWatch.shellDisconnected).toBe(false);
    expect(receiptWatch.sidebarDisconnected).toBe(false);
    expect(receiptWatch.sameShellNode).toBe(true);

    await page.goto('/app');
    await expect(page.getByTestId('drawer-toggle')).toBeVisible({ timeout: 15_000 });
    await installShellWatch(page);

    await page.getByTestId('drawer-toggle').click();
    await page.getByTestId('drawer-tab-advanced').click();
    await page.getByTestId('advanced-row-memory').click();
    await expect(page.getByTestId('memory-side-panel')).toBeVisible({ timeout: 5000 });

    const advancedWatch = await readShellWatch(page);
    expect(advancedWatch.sawRouteLoading).toBe(false);
    expect(advancedWatch.shellDisconnected).toBe(false);
    expect(advancedWatch.sameShellNode).toBe(true);
  });

  test('T1.2 查看 browser entry and 电脑 tab render loaded runners immediately inside slow /machines/here window with zero blankout', async ({
    page,
  }) => {
    const hereGate = createDeferred();
    await delayChunkAsset(page, 'machines-panel', 400);
    await createWorkbenchMock(page, {
      state: { messages: [...HISTORY, browserEntryMessage()] },
      computers: [runningBrowserComputer()],
      gates: { '/api/teams/t1/machines/here': hereGate.promise },
    });

    await page.goto('/app');
    const openBrowserBtn = page.getByTestId('chief-browser-entry-open');
    await expect(openBrowserBtn).toBeVisible({ timeout: 15_000 });

    await openBrowserBtn.click();
    await delayMs(90);
    const computerBody = page.getByTestId('drawer-body-computer');
    await expect(computerBody).toBeVisible();
    const childCountDuringChunk = await computerBody.evaluate((el) => el.childElementCount);
    expect(childCountDuringChunk).toBeGreaterThan(0);

    await expect(page.getByTestId('computers-tab')).toBeVisible({ timeout: 5000 });
    await expect(page.getByTestId('runner-switcher')).toBeVisible({ timeout: 2000 });
    await expect(computerBody.getByTestId('query-loading-delay')).toHaveCount(0);
    await expect(computerBody.getByTestId('query-loading')).toHaveCount(0);

    hereGate.resolve();
    await expect(page.getByTestId('runner-switcher')).toBeVisible();
    await expect(page.getByTestId('runner-row').first()).toBeVisible();
  });

  test('T1.3 打开 artifact attachment renders panel body without null-Suspense blank void under 400ms chunk delay', async ({
    page,
  }) => {
    await delayChunkAsset(page, 'artifact-panel', 400);
    await createWorkbenchMock(page, {
      state: {
        messages: [...HISTORY, inlineHtmlArtifactMessage(), sentDocMessage()],
        todos: [TASK, makeResearchTodoWithDeliverable()],
      },
    });

    await page.goto('/app');
    const htmlOpenBtn = page.getByTestId('chat-artifact-html-open');
    await expect(htmlOpenBtn).toBeVisible({ timeout: 15_000 });

    await htmlOpenBtn.click();
    await expect(page.getByTestId('artifact-panel')).toBeVisible();
    await expect(page.getByTestId('artifact-panel-head')).toBeVisible();
    await delayMs(100);

    const hasArtifactContentOrFallback = await page.evaluate(() => {
      const head = document.querySelector('[data-testid="artifact-panel-head"]');
      const panel = document.querySelector('[data-testid="artifact-panel"]');
      if (head === null || panel === null) return false;
      const hasBodySibling = head.nextElementSibling !== null;
      const hasStatusOrBody =
        panel.querySelector(
          '[data-testid="artifact-body"], [data-testid="artifact-loading"], [aria-busy="true"], [role="status"]',
        ) !== null;
      return hasBodySibling && hasStatusOrBody;
    });
    expect(hasArtifactContentOrFallback).toBe(true);

    await expect(page.getByTestId('artifact-body')).toBeVisible({ timeout: 5000 });
    await page.getByTestId('artifact-close').click();

    await page
      .getByTestId('chief-sent-attachment')
      .getByRole('button', { name: 'plan.md', exact: true })
      .click();
    await expect(page.getByTestId('artifact-body')).toBeVisible();
    await expect(page.getByTestId('artifact-name')).toHaveAttribute('data-name', 'plan.md');
    await page.getByTestId('artifact-close').click();

    await page.getByTestId('drawer-toggle').click();
    await page.getByTestId('drawer-tab-advanced').click();
    await page.getByTestId('advanced-row-made').click();
    await expect(page.getByTestId('made-row').first()).toBeVisible();
    await page.getByTestId('made-row').first().click();
    await expect(page.getByTestId('artifact-body')).toBeVisible();
  });

  test('T1.4 去看 channel mirror link switches smoothly between Coordinator and project channel with zero shell unmount', async ({
    page,
    context,
  }) => {
    await installPerfObservers(page);
    const projectThread = {
      ...THREAD,
      id: 'chief-proj-1',
      projectId: PROJECT.id,
      title: PROJECT.name,
    };
    await createWorkbenchMock(page, {
      state: {
        threads: [THREAD, projectThread],
        messages: [...HISTORY, channelMirrorMessage()],
        channels: {
          [PROJECT.id]: [
            { id: 'ch-1', role: 'user', content: '检查项目频道性能', createdAt: BASE_NOW + 100 },
            { id: 'ch-2', role: 'assistant', content: '频道消息加载正常。', createdAt: BASE_NOW + 200 },
          ],
        },
      },
    });

    await page.goto('/app');
    const mirrorLink = page.locator('[data-testid="chief-channel-mirror"] a');
    await expect(mirrorLink).toBeVisible({ timeout: 15_000 });
    await expect(mirrorLink).toContainText('去看');

    const opsPerMs = await measureScriptThroughput(page);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');
    await installShellWatch(page);
    await page.evaluate(() => {
      window.__btnLongTasks = [];
    });

    const before = await readCdpMetrics(cdp);
    await mirrorLink.click();
    await expect(page).toHaveURL(/project=proj-1/);
    await expect(page.getByText('频道消息加载正常。')).toBeVisible();

    await page.locator('.board-sidebar [data-slot="sidebar-nav-row"]').first().click();
    await expect(mirrorLink).toBeVisible();
    const after = await readCdpMetrics(cdp);

    const watch = await readShellWatch(page);
    const longTasks = await page.evaluate(() => window.__btnLongTasks ?? []);
    const budget = scaledBudgetMs(80, opsPerMs);

    expect(watch.sawRouteLoading).toBe(false);
    expect(watch.shellDisconnected).toBe(false);
    expect(watch.sameShellNode).toBe(true);
    expect(after.layoutCount - before.layoutCount).toBeLessThanOrEqual(40);
    expect(longTasks.filter((t) => t.duration > budget)).toEqual([]);
  });

  test('T1.5 right drawer tab switching (详情/电脑/高级) produces zero panel-tab-swap opacity-0 flashes and preserves tab DOM', async ({
    page,
  }) => {
    await createWorkbenchMock(page, {});

    await page.goto('/app');
    await expect(page.getByTestId('drawer-toggle')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('drawer-toggle').click();
    const drawer = page.locator('aside.side-panel');
    await expect(drawer).toBeVisible();

    await drawer.getByTestId('drawer-tab-tasks').click();
    await expect(drawer.getByTestId('drawer-body-tasks')).toBeVisible();

    await page.evaluate(() => {
      window.__btnDrawerBodyRef = document.querySelector('[data-testid="drawer-body-tasks"]');
    });

    await startDrawerFlashWatch(page, '[data-testid="drawer-body-computer"]');
    await drawer.getByTestId('drawer-tab-computer').click();
    await expect(drawer.getByTestId('drawer-body-computer')).toBeVisible();
    const computerSample = await stopDrawerFlashWatch(page);

    await startDrawerFlashWatch(page, '[data-testid="drawer-body-advanced"]');
    await drawer.getByTestId('drawer-tab-advanced').click();
    await expect(drawer.getByTestId('drawer-body-advanced')).toBeVisible();
    const advancedSample = await stopDrawerFlashWatch(page);

    await startDrawerFlashWatch(page, '[data-testid="drawer-body-tasks"]');
    await drawer.getByTestId('drawer-tab-tasks').click();
    await expect(drawer.getByTestId('drawer-body-tasks')).toBeVisible();
    const tasksSample = await stopDrawerFlashWatch(page);

    const preservedTasksNode = await page.evaluate(
      () =>
        window.__btnDrawerBodyRef !== null &&
        document.querySelector('[data-testid="drawer-body-tasks"]') === window.__btnDrawerBodyRef,
    );

    expect(computerSample.swapAnimations).toEqual([]);
    expect(computerSample.minOpacity).toBe(1);
    expect(advancedSample.swapAnimations).toEqual([]);
    expect(advancedSample.minOpacity).toBe(1);
    expect(tasksSample.swapAnimations).toEqual([]);
    expect(tasksSample.minOpacity).toBe(1);
    expect(preservedTasksNode).toBe(true);
  });

  test('T1.6 我 (SidebarAccount) popover holds steady vertically when desktop host.status resolves asynchronously', async ({
    page,
  }) => {
    await installControllableDesktopHostStub(page);
    await createWorkbenchMock(page, {});

    await page.goto('/app');
    const trigger = page.getByTestId('sidebar-account');
    await expect(trigger).toBeVisible({ timeout: 15_000 });
    await trigger.hover();
    await delayMs(200);
    await expect
      .poll(() => page.evaluate(() => window.__btnHostPending ?? 0))
      .toBe(0);

    await page.evaluate(() => {
      window.__armHostStatusClickGate?.();
    });

    await trigger.click();
    const popover = page.getByTestId('sidebar-account-popover');
    await expect(popover).toBeVisible();
    const box0 = await popover.boundingBox();
    expect(box0).not.toBeNull();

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

    const box1 = await popover.boundingBox();
    expect(box1).not.toBeNull();
    expect(Math.abs((box1?.y ?? 0) - (box0?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((box1?.height ?? 0) - (box0?.height ?? 0))).toBeLessThanOrEqual(1);
  });

  test('T1.7 idle HomeC with closed drawer executes zero 3s GET /api/computers background polls over 10s', async ({
    page,
  }) => {
    await page.clock.install();
    const mock = await createWorkbenchMock(page, { computers: [] });

    await page.goto('/app');
    await expect(page.getByTestId('home-c')).toBeVisible({ timeout: 15_000 });
    await mock.waitStreamsReady(false);
    await page.clock.runFor(500);

    mock.resetCounts();
    await page.clock.runFor(5_000);
    await page.clock.runFor(5_000);

    expect(mock.counts.get('/api/computers') ?? 0).toBe(0);
  });
});

test.describe('Tier 2: Streaming isolation, presence facets, virtualization cliff and rapid input boundaries', () => {
  test('T2.1 60fps SSE text_delta and thinking_delta stream causes zero historical MarkdownTable reflows, zero sidebar mutations, and meets budgets', async ({
    page,
    context,
  }) => {
    await installPerfObservers(page);
    const todos = Array.from({ length: 40 }, (_, i) => ({
      ...TASK,
      id: `todo-${i + 1}`,
      seqNum: i + 1,
      title: `性能任务 #${i + 1}`,
    }));
    const mock = await createWorkbenchMock(page, {
      activeRun: { phase: 'chief' },
      state: {
        threads: [THREAD],
        messages: makePopulatedMessages(60, true),
        todos,
      },
    });

    await page.goto('/app');
    await expect(page.getByTestId('drawer-toggle')).toBeVisible({ timeout: 15_000 });
    await mock.waitStreamsReady(true);
    await expect(page.getByTestId('sidebar-projects-list')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('drawer-toggle').click();
    await expect(page.locator('aside.side-panel')).toBeVisible();
    await expect(page.getByTestId('drawer-body-tasks')).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => page.getByTestId('md-table').count(), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(2);
    await expect(page).toHaveURL(/pane=tasks/);
    await expect(page.getByTestId('sidebar-settings')).toHaveAttribute('href', /pane=tasks/);
    await expect(page.getByTestId('sidebar-new-top')).toHaveAttribute('href', /pane=tasks/);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );

    const opsBefore = await measureScriptThroughput(page);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    await page.evaluate(() => {
      const tables = [...document.querySelectorAll('[data-testid="md-table"]')];
      const counters: StreamMutationCounters = {
        sidebarMutations: 0,
        historicalTableMutations: 0,
        tableWidth100vwCount: 0,
        observedTableCount: tables.length,
      };
      window.__btnStreamCounters = counters;
      window.__btnLongTasks = [];
      window.__btnShifts = [];

      const sidebar = document.querySelector('.board-sidebar');
      if (sidebar !== null) {
        new MutationObserver((records) => {
          counters.sidebarMutations += records.length;
        }).observe(sidebar, {
          attributes: true,
          childList: true,
          subtree: true,
          characterData: true,
        });
      }

      for (const table of tables) {
        new MutationObserver((records) => {
          counters.historicalTableMutations += records.length;
          for (const rec of records) {
            const oldVal = rec.oldValue ?? '';
            const liveWidth = rec.target instanceof HTMLElement ? rec.target.style.width : '';
            if (oldVal.includes('100vw') || liveWidth === '100vw') {
              counters.tableWidth100vwCount += 1;
            }
          }
        }).observe(table, {
          attributes: true,
          attributeFilter: ['style', 'data-compact', 'class'],
          attributeOldValue: true,
          subtree: true,
        });
      }
    });

    const rafGapPromise = page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          let last = performance.now();
          let maxGap = 0;
          const stopAt = last + 1_100;
          const step = (now: number) => {
            maxGap = Math.max(maxGap, now - last);
            last = now;
            if (now >= stopAt) {
              resolve(maxGap);
              return;
            }
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
    );

    const beforeCdp = await readCdpMetrics(cdp);
    for (let i = 1; i <= 60; i += 1) {
      if (i % 4 === 0) {
        await mock.emitConversation({ type: 'thinking_delta', text: `思考节点${i} ` });
      } else {
        await mock.emitConversation({ type: 'text_delta', text: `增量片段${i} ` });
      }
      await delayMs(16);
    }
    const afterCdp = await readCdpMetrics(cdp);
    const maxRafGap = await rafGapPromise;

    const results = await page.evaluate(() => ({
      counters: window.__btnStreamCounters ?? {
        sidebarMutations: 0,
        historicalTableMutations: 0,
        tableWidth100vwCount: 0,
        observedTableCount: 0,
      },
      longTasks: window.__btnLongTasks ?? [],
      cls: (window.__btnShifts ?? [])
        .filter((s) => !s.hadRecentInput)
        .reduce((sum, s) => sum + s.value, 0),
    }));

    const opsAfter = await measureScriptThroughput(page);
    const opsPerMs = Math.max(opsBefore, opsAfter);
    const longTaskBudget = scaledBudgetMs(50, opsPerMs);
    const scriptBudgetSec = scaledBudgetMs(140, opsPerMs) / 1000;

    expect(results.counters.observedTableCount).toBeGreaterThanOrEqual(2);
    expect(results.counters.historicalTableMutations).toBe(0);
    expect(results.counters.tableWidth100vwCount).toBe(0);
    expect(results.counters.sidebarMutations).toBe(0);
    expect(results.longTasks.filter((t) => t.duration > longTaskBudget)).toEqual([]);
    expect(results.cls).toBeLessThanOrEqual(0.01);
    expect(afterCdp.scriptDuration - beforeCdp.scriptDuration).toBeLessThanOrEqual(scriptBudgetSec);
    expect(maxRafGap).toBeLessThanOrEqual(scaledBudgetMs(90, opsPerMs));
  });

  test('T2.2 machine_presence SSE burst with strain facets avoids refetching chief, model-sources, server-accounts, and computers while online still updates runner', async ({
    page,
  }) => {
    const mock = await createWorkbenchMock(page, {
      computers: [runningBrowserComputer()],
    });

    await page.goto('/app');
    await expect(page.getByTestId('drawer-toggle')).toBeVisible({ timeout: 15_000 });
    await mock.waitStreamsReady(false);
    await page.getByTestId('drawer-toggle').click();
    await page.getByTestId('drawer-tab-computer').click();
    await expect(page.getByTestId('runner-switcher')).toBeVisible({ timeout: 10_000 });
    await delayMs(250);

    mock.resetCounts();

    for (let i = 0; i < 5; i += 1) {
      await mock.emitTeam({
        type: 'machine_presence',
        machineId: READY_MACHINE.id,
        online: true,
        facets: ['strain'],
      });
      await delayMs(35);
    }
    await delayMs(300);

    expect(mock.counts.get('/api/teams/t1/machines') ?? 0).toBeGreaterThanOrEqual(1);
    expect(mock.counts.get('/api/teams/t1/chief') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/chief/threads') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/model-sources') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/machines/server/accounts') ?? 0).toBe(0);
    expect(mock.counts.get('/api/computers') ?? 0).toBe(0);

    mock.state.machines = [
      {
        ...READY_MACHINE,
        online: false,
        kind: 'remote',
        lastSeenAt: Date.now(),
        capabilities: { accounts: {} },
      },
    ];
    await mock.emitTeam({
      type: 'machine_presence',
      machineId: READY_MACHINE.id,
      online: false,
      facets: ['online'],
    });
    await expect(
      page.getByTestId('runner-row').filter({ hasText: READY_MACHINE.name }),
    ).toContainText('离线');
  });

  test('T2.3 crossing 20 to 21 chat rows preserves existing message DOM node m20 without virtualization remount cliff', async ({
    page,
  }) => {
    const initial20 = makePopulatedMessages(20, false);
    const mock = await createWorkbenchMock(page, {
      activeRun: { phase: 'chief' },
      state: { threads: [THREAD], messages: initial20 },
    });

    await page.goto('/app');
    const row20 = page.locator('[data-message-id="m20"]');
    await expect(row20).toBeVisible({ timeout: 15_000 });
    await mock.waitStreamsReady(true);

    await watchRemounts(page, ['chief-reply', 'chief-bubble', 'chief-virtual-rows']);
    const scrollBefore = await page.evaluate(() => {
      window.__btnNodeRef = document.querySelector('[data-message-id="m20"]');
      const body = document.querySelector('[data-testid="chief-body"]');
      return body?.scrollTop ?? 0;
    });

    const msg21: Row = {
      id: 'm21',
      role: 'assistant',
      content: '第 21 条消息到达，验证列表不发生卸载重建悬崖。',
      createdAt: BASE_NOW + 25_000,
    };
    mock.state.messages.push(msg21);
    await mock.emitConversation({ type: 'message', message: msg21 });
    await expect(page.locator('[data-message-id="m21"]')).toBeVisible();

    const afterState = await page.evaluate(() => {
      const current20 = document.querySelector('[data-message-id="m20"]');
      const body = document.querySelector('[data-testid="chief-body"]');
      return {
        sameNode20: window.__btnNodeRef !== null && current20 === window.__btnNodeRef,
        node20Connected: window.__btnNodeRef?.isConnected === true,
        scrollTop: body?.scrollTop ?? 0,
      };
    });

    expect(afterState.node20Connected).toBe(true);
    expect(afterState.sameNode20).toBe(true);
    expect(await remounts(page)).toEqual([]);
    expect(Math.abs(afterState.scrollTop - scrollBefore)).toBeLessThan(600);
  });

  test('T2.4 heavy multi-column Markdown tables resize smoothly on viewport resize and drawer toggle without 100vw layout thrashing or CLS', async ({
    page,
    context,
  }) => {
    await installPerfObservers(page);
    const messages: Row[] = [
      { id: 't-u1', role: 'user', content: '生成四张性能明细宽表', createdAt: BASE_NOW + 100 },
      { id: 't-a1', role: 'assistant', content: wideMarkdownTable('表格一'), createdAt: BASE_NOW + 200 },
      { id: 't-a2', role: 'assistant', content: wideMarkdownTable('表格二'), createdAt: BASE_NOW + 300 },
      { id: 't-a3', role: 'assistant', content: wideMarkdownTable('表格三'), createdAt: BASE_NOW + 400 },
      { id: 't-a4', role: 'assistant', content: wideMarkdownTable('表格四'), createdAt: BASE_NOW + 500 },
    ];
    await createWorkbenchMock(page, { state: { messages } });

    await page.goto('/app');
    await expect(page.getByTestId('md-table')).toHaveCount(4, { timeout: 15_000 });

    const cdp = await context.newCDPSession(page);
    await cdp.send('Performance.enable');

    const widthsBefore = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="md-table"]')].map(
        (el) => Math.round(el.getBoundingClientRect().width),
      ),
    );

    await page.evaluate(() => {
      window.__btnShifts = [];
      const tables = [...document.querySelectorAll('[data-testid="md-table"]')];
      window.__btnStreamCounters = {
        sidebarMutations: 0,
        historicalTableMutations: 0,
        tableWidth100vwCount: 0,
        observedTableCount: tables.length,
      };
      for (const table of tables) {
        new MutationObserver((records) => {
          for (const rec of records) {
            const oldVal = rec.oldValue ?? '';
            const liveWidth = rec.target instanceof HTMLElement ? rec.target.style.width : '';
            if (oldVal.includes('100vw') || liveWidth === '100vw') {
              if (window.__btnStreamCounters !== undefined) {
                window.__btnStreamCounters.tableWidth100vwCount += 1;
              }
            }
          }
        }).observe(table, {
          attributes: true,
          attributeFilter: ['style'],
          attributeOldValue: true,
          subtree: true,
        });
      }
    });

    const before = await readCdpMetrics(cdp);
    await page.setViewportSize({ width: 820, height: 732 });
    await delayMs(200);
    const widthsNarrow = await page.evaluate(() =>
      [...document.querySelectorAll('[data-testid="md-table"]')].map(
        (el) => Math.round(el.getBoundingClientRect().width),
      ),
    );
    await page.setViewportSize({ width: 1440, height: 732 });
    await delayMs(200);
    await page.getByTestId('drawer-toggle').click();
    await expect(page.locator('aside.side-panel')).toBeVisible();
    await delayMs(200);
    await page.getByTestId('side-panel-close').click();
    await expect(page.locator('aside.side-panel')).toHaveCount(0);
    await delayMs(200);
    const after = await readCdpMetrics(cdp);

    const widthChanged = widthsBefore.some(
      (beforeWidth, idx) => beforeWidth > 0 && (widthsNarrow[idx] ?? beforeWidth) < beforeWidth,
    );

    const metrics = await page.evaluate(() => ({
      width100vwCount: window.__btnStreamCounters?.tableWidth100vwCount ?? 0,
      cls: (window.__btnShifts ?? [])
        .filter((s) => !s.hadRecentInput)
        .reduce((sum, s) => sum + s.value, 0),
    }));

    expect(widthChanged).toBe(true);
    expect(metrics.width100vwCount).toBe(0);
    expect(after.layoutCount - before.layoutCount).toBeLessThanOrEqual(80);
    expect(metrics.cls).toBeLessThanOrEqual(0.01);
  });

  test('T2.5 rapid 50ms drawer toggle and tab cycling settles on exact final tab with zero panel-tab-swap flashes and zero errors', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await createWorkbenchMock(page, {});

    await page.goto('/app');
    await expect(page.getByTestId('drawer-toggle')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('drawer-toggle').click();
    const drawer = page.locator('aside.side-panel');
    await expect(drawer).toBeVisible();

    await startDrawerFlashWatch(page, '[data-testid^="drawer-body-"]');

    const tabs = [
      'drawer-tab-computer',
      'drawer-tab-advanced',
      'drawer-tab-tasks',
      'drawer-tab-computer',
      'drawer-tab-advanced',
      'drawer-tab-tasks',
      'drawer-tab-computer',
      'drawer-tab-advanced',
    ];
    for (const tabId of tabs) {
      await drawer.getByTestId(tabId).click();
      await delayMs(50);
    }

    await page.getByTestId('side-panel-close').click();
    await delayMs(50);
    await page.getByTestId('drawer-toggle').click();
    await drawer.getByTestId('drawer-tab-computer').click();

    await expect(drawer.getByTestId('drawer-tab-computer')).toHaveAttribute('aria-selected', 'true');
    await expect(drawer.getByTestId('drawer-body-computer')).toBeVisible();
    const sample = await stopDrawerFlashWatch(page);
    expect(sample.swapAnimations).toEqual([]);
    expect(sample.minOpacity).toBe(1);
    expect(errors).toEqual([]);
  });

  test('T2.6 combined 400ms slow network across memory, computers, and artifact routes and chunks never blanks loaded chrome', async ({
    page,
  }) => {
    await delayChunkAsset(page, 'memory-panel', 400);
    await delayChunkAsset(page, 'machines-panel', 400);
    await delayChunkAsset(page, 'artifact-panel', 400);

    const hereGate = createDeferred();
    await createWorkbenchMock(page, {
      state: {
        messages: [
          ...HISTORY,
          memoryReceiptMessage(),
          browserEntryMessage(),
          inlineHtmlArtifactMessage(),
        ],
      },
      computers: [runningBrowserComputer()],
      delays: {
        '/api/teams/t1/memories': 400,
        '/api/attachments/att-html-1': 400,
      },
      gates: {
        '/api/teams/t1/machines/here': hereGate.promise,
      },
    });

    await page.goto('/app');
    await expect(page.getByTestId('memory-receipt-view')).toBeVisible({ timeout: 15_000 });
    await installShellWatch(page);

    await page.getByTestId('memory-receipt-view').click();
    await expect(page.getByTestId('memory-side-panel')).toBeVisible({ timeout: 5000 });
    await page.getByTestId('advanced-back').click();
    await expect(page.getByTestId('memory-side-panel')).toHaveCount(0);
    await expect(page).not.toHaveURL(/memories=/);
    await page.getByTestId('side-panel-close').click();
    await expect(page).not.toHaveURL(/pane=/);

    await page.getByTestId('chief-browser-entry-open').click();
    await delayMs(80);
    const compChildren = await page
      .getByTestId('drawer-body-computer')
      .evaluate((el) => el.childElementCount);
    expect(compChildren).toBeGreaterThan(0);
    await expect(page.getByTestId('computers-tab')).toBeVisible({ timeout: 5000 });
    await expect(page.getByTestId('runner-switcher')).toBeVisible({ timeout: 2000 });
    await expect(page.getByTestId('drawer-body-computer').getByTestId('query-loading-delay')).toHaveCount(0);
    hereGate.resolve();

    await page.getByTestId('chat-artifact-html-open').click();
    await delayMs(90);
    const hasArtBodyOrFallback = await page.evaluate(() => {
      const head = document.querySelector('[data-testid="artifact-panel-head"]');
      const panel = document.querySelector('[data-testid="artifact-panel"]');
      if (head === null || panel === null) return false;
      return (
        head.nextElementSibling !== null &&
        panel.querySelector(
          '[data-testid="artifact-body"], [data-testid="artifact-loading"], [aria-busy="true"], [role="status"]',
        ) !== null
      );
    });
    expect(hasArtBodyOrFallback).toBe(true);
    await expect(page.getByTestId('artifact-body')).toBeVisible({ timeout: 5000 });

    const watch = await readShellWatch(page);
    expect(watch.sawRouteLoading).toBe(false);
    expect(watch.shellDisconnected).toBe(false);
    expect(watch.sameShellNode).toBe(true);
  });
});

test.describe('Tier 3: Cross-feature button, streaming and presence combinations', () => {
  test('T3.1 clicking 查看 memory receipt mid-stream preserves active SSE text deltas without unmounting chat', async ({
    page,
  }) => {
    await delayChunkAsset(page, 'memory-panel', 400);
    const mock = await createWorkbenchMock(page, {
      activeRun: { phase: 'chief' },
      state: {
        threads: [THREAD],
        messages: [...HISTORY, memoryReceiptMessage()],
      },
    });

    await page.goto('/app');
    await expect(page.getByTestId('memory-receipt-view')).toBeVisible({ timeout: 15_000 });
    await mock.waitStreamsReady(true);
    await installShellWatch(page);

    await mock.emitConversation({ type: 'text_delta', text: '流式前半段，' });
    await expect(page.getByTestId('chief-streaming-text')).toContainText('流式前半段，');

    await page.getByTestId('memory-receipt-view').click();
    for (let i = 1; i <= 10; i += 1) {
      await mock.emitConversation({ type: 'text_delta', text: `中段${i}` });
      await delayMs(40);
    }

    await expect(page.getByTestId('memory-side-panel')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('li[data-memory-id="m-verify"]')).toBeVisible();
    await expect(page.getByTestId('chief-streaming-text')).toContainText('流式前半段，');
    await expect(page.getByTestId('chief-streaming-text')).toContainText('中段10');

    const watch = await readShellWatch(page);
    expect(watch.sawRouteLoading).toBe(false);
    expect(watch.shellDisconnected).toBe(false);
    expect(watch.sameShellNode).toBe(true);
  });

  test('T3.2 clicking 去看 channel mirror while 电脑 drawer is open keeps drawer mounted without here.pending blankout or presence disruption', async ({
    page,
  }) => {
    const hereGate = createDeferred();
    const projectThread = {
      ...THREAD,
      id: 'chief-proj-1',
      projectId: PROJECT.id,
      title: PROJECT.name,
    };
    const mock = await createWorkbenchMock(page, {
      state: {
        threads: [THREAD, projectThread],
        messages: [...HISTORY, channelMirrorMessage()],
        channels: {
          [PROJECT.id]: [
            { id: 'c1', role: 'assistant', content: '已进入 cairn 频道。', createdAt: BASE_NOW + 10 },
          ],
        },
      },
      gates: { '/api/teams/t1/machines/here': hereGate.promise },
    });

    await page.goto('/app');
    await expect(page.getByTestId('drawer-toggle')).toBeVisible({ timeout: 15_000 });
    await mock.waitStreamsReady(false);
    await page.getByTestId('drawer-toggle').click();
    await page.getByTestId('drawer-tab-computer').click();

    await expect(page.getByTestId('runner-switcher')).toBeVisible({ timeout: 2000 });
    await expect(page.getByTestId('drawer-body-computer').getByTestId('query-loading-delay')).toHaveCount(0);

    mock.resetCounts();
    await startDrawerFlashWatch(page, '[data-testid="drawer-body-computer"]');

    await page.locator('[data-testid="chief-channel-mirror"] a').click();
    await mock.emitTeam({
      type: 'machine_presence',
      machineId: READY_MACHINE.id,
      online: true,
      facets: ['strain'],
    });

    await expect(page).toHaveURL(/project=proj-1/);
    await expect(page.getByText('已进入 cairn 频道。')).toBeVisible();
    await expect(page.getByTestId('runner-switcher')).toBeVisible();
    const sample = await stopDrawerFlashWatch(page);

    expect(sample.swapAnimations).toEqual([]);
    expect(sample.minOpacity).toBe(1);
    expect(mock.fullCounts.get('/api/teams/t1/chief') ?? 0).toBe(0);
    hereGate.resolve();
  });

  test('T3.3 clicking 打开 artifact mid-stream during machine_presence strain burst keeps stream uninterrupted and artifact body non-blank', async ({
    page,
  }) => {
    await delayChunkAsset(page, 'artifact-panel', 400);
    const mock = await createWorkbenchMock(page, {
      activeRun: { phase: 'chief' },
      state: {
        threads: [THREAD],
        messages: [...HISTORY, inlineHtmlArtifactMessage()],
      },
    });

    await page.goto('/app');
    await expect(page.getByTestId('chat-artifact-html-open')).toBeVisible({ timeout: 15_000 });
    await mock.waitStreamsReady(true);
    mock.resetCounts();

    await mock.emitConversation({ type: 'text_delta', text: '报告生成中：' });
    await expect(page.getByTestId('chief-streaming-text')).toContainText('报告生成中：');

    await page.getByTestId('chat-artifact-html-open').click();
    await delayMs(90);

    const hasArtBodyDuringChunk = await page.evaluate(() => {
      const head = document.querySelector('[data-testid="artifact-panel-head"]');
      const panel = document.querySelector('[data-testid="artifact-panel"]');
      if (head === null || panel === null) return false;
      return (
        head.nextElementSibling !== null &&
        panel.querySelector(
          '[data-testid="artifact-body"], [data-testid="artifact-loading"], [aria-busy="true"], [role="status"]',
        ) !== null
      );
    });
    expect(hasArtBodyDuringChunk).toBe(true);

    for (let i = 1; i <= 6; i += 1) {
      await mock.emitConversation({ type: 'text_delta', text: `进度${i} ` });
      await mock.emitTeam({
        type: 'machine_presence',
        machineId: READY_MACHINE.id,
        online: true,
        facets: ['strain'],
      });
      await delayMs(50);
    }

    await expect(page.getByTestId('artifact-body')).toBeVisible({ timeout: 5000 });
    await expect(page.getByTestId('chief-streaming-text')).toContainText('进度6');
    expect(mock.counts.get('/api/teams/t1/chief') ?? 0).toBe(0);
    expect(mock.counts.get('/api/teams/t1/chief/threads') ?? 0).toBe(0);
  });
});

test.describe('Tier 4: Full Coordinator end-to-end realistic workflows', () => {
  test('T4.1 full Coordinator session: stream 20→21 rows with tables, 查看 memory, 查看 browser/电脑, 去看 channel, 打开 artifact, drawer cycling, 我 popover, and machine_presence burst isolation', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });

    await installPerfObservers(page);
    await installControllableDesktopHostStub(page);
    await delayChunkAsset(page, 'memory-panel', 300);
    await delayChunkAsset(page, 'artifact-panel', 300);

    const projectThread = {
      ...THREAD,
      id: 'chief-proj-1',
      projectId: PROJECT.id,
      title: PROJECT.name,
    };
    const seedMessages: Row[] = [
      ...makePopulatedMessages(16, true),
      memoryReceiptMessage('m17', BASE_NOW + 17_000),
      browserEntryMessage('m18', BASE_NOW + 18_000),
      channelMirrorMessage('m19', BASE_NOW + 19_000),
      inlineHtmlArtifactMessage('m20', BASE_NOW + 20_000),
    ];

    const mock = await createWorkbenchMock(page, {
      activeRun: { phase: 'chief' },
      state: {
        threads: [THREAD, projectThread],
        messages: seedMessages,
        channels: {
          [PROJECT.id]: [
            { id: 'c-s1', role: 'assistant', content: '项目频道就绪。', createdAt: BASE_NOW + 50 },
          ],
        },
      },
      computers: [runningBrowserComputer()],
    });

    await page.goto('/app');
    await expect(page.getByTestId('memory-receipt-view')).toBeVisible({ timeout: 15_000 });
    await mock.waitStreamsReady(true);
    await installShellWatch(page);

    await page.evaluate(() => {
      const tables = [...document.querySelectorAll('[data-testid="md-table"]')];
      window.__btnNodeRef = document.querySelector('[data-message-id="m20"]');
      window.__btnStreamCounters = {
        sidebarMutations: 0,
        historicalTableMutations: 0,
        tableWidth100vwCount: 0,
        observedTableCount: tables.length,
      };
      for (const table of tables) {
        new MutationObserver((records) => {
          if (window.__btnStreamCounters !== undefined) {
            window.__btnStreamCounters.historicalTableMutations += records.length;
          }
        }).observe(table, {
          attributes: true,
          attributeFilter: ['style', 'data-compact'],
          attributeOldValue: true,
          subtree: true,
        });
      }
    });

    for (let i = 1; i <= 15; i += 1) {
      await mock.emitConversation({ type: 'text_delta', text: `最终总结${i} ` });
      await delayMs(20);
    }
    const msg21: Row = {
      id: 'm21',
      role: 'assistant',
      content: '第 21 条最终回复已落盘。',
      createdAt: BASE_NOW + 21_000,
    };
    mock.state.messages.push(msg21);
    await mock.emitConversation({ type: 'message', message: msg21 });
    await expect(page.locator('[data-message-id="m21"]')).toBeVisible();

    const streamCheck = await page.evaluate(() => ({
      tableMutations: window.__btnStreamCounters?.historicalTableMutations ?? 0,
      sameNode20:
        window.__btnNodeRef !== null &&
        document.querySelector('[data-message-id="m20"]') === window.__btnNodeRef,
    }));
    expect(streamCheck.tableMutations).toBe(0);
    expect(streamCheck.sameNode20).toBe(true);

    await page.getByTestId('memory-receipt-view').click();
    await expect(page.getByTestId('memory-side-panel')).toBeVisible({ timeout: 5000 });
    await page.getByTestId('advanced-back').click();
    await expect(page.getByTestId('memory-side-panel')).toHaveCount(0);
    await expect(page).not.toHaveURL(/memories=/);
    await page.getByTestId('side-panel-close').click();
    await expect(page).not.toHaveURL(/pane=/);

    await page.getByTestId('chief-browser-entry-open').click();
    await expect(page.getByTestId('computers-tab')).toBeVisible({ timeout: 5000 });

    await startDrawerFlashWatch(page, '[data-testid^="drawer-body-"]');
    await page.getByTestId('drawer-tab-tasks').click();
    await page.getByTestId('drawer-tab-advanced').click();
    await page.getByTestId('drawer-tab-computer').click();
    const tabSample = await stopDrawerFlashWatch(page);
    expect(tabSample.swapAnimations).toEqual([]);
    expect(tabSample.minOpacity).toBe(1);

    await page.locator('[data-testid="chief-channel-mirror"] a').click();
    await expect(page.getByText('项目频道就绪。')).toBeVisible();
    await page.locator('.board-sidebar [data-slot="sidebar-nav-row"]').first().click();

    await page.getByTestId('chat-artifact-html-open').click();
    await expect(page.getByTestId('artifact-body')).toBeVisible({ timeout: 5000 });
    await page.getByTestId('artifact-close').click();
    await expect(page.getByTestId('artifact-panel')).toHaveCount(0);

    const accountBtn = page.getByTestId('sidebar-account');
    await accountBtn.hover();
    await delayMs(200);
    await expect
      .poll(() => page.evaluate(() => window.__btnHostPending ?? 0))
      .toBe(0);
    await page.evaluate(() => {
      window.__armHostStatusClickGate?.();
    });
    await accountBtn.click();
    const popover = page.getByTestId('sidebar-account-popover');
    await expect(popover).toBeVisible();
    const pBox0 = await popover.boundingBox();
    expect(pBox0).not.toBeNull();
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
    const pBox1 = await popover.boundingBox();
    expect(pBox1).not.toBeNull();
    expect(Math.abs((pBox1?.y ?? 0) - (pBox0?.y ?? 0))).toBeLessThanOrEqual(1);
    expect(Math.abs((pBox1?.height ?? 0) - (pBox0?.height ?? 0))).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');

    mock.resetCounts();
    await mock.emitTeam({
      type: 'machine_presence',
      machineId: READY_MACHINE.id,
      online: true,
      facets: ['strain'],
    });
    await delayMs(400);
    expect(mock.counts.get('/api/teams/t1/chief') ?? 0).toBe(0);

    const watch = await readShellWatch(page);
    const cls = await page.evaluate(() =>
      (window.__btnShifts ?? [])
        .filter((s) => !s.hadRecentInput)
        .reduce((sum, s) => sum + s.value, 0),
    );

    expect(watch.sawRouteLoading).toBe(false);
    expect(watch.shellDisconnected).toBe(false);
    expect(watch.sameShellNode).toBe(true);
    expect(cls).toBeLessThanOrEqual(0.05);
    expect(errors).toEqual([]);
  });

  test('T4.2 400ms slow-network heavy-workspace interactive tour holds CLS, rAF gap, Long Task, and zero-flash budgets', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await installPerfObservers(page);
    await delayChunkAsset(page, 'memory-panel', 400);
    await delayChunkAsset(page, 'machines-panel', 400);
    await delayChunkAsset(page, 'artifact-panel', 400);

    const projectThread = {
      ...THREAD,
      id: 'chief-proj-1',
      projectId: PROJECT.id,
      title: PROJECT.name,
    };
    const heavyTodos = Array.from({ length: 30 }, (_, i) => ({
      ...TASK,
      id: `heavy-todo-${i + 1}`,
      seqNum: i + 1,
      title: `慢网压测任务 #${i + 1}`,
    }));
    const heavyMessages: Row[] = [
      ...makePopulatedMessages(36, true),
      memoryReceiptMessage('heavy-mem', BASE_NOW + 40_000),
      channelMirrorMessage('heavy-mirror', BASE_NOW + 41_000),
      inlineHtmlArtifactMessage('heavy-art', BASE_NOW + 42_000),
    ];

    await createWorkbenchMock(page, {
      state: {
        threads: [THREAD, projectThread],
        messages: heavyMessages,
        todos: heavyTodos,
        channels: {
          [PROJECT.id]: [
            { id: 'heavy-c1', role: 'assistant', content: '慢网频道就绪。', createdAt: BASE_NOW + 1 },
          ],
        },
      },
      globalDelayMs: 400,
      delays: {
        '/api/teams/t1/machines/here': 1500,
      },
    });

    await page.goto('/app');
    await expect(page.getByTestId('memory-receipt-view')).toBeVisible({ timeout: 15_000 });
    const opsPerMs = await measureScriptThroughput(page);
    await installShellWatch(page);

    await page.evaluate(() => {
      window.__btnLongTasks = [];
      window.__btnShifts = [];
    });

    const rafProbe = page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          let last = performance.now();
          let maxGap = 0;
          const stopAt = last + 1_800;
          const step = (now: number) => {
            maxGap = Math.max(maxGap, now - last);
            last = now;
            if (now >= stopAt) {
              resolve(maxGap);
              return;
            }
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
    );

    await startDrawerFlashWatch(page, '[data-testid^="drawer-body-"]');

    await page.getByTestId('memory-receipt-view').click();
    await expect(page.getByTestId('memory-side-panel')).toBeVisible({ timeout: 6000 });

    await page.getByTestId('drawer-tab-computer').click();
    await expect(page.getByTestId('computers-tab')).toBeVisible({ timeout: 6000 });
    await expect(page.getByTestId('runner-switcher')).toBeVisible({ timeout: 1000 });

    await page.getByTestId('drawer-tab-tasks').click();
    await page.locator('[data-testid="chief-channel-mirror"] a').click();
    await expect(page.getByText('慢网频道就绪。')).toBeVisible({ timeout: 6000 });
    await page.locator('.board-sidebar [data-slot="sidebar-nav-row"]').first().click();

    await page.getByTestId('chat-artifact-html-open').click();
    await expect(page.getByTestId('artifact-body')).toBeVisible({ timeout: 6000 });

    const [maxRafGap, flashSample, watch, perf] = await Promise.all([
      rafProbe,
      stopDrawerFlashWatch(page),
      readShellWatch(page),
      page.evaluate(() => ({
        maxLongTask: (window.__btnLongTasks ?? []).reduce((m, t) => Math.max(m, t.duration), 0),
        cls: (window.__btnShifts ?? [])
          .filter((s) => !s.hadRecentInput)
          .reduce((sum, s) => sum + s.value, 0),
      })),
    ]);

    expect(watch.sawRouteLoading).toBe(false);
    expect(watch.shellDisconnected).toBe(false);
    expect(watch.sameShellNode).toBe(true);
    expect(flashSample.swapAnimations).toEqual([]);
    expect(flashSample.minOpacity).toBe(1);
    expect(perf.cls).toBeLessThanOrEqual(0.05);
    expect(perf.maxLongTask).toBeLessThanOrEqual(scaledBudgetMs(150, opsPerMs));
    expect(maxRafGap).toBeLessThanOrEqual(scaledBudgetMs(150, opsPerMs));
    expect(errors).toEqual([]);
  });
});
