import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chiefIdFormat } from '@cairn/shared';
import {
  type Browser,
  type BrowserContext,
  type CDPSession,
  chromium,
  type Page,
} from '@playwright/test';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../../apps/server/src/db/client.js';
import {
  build as buildTable,
  chiefMessage as chiefMessageTable,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  chiefTurnUsage as chiefTurnUsageTable,
  computer as computerTable,
  coordinatorInput as coordinatorInputTable,
  machine as machineTable,
  notification as notificationTable,
  project as projectTable,
  provider as providerTable,
  routingRule as routingRuleTable,
  secret as secretTable,
  session as sessionTable,
  team as teamTable,
  todo as todoTable,
} from '../../apps/server/src/db/schema.js';
import { seed } from '../../apps/server/src/db/seed.js';
import { spawnOwned } from '../../scripts/owned-process.mjs';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/test-tmpdir.mjs';

interface PragmaSnapshot {
  journalMode: string;
  synchronous: number;
  tempStore: number;
}

interface ExplainPlanCheck {
  table: string;
  query: string;
  details: string[];
}

interface LiveMetricRecord {
  workload: string;
  profile: string;
  bootToInteractiveMs: number | null;
  clickToInteractiveMs: number | null;
  jsRequestCount: number;
  totalJsTransferKB: number;
  http304Count: number;
  http200ApiCount: number;
  longTaskCount: number;
  maxLongTaskMs: number;
  cls: number;
  opacityZeroFlashCount: number;
  wholeAppUnmountCount: number;
  rafMaxGapMs: number;
  extra?: Record<string, number | string | boolean>;
}

interface BrowserTelemetrySnapshot {
  longTaskCount: number;
  maxLongTaskMs: number;
  cls: number;
  opacityZeroFlashCount: number;
  wholeAppUnmountCount: number;
  jsTransferBytes: number;
  historyOps: Array<{ op: string; pathname: string }>;
}

interface BootAssetsIndex {
  assetsDir: string;
  jsFiles: string[];
  fileTextCache: Map<string, string>;
  fileSizeCache: Map<string, number>;
}

interface WireStatusEvent {
  requestId: string;
  pathname: string;
  statusCode: number;
}

interface WireStatusTracker {
  startRecording: () => void;
  stopRecording: () => void;
  reset: () => void;
  events: () => WireStatusEvent[];
  waitForPath: (pathname: string, timeoutMs?: number) => Promise<WireStatusEvent | null>;
}

interface OxcParserModule {
  parseSync: (filename: string, sourceText: string, options: { sourceType: 'module' }) => unknown;
}

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const WEB_DIST_DIR = join(REPO_ROOT, 'apps/web/dist');
const SERVER_DIR = join(REPO_ROOT, 'apps/server');
const REFERENCE_OPS_PER_MS = 220_000;

const MEASURE_THROUGHPUT_SCRIPT = `(() => {
  const spin = (n, seed) => {
    let x = seed;
    for (let i = 0; i < n; i += 1) x = (x + Math.sqrt((i % 1009) + 1)) % 1000003;
    return x;
  };
  let sink = spin(200000, 1);
  const started = performance.now();
  let ops = 0;
  let elapsed = 0;
  do {
    sink += spin(20000, ops + 1);
    ops += 20000;
    elapsed = performance.now() - started;
  } while (elapsed < 100);
  return sink === 0 ? 0 : ops / elapsed;
})()`;

const PERF_INIT_SCRIPT = `(() => {
  window.__livePerf = {
    longTasks: [],
    shifts: [],
    opacityZeroFlashes: 0,
    wholeAppUnmounts: 0,
    historyOps: [],
    shellRef: null,
    observerInstalled: false,
  };
  const origPush = window.history.pushState.bind(window.history);
  const origReplace = window.history.replaceState.bind(window.history);
  const logNav = (op, url) => {
    try {
      const parsed = url == null ? new URL(window.location.href) : new URL(String(url), window.location.href);
      window.__livePerf.historyOps.push({ op, pathname: parsed.pathname });
    } catch {}
  };
  window.history.pushState = (data, unused, url) => {
    logNav('push', url);
    origPush(data, unused, url);
  };
  window.history.replaceState = (data, unused, url) => {
    logNav('replace', url);
    origReplace(data, unused, url);
  };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        window.__livePerf.longTasks.push(entry.duration);
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput && typeof entry.value === 'number') {
          window.__livePerf.shifts.push(entry.value);
        }
      }
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  window.addEventListener('animationstart', (ev) => {
    const name = ev.animationName || '';
    if (name === 'panel-tab-swap' || name === 'settings-pane-swap') {
      window.__livePerf.opacityZeroFlashes += 1;
    }
  }, true);
})();`;

const INSTALL_SHELL_OBSERVER_SCRIPT = `(() => {
  const lp = window.__livePerf;
  if (!lp || lp.observerInstalled) return;
  lp.observerInstalled = true;
  lp.shellRef = document.querySelector('.board-shell');
  new MutationObserver((records) => {
    if (lp.shellRef && !lp.shellRef.isConnected) {
      lp.wholeAppUnmounts += 1;
      lp.shellRef = document.querySelector('.board-shell');
    }
    for (const rec of records) {
      for (const node of rec.addedNodes) {
        if (node instanceof Element) {
          if (node.matches('[data-testid="route-loading"]') || node.querySelector('[data-testid="route-loading"]')) {
            lp.wholeAppUnmounts += 1;
          }
        }
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
})();`;

const READ_TELEMETRY_SCRIPT = `(() => {
  const lp = window.__livePerf || { longTasks: [], shifts: [], opacityZeroFlashes: 0, wholeAppUnmounts: 0, historyOps: [] };
  const maxLongTaskMs = lp.longTasks.reduce((m, d) => Math.max(m, d), 0);
  const cls = lp.shifts.reduce((s, v) => s + v, 0);
  const jsTransferBytes = performance
    .getEntriesByType('resource')
    .filter((entry) => typeof entry.name === 'string' && entry.name.includes('.js'))
    .reduce((sum, entry) => sum + (typeof entry.transferSize === 'number' ? entry.transferSize : 0), 0);
  return {
    longTaskCount: lp.longTasks.length,
    maxLongTaskMs: Math.round(maxLongTaskMs * 100) / 100,
    cls: Math.round(cls * 10000) / 10000,
    opacityZeroFlashCount: lp.opacityZeroFlashes,
    wholeAppUnmountCount: lp.wholeAppUnmounts,
    jsTransferBytes,
    historyOps: lp.historyOps,
  };
})()`;

const RESET_HISTORY_AND_PERF_SCRIPT = `(() => {
  if (!window.__livePerf) return;
  window.__livePerf.longTasks = [];
  window.__livePerf.shifts = [];
  window.__livePerf.opacityZeroFlashes = 0;
  window.__livePerf.wholeAppUnmounts = 0;
  window.__livePerf.historyOps = [];
})()`;

function measureRafGapScript(durationMs: number): string {
  return `new Promise((resolve) => {
    let last = performance.now();
    let maxGap = 0;
    const stopAt = last + ${durationMs};
    const tick = (now) => {
      maxGap = Math.max(maxGap, now - last);
      last = now;
      if (now >= stopAt) {
        resolve(Math.round(maxGap * 100) / 100);
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOxcParserModule(value: unknown): value is OxcParserModule {
  return isRecord(value) && typeof value.parseSync === 'function';
}

function loadOxcParser(): OxcParserModule {
  const rootRequire = createRequire(join(REPO_ROOT, 'package.json'));
  const loaded: unknown = rootRequire('oxc-parser');
  if (!isOxcParserModule(loaded)) {
    throw new Error('Failed to load oxc-parser parseSync from workspace root');
  }
  return loaded;
}

const oxcParser = loadOxcParser();

function scaledBudgetMs(
  baseMs: number,
  opsPerMs: number,
  referenceOpsPerMs = REFERENCE_OPS_PER_MS,
): number {
  if (!Number.isFinite(opsPerMs) || opsPerMs <= 0) return baseMs;
  return baseMs * Math.max(1, referenceOpsPerMs / opsPerMs);
}

function readString(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  return typeof val === 'string' ? val : null;
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * ratio)));
  return sorted[idx] ?? 0;
}

function emitLiveMetric(record: LiveMetricRecord): void {
  const line = `[PERF_LIVE_METRIC] ${JSON.stringify(record)}`;
  console.log(line);
  const outPath = process.env.CAIRN_PERF_METRICS_OUT;
  if (typeof outPath === 'string' && outPath.length > 0) {
    appendFileSync(outPath, `${JSON.stringify(record)}\n`, 'utf8');
  }
}

function loadBootAssetsIndex(): BootAssetsIndex {
  const assetsDir = join(WEB_DIST_DIR, 'assets');
  const jsFiles = readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
  const fileTextCache = new Map<string, string>();
  const fileSizeCache = new Map<string, number>();
  for (const name of jsFiles) {
    const full = join(assetsDir, name);
    fileSizeCache.set(name, statSync(full).size);
  }
  return { assetsDir, jsFiles, fileTextCache, fileSizeCache };
}

function readAssetText(index: BootAssetsIndex, fileName: string): string {
  const cached = index.fileTextCache.get(fileName);
  if (cached !== undefined) return cached;
  const text = readFileSync(join(index.assetsDir, fileName), 'utf8');
  index.fileTextCache.set(fileName, text);
  return text;
}

function findChunkByPrefix(index: BootAssetsIndex, prefix: string): string {
  const re = new RegExp(`^${prefix}-[A-Za-z0-9_-]+\\.js$`);
  const matches = index.jsFiles.filter((name) => re.test(name));
  if (matches.length === 0) {
    throw new Error(`Chunk not found for prefix ${prefix} in ${index.assetsDir}`);
  }
  matches.sort((a, b) => (index.fileSizeCache.get(b) ?? 0) - (index.fileSizeCache.get(a) ?? 0));
  return matches[0] ?? '';
}

function extractRelativeStaticImports(fileName: string, text: string): string[] {
  const parsed = oxcParser.parseSync(fileName, text, { sourceType: 'module' });
  if (!isRecord(parsed) || !isRecord(parsed.module)) return [];
  const targets: string[] = [];
  const recordRequest = (req: unknown) => {
    if (!isRecord(req)) return;
    const spec = readString(req, 'value');
    if (spec?.startsWith('./') && spec.endsWith('.js')) {
      targets.push(spec.slice(2));
    }
  };
  if (Array.isArray(parsed.module.staticImports)) {
    for (const imp of parsed.module.staticImports) {
      if (isRecord(imp)) recordRequest(imp.moduleRequest);
    }
  }
  if (Array.isArray(parsed.module.staticExports)) {
    for (const exp of parsed.module.staticExports) {
      if (isRecord(exp) && Array.isArray(exp.entries)) {
        for (const entry of exp.entries) {
          if (isRecord(entry)) recordRequest(entry.moduleRequest);
        }
      }
    }
  }
  return targets;
}

function collectTransitiveStaticChunks(index: BootAssetsIndex, entryFile: string): string[] {
  const visited = new Set<string>();
  const queue: string[] = [entryFile];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    const full = join(index.assetsDir, current);
    if (!existsSync(full)) continue;
    const text = readAssetText(index, current);
    for (const target of extractRelativeStaticImports(current, text)) {
      if (!visited.has(target)) {
        queue.push(target);
      }
    }
  }
  return [...visited];
}

function parseExplainRows(rows: unknown[]): string[] {
  return rows.flatMap((row) => {
    if (isRecord(row) && typeof row.detail === 'string') return [row.detail];
    return [];
  });
}

function createLargeJsonlStreamContent(buildId: string, now: number): string {
  const lines: string[] = [];
  const padding = 'x'.repeat(520);
  for (let i = 1; i <= 480; i += 1) {
    lines.push(
      JSON.stringify({
        globalSeq: i,
        epoch: 1,
        seq: i,
        at: now - (500 - i) * 1000,
        kind: 'output',
        payload: { stream: 'stdout', text: `step ${i} ${buildId} ${padding}` },
      }),
    );
  }
  lines.push(
    JSON.stringify({
      globalSeq: 481,
      epoch: 1,
      seq: 481,
      at: now - 500,
      kind: 'error',
      payload: { message: `Simulated archived failure for ${buildId}` },
    }),
  );
  return `${lines.join('\n')}\n`;
}

function seedProdScaleWorkspace(scratchDir: string): {
  teamId: string;
  userId: string;
  primaryThreadId: string;
  pragmaSnapshot: PragmaSnapshot;
  explainPlans: ExplainPlanCheck[];
} {
  const dbPath = join(scratchDir, 'server', 'server.db');
  const streamsDir = join(scratchDir, 'streams');
  const skillsDir = join(scratchDir, 'skills');
  const serverAccountsDir = join(scratchDir, 'server', 'server-accounts');
  mkdirSync(streamsDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(serverAccountsDir, { recursive: true });

  const opened = openDbWithHandle(dbPath);
  const now = Date.now();
  const seeded = seed(opened.db);
  const teamId = seeded.team.id;
  const userId = seeded.user.id;
  const chiefId = chiefIdFormat(userId, teamId);
  const primaryThreadId = 'chief-perf-primary';

  const journalRaw = opened.sqlite.pragma('journal_mode', { simple: true });
  const syncRaw = opened.sqlite.pragma('synchronous', { simple: true });
  const tempRaw = opened.sqlite.pragma('temp_store', { simple: true });
  const pragmaSnapshot: PragmaSnapshot = {
    journalMode: String(journalRaw).toLowerCase(),
    synchronous: Number(syncRaw),
    tempStore: Number(tempRaw),
  };

  const seedTx = opened.sqlite.transaction(() => {
    opened.db
      .insert(chiefTable)
      .values({
        id: chiefId,
        userId,
        teamId,
        watches: [],
        wakes: [],
        lastTurnAt: now - 10_000,
        createdAt: now - 86_400_000,
        tz: 'UTC',
      })
      .run();

    const providerSpecs = [
      {
        id: 'prov-anthropic',
        providerId: 'anthropic',
        label: 'Anthropic',
        model: 'claude-sonnet-4-5',
        api: 'anthropic-messages' as const,
      },
      {
        id: 'prov-openai',
        providerId: 'openai',
        label: 'OpenAI',
        model: 'gpt-5',
        api: 'openai-completions' as const,
      },
      {
        id: 'prov-google',
        providerId: 'google',
        label: 'Google',
        model: 'gemini-2.5-pro',
        api: 'openai-completions' as const,
      },
      {
        id: 'prov-deepseek',
        providerId: 'deepseek',
        label: 'DeepSeek',
        model: 'deepseek-r1',
        api: 'openai-completions' as const,
      },
      {
        id: 'prov-xai',
        providerId: 'xai',
        label: 'xAI',
        model: 'grok-3',
        api: 'openai-completions' as const,
      },
      {
        id: 'prov-openrouter',
        providerId: 'openrouter',
        label: 'OpenRouter',
        model: 'claude-sonnet-4-5',
        api: 'openai-completions' as const,
      },
    ];
    for (let i = 0; i < providerSpecs.length; i += 1) {
      const spec = providerSpecs[i];
      if (spec === undefined) continue;
      opened.db
        .insert(providerTable)
        .values({
          id: spec.id,
          teamId,
          kind: 'custom',
          providerId: spec.providerId,
          label: spec.label,
          baseUrl: `http://127.0.0.1:9/v1/${spec.providerId}`,
          api: spec.api,
          authHeader: true,
          compat: {},
          models: [{ id: spec.model, name: spec.model }],
          createdBy: userId,
          createdAt: now - 86_400_000 + i * 1000,
          updatedAt: now - 86_400_000 + i * 1000,
        })
        .run();
    }

    opened.db
      .insert(routingRuleTable)
      .values({
        id: 'rule-perf-coordinator',
        teamId,
        use: 'coordinator',
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        createdAt: now - 86_400_000,
        updatedAt: now - 86_400_000,
      })
      .run();

    const machineIds = ['mach-perf-1', 'mach-perf-2', 'mach-perf-3'];
    for (let i = 0; i < machineIds.length; i += 1) {
      const mid = machineIds[i] ?? `mach-perf-${i + 1}`;
      opened.db
        .insert(machineTable)
        .values({
          id: mid,
          teamId,
          name: i === 0 ? 'perf-primary-mac' : `perf-runner-${i + 1}`,
          online: i < 2,
          kind: i === 0 ? 'local' : 'remote',
          lastSeenAt: now - i * 5_000,
        })
        .run();
    }

    const projectIds: string[] = [];
    for (let i = 1; i <= 8; i += 1) {
      const pid = `proj-perf-${i}`;
      projectIds.push(pid);
      opened.db
        .insert(projectTable)
        .values({
          id: pid,
          name: `PerfProject-${i}`,
          teamId,
          repoKind: 'hosted',
          repoName: `perf-project-${i}`,
        })
        .run();
    }

    const threadIds: string[] = [primaryThreadId];
    opened.db
      .insert(chiefThreadTable)
      .values({
        id: primaryThreadId,
        chiefId,
        userId,
        teamId,
        projectId: null,
        title: 'Coordinator',
        createdAt: now - 86_400_000,
        updatedAt: now - 10_000,
        lastTurnAt: now - 10_000,
        sessionRuntime: 'pi',
        sessionId: 'sess-perf-primary',
        sessionOpenedAt: now - 86_400_000,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();

    for (let i = 0; i < projectIds.length; i += 1) {
      const pid = projectIds[i] ?? 'proj-perf-1';
      const tid = `chief-perf-chan-${i + 1}`;
      threadIds.push(tid);
      opened.db
        .insert(chiefThreadTable)
        .values({
          id: tid,
          chiefId,
          userId,
          teamId,
          projectId: pid,
          title: `PerfProject-${i + 1}`,
          createdAt: now - 80_000_000 + i * 1000,
          updatedAt: now - 50_000 + i * 1000,
          lastTurnAt: now - 50_000 + i * 1000,
          sessionRuntime: 'pi',
          sessionId: `sess-perf-chan-${i + 1}`,
          sessionOpenedAt: now - 80_000_000 + i * 1000,
          toolDefHashes: {},
          toolResultHashes: {},
        })
        .run();
    }

    for (let i = 1; i <= 17; i += 1) {
      const tid = `chief-perf-arch-${i}`;
      threadIds.push(tid);
      opened.db
        .insert(chiefThreadTable)
        .values({
          id: tid,
          chiefId,
          userId,
          teamId,
          projectId: null,
          title: `Archived Thread ${i}`,
          createdAt: now - 200_000_000 + i * 1000,
          updatedAt: now - 100_000_000 + i * 1000,
          lastTurnAt: now - 100_000_000 + i * 1000,
          sessionRuntime: 'pi',
          sessionId: `sess-perf-arch-${i}`,
          sessionOpenedAt: now - 200_000_000 + i * 1000,
          archivedAt: now - 90_000_000 + i * 1000,
          toolDefHashes: {},
          toolResultHashes: {},
        })
        .run();
    }

    for (let i = 1; i <= 3000; i += 1) {
      const targetThread =
        i > 2940 ? primaryThreadId : (threadIds[i % threadIds.length] ?? primaryThreadId);
      const role = i % 2 === 0 ? ('assistant' as const) : ('user' as const);
      opened.db
        .insert(chiefMessageTable)
        .values({
          id: `cmsg-perf-${i}`,
          threadId: targetThread,
          role,
          content:
            role === 'user'
              ? `历史请求 ${i}：检查性能热点与接口缓存状态`
              : `历史回复 ${i}：已完成检查，数据规模验证通过。`,
          createdAt: now - (3100 - i) * 1000,
        })
        .run();
    }

    for (let i = 1; i <= 600; i += 1) {
      const consumed = i <= 590;
      opened.db
        .insert(coordinatorInputTable)
        .values({
          id: `cinput-perf-${i}`,
          threadId: primaryThreadId,
          stepId: `step-cinput-${i}`,
          kind: 'initial',
          ownerMessageIds: [`cmsg-perf-${i}`],
          content: `Coordinator input payload ${i}`,
          conversationId: primaryThreadId,
          state: consumed ? 'consumed' : 'released',
          attempt: 1,
          entryId: consumed ? `entry-perf-${i}` : null,
          createdAt: now - (610 - i) * 1000,
        })
        .run();
    }

    for (let i = 1; i <= 499; i += 1) {
      const tid = threadIds[i % 9] ?? primaryThreadId;
      const ts = now - (520 - i) * 60_000;
      opened.db
        .insert(chiefTurnUsageTable)
        .values({
          stepId: `step-usage-${i}`,
          threadId: tid,
          model: 'anthropic/claude-sonnet-4-5',
          input: 4000 + (i % 500),
          output: 300 + (i % 100),
          cacheRead: 8000,
          cacheWrite: 1000,
          cacheWrite1h: 0,
          contextTokens: 12_000,
          contextWindow: 200_000,
          createdAt: ts,
          firstReportAt: ts,
        })
        .run();
    }

    opened.db
      .insert(chiefTurnUsageTable)
      .values({
        stepId: 'step-usage-latest-warm',
        threadId: primaryThreadId,
        model: 'anthropic/claude-sonnet-4-5',
        input: 12_000,
        output: 450,
        cacheRead: 14_000,
        cacheWrite: 2_500,
        cacheWrite1h: 0,
        contextTokens: 18_500,
        contextWindow: 200_000,
        createdAt: now - 10_000,
        firstReportAt: now - 10_000,
      })
      .run();

    for (let i = 1; i <= 30; i += 1) {
      const pid = projectIds[i % projectIds.length] ?? 'proj-perf-1';
      opened.db
        .insert(todoTable)
        .values({
          id: `todo-active-${i}`,
          teamId,
          projectId: pid,
          title: `Active Perf Task #${i}`,
          spec: `Verify active task handling ${i}`,
          phase: i % 3 === 0 ? 'building' : 'todo',
          phaseAt: now - i * 10_000,
          seqNum: i,
          orderIndex: i,
          output: 'code',
        })
        .run();
    }

    for (let i = 1; i <= 120; i += 1) {
      const pid = projectIds[i % projectIds.length] ?? 'proj-perf-1';
      const isFailed = i <= 40;
      const todoId = `todo-arch-${i}`;
      const buildId = isFailed ? `perf-arch-fail-${i}` : `perf-arch-done-${i}`;
      opened.db
        .insert(todoTable)
        .values({
          id: todoId,
          teamId,
          projectId: pid,
          title: isFailed ? `Archived Failed Task #${i}` : `Archived Done Task #${i}`,
          spec: `Archived task spec ${i}`,
          phase: isFailed ? 'failed' : 'done',
          phaseAt: now - 3 * 86_400_000 - i * 1000,
          archivedAt: now - 2 * 86_400_000 - i * 1000,
          seqNum: 30 + i,
          orderIndex: 30 + i,
          latestBuildId: buildId,
          lastRunAt: now - 3 * 86_400_000 - i * 1000,
          output: 'code',
        })
        .run();

      if (isFailed) {
        opened.db
          .insert(buildTable)
          .values({
            id: buildId,
            todoId,
            withPlan: false,
            triggerSource: 'user',
            errorMessage: `Simulated failure ${i}`,
            retryAttempt: 1,
            retryStreak: 1,
            createdAt: now - 3 * 86_400_000 - i * 1000,
          })
          .run();

        opened.db
          .insert(sessionTable)
          .values({
            id: buildId,
            teamId,
            kind: 'worker',
            runtime: 'pi',
            machineId: machineIds[0] ?? 'mach-perf-1',
            projectId: pid,
            status: 'failed',
            runEpoch: 1,
            nextGlobalSeq: 482,
            epochCursors: { '1': 481 },
            createdAt: now - 3 * 86_400_000 - i * 1000,
            updatedAt: now - 3 * 86_400_000 - i * 500,
            closedAt: now - 3 * 86_400_000 - i * 500,
          })
          .run();
      }
    }

    for (let i = 1; i <= 400; i += 1) {
      opened.db
        .insert(notificationTable)
        .values({
          id: `notif-perf-${i}`,
          teamId,
          userId,
          type: 'todo_done',
          entityId: `todo-active-${(i % 30) + 1}`,
          entityRef: {
            title: `Active Perf Task #${(i % 30) + 1}`,
            projectId: projectIds[i % projectIds.length] ?? 'proj-perf-1',
            seqNum: (i % 30) + 1,
          },
          agentName: 'Coordinator',
          readAt: i <= 350 ? now - i * 1000 : null,
          createdAt: now - (410 - i) * 1000,
          channels: ['in_app'],
          deliveryStatus: i <= 350 ? 'read' : 'none',
        })
        .run();
    }

    for (let i = 1; i <= 12; i += 1) {
      opened.db
        .insert(computerTable)
        .values({
          id: `comp-perf-${i}`,
          teamId,
          scope: 'private',
          scopeKey: `perf-scope-${i}`,
          machineId: machineIds[i % machineIds.length] ?? 'mach-perf-1',
          kind: i % 2 === 0 ? 'desktop' : 'browser',
          providerRef: `ref-perf-${i}`,
          state: 'stopped',
          createdAt: now - 3_600_000 + i * 1000,
          updatedAt: now - 3_600_000 + i * 1000,
        })
        .run();
    }

    for (let i = 1; i <= 40; i += 1) {
      opened.db
        .insert(secretTable)
        .values({
          id: `sec-perf-${i}`,
          teamId,
          projectId: null,
          name: `PERF_SECRET_${String(i).padStart(2, '0')}`,
          description: `Seeded perf secret ${i}`,
          valueCipher: null,
          delivery: 'plaintext',
          httpOrigin: null,
          httpHeader: null,
          httpTemplate: null,
          policyRevision: 1,
          updatedAt: now - i * 1000,
        })
        .run();
    }

    const decoyTeamId = 'zzz-team-perf-decoy';
    const decoyChiefId = chiefIdFormat(userId, decoyTeamId);
    const decoyProjectId = 'zzz-proj-perf-decoy';
    const decoyMachineId = 'zzz-mach-perf-decoy';
    opened.db
      .insert(teamTable)
      .values({
        id: decoyTeamId,
        name: 'Decoy Perf Team',
        createdAt: now - 100_000_000,
        plan: 'free',
      })
      .run();
    opened.db
      .insert(chiefTable)
      .values({
        id: decoyChiefId,
        userId,
        teamId: decoyTeamId,
        watches: [],
        wakes: [],
        lastTurnAt: now - 100_000,
        createdAt: now - 100_000_000,
        tz: 'UTC',
      })
      .run();
    opened.db
      .insert(projectTable)
      .values({
        id: decoyProjectId,
        name: 'DecoyPerfProject',
        teamId: decoyTeamId,
        repoKind: 'hosted',
        repoName: 'decoy-perf-project',
      })
      .run();
    opened.db
      .insert(machineTable)
      .values({
        id: decoyMachineId,
        teamId: decoyTeamId,
        name: 'decoy-runner',
        online: false,
        kind: 'remote',
        lastSeenAt: now - 60_000,
      })
      .run();
    for (let i = 1; i <= 180; i += 1) {
      opened.db
        .insert(todoTable)
        .values({
          id: `decoy-todo-${i}`,
          teamId: decoyTeamId,
          projectId: decoyProjectId,
          title: `Decoy Task #${i}`,
          spec: `Decoy spec ${i}`,
          phase: 'todo',
          phaseAt: now - i * 1000,
          seqNum: i,
          orderIndex: i,
          output: 'code',
        })
        .run();
    }
    for (let i = 1; i <= 30; i += 1) {
      opened.db
        .insert(chiefThreadTable)
        .values({
          id: `decoy-thread-${i}`,
          chiefId: decoyChiefId,
          userId,
          teamId: decoyTeamId,
          projectId: null,
          title: `Decoy Thread ${i}`,
          createdAt: now - 100_000_000 + i * 1000,
          updatedAt: now - 90_000_000 + i * 1000,
          lastTurnAt: now - 90_000_000 + i * 1000,
          sessionRuntime: 'pi',
          sessionId: `sess-decoy-${i}`,
          sessionOpenedAt: now - 100_000_000 + i * 1000,
          archivedAt: now - 80_000_000 + i * 1000,
          toolDefHashes: {},
          toolResultHashes: {},
        })
        .run();
    }
    for (let i = 1; i <= 15; i += 1) {
      opened.db
        .insert(computerTable)
        .values({
          id: `decoy-comp-${i}`,
          teamId: decoyTeamId,
          scope: 'private',
          scopeKey: `decoy-scope-${i}`,
          machineId: decoyMachineId,
          kind: 'browser',
          providerRef: `decoy-ref-${i}`,
          state: 'stopped',
          createdAt: now - 3_600_000 + i * 1000,
          updatedAt: now - 3_600_000 + i * 1000,
        })
        .run();
    }
    for (let i = 1; i <= 8; i += 1) {
      opened.db
        .insert(providerTable)
        .values({
          id: `decoy-prov-${i}`,
          teamId: decoyTeamId,
          kind: 'custom',
          providerId: `decoy-provider-${i}`,
          label: `Decoy Provider ${i}`,
          baseUrl: `http://127.0.0.1:9/v1/decoy-${i}`,
          api: 'openai-completions',
          authHeader: true,
          compat: {},
          models: [{ id: `decoy-model-${i}`, name: `decoy-model-${i}` }],
          createdBy: userId,
          createdAt: now - 86_400_000 + i * 1000,
          updatedAt: now - 86_400_000 + i * 1000,
        })
        .run();
    }
    for (let i = 1; i <= 50; i += 1) {
      opened.db
        .insert(secretTable)
        .values({
          id: `decoy-sec-${i}`,
          teamId: decoyTeamId,
          projectId: null,
          name: `DECOY_SECRET_${String(i).padStart(2, '0')}`,
          description: `Decoy secret ${i}`,
          valueCipher: null,
          delivery: 'plaintext',
          httpOrigin: null,
          httpHeader: null,
          httpTemplate: null,
          policyRevision: 1,
          updatedAt: now - i * 1000,
        })
        .run();
    }
  });

  seedTx();

  for (let i = 1; i <= 40; i += 1) {
    const buildId = `perf-arch-fail-${i}`;
    writeFileSync(
      join(streamsDir, `${buildId}.jsonl`),
      createLargeJsonlStreamContent(buildId, now),
      'utf8',
    );
  }

  const skillSources: Record<string, unknown> = {};
  const extraDocBody = `${'# Reference Section\n\nPerformance seed documentation content.\n'.repeat(160)}`;
  for (let i = 1; i <= 25; i += 1) {
    const skillId = `perf-skill-${String(i).padStart(2, '0')}`;
    const dir = join(skillsDir, skillId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${skillId}\ndescription: Perf seeded skill ${i}\n---\n\nSkill body for ${skillId}.\n`,
      'utf8',
    );
    writeFileSync(join(dir, 'reference-a.md'), extraDocBody, 'utf8');
    writeFileSync(join(dir, 'reference-b.md'), extraDocBody, 'utf8');
    skillSources[skillId] = {
      skillId,
      kind: 'localPath',
      ref: `/tmp/perf-origin/${skillId}`,
      importedAt: now - 86_400_000,
      refreshedAt: null,
      teamId,
      installedHash: `seedhash-${skillId}`,
    };
  }
  writeFileSync(
    join(scratchDir, 'server', 'skill-sources.json'),
    `${JSON.stringify({ version: 1, sources: skillSources }, null, 2)}\n`,
    'utf8',
  );

  const serverAccountsStatePath = join(serverAccountsDir, 'state.json');
  writeFileSync(
    serverAccountsStatePath,
    `${JSON.stringify(
      {
        version: 1,
        deviceId: 'perf-seed-device',
        vendors: {
          codex: {
            activeAccountId: 'acct_codex_1',
            order: ['acct_codex_1'],
            accounts: {
              acct_codex_1: {
                id: 'acct_codex_1',
                label: 'Codex Seed',
                identity: 'codex@seed.local',
                paused: false,
              },
            },
          },
          xai: {
            activeAccountId: 'acct_xai_1',
            order: ['acct_xai_1'],
            accounts: {
              acct_xai_1: {
                id: 'acct_xai_1',
                label: 'xAI Seed',
                identity: 'xai@seed.local',
                paused: false,
              },
            },
          },
          copilot: {
            activeAccountId: 'acct_copilot_1',
            order: ['acct_copilot_1'],
            accounts: {
              acct_copilot_1: {
                id: 'acct_copilot_1',
                label: 'Copilot Seed',
                identity: 'copilot@seed.local',
                paused: false,
              },
            },
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  chmodSync(serverAccountsStatePath, 0o600);

  const accountAuthFixtures: Array<{ vendor: string; id: string; content: unknown }> = [
    {
      vendor: 'codex',
      id: 'acct_codex_1',
      content: {
        'openai-codex': {
          type: 'oauth',
          access: 'seed-tok',
          refresh: 'seed-ref',
          expires: now + 86_400_000,
        },
      },
    },
    {
      vendor: 'xai',
      id: 'acct_xai_1',
      content: {
        xai: {
          type: 'api_key',
          key: 'xai-seed-key',
        },
      },
    },
    {
      vendor: 'copilot',
      id: 'acct_copilot_1',
      content: {
        'github-copilot': {
          type: 'oauth',
          access: 'seed-tok',
          refresh: 'seed-ref',
          expires: now + 86_400_000,
        },
      },
    },
  ];
  for (const fixture of accountAuthFixtures) {
    const acctDir = join(serverAccountsDir, fixture.vendor, fixture.id);
    mkdirSync(acctDir, { recursive: true });
    const authPath = join(acctDir, 'auth.json');
    writeFileSync(authPath, `${JSON.stringify(fixture.content, null, 2)}\n`, 'utf8');
    chmodSync(authPath, 0o600);
  }

  writeFileSync(join(scratchDir, 'mcp.json'), `${JSON.stringify({ mcpServers: {} })}\n`, 'utf8');

  const hotQueries: Array<{ table: string; sqlText: string; params: unknown[] }> = [
    {
      table: 'build',
      sqlText:
        'SELECT id, todoId, createdAt, errorMessage FROM build WHERE todoId = ? ORDER BY createdAt ASC',
      params: ['todo-arch-1'],
    },
    {
      table: 'todo',
      sqlText: 'SELECT id FROM todo WHERE teamId = ? AND archivedAt IS NULL ORDER BY seqNum ASC',
      params: [teamId],
    },
    {
      table: 'chief_thread',
      sqlText: 'SELECT id FROM chief_thread WHERE teamId = ? AND archivedAt IS NULL',
      params: [teamId],
    },
    {
      table: 'chief_message',
      sqlText: 'SELECT id FROM chief_message WHERE createdAt > ? LIMIT 1',
      params: [now - 60_000],
    },
    {
      table: 'chief_turn_usage',
      sqlText: 'SELECT stepId, model, firstReportAt FROM chief_turn_usage WHERE firstReportAt >= ?',
      params: [now - 3_600_000],
    },
    {
      table: 'coordinator_input',
      sqlText: "SELECT id FROM coordinator_input WHERE state = 'pending' LIMIT 1",
      params: [],
    },
    {
      table: 'notification',
      sqlText:
        'SELECT DISTINCT entityId FROM notification WHERE teamId = ? AND userId = ? AND readAt IS NULL',
      params: [teamId, userId],
    },
    {
      table: 'computer',
      sqlText: 'SELECT id FROM computer WHERE teamId = ?',
      params: [teamId],
    },
    {
      table: 'provider',
      sqlText: 'SELECT id FROM provider WHERE teamId = ? ORDER BY createdAt ASC',
      params: [teamId],
    },
    {
      table: 'secret',
      sqlText: 'SELECT id FROM secret WHERE teamId = ? ORDER BY name ASC',
      params: [teamId],
    },
  ];

  const explainPlans: ExplainPlanCheck[] = hotQueries.map(({ table, sqlText, params }) => {
    const rawRows = opened.sqlite.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...params);
    return {
      table,
      query: sqlText,
      details: parseExplainRows(rawRows),
    };
  });

  opened.close();

  return {
    teamId,
    userId,
    primaryThreadId,
    pragmaSnapshot,
    explainPlans,
  };
}

function buildIsolatedServerEnv(scratchDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: '0',
    HOST: '127.0.0.1',
    CAIRN_AUTH: 'off',
    CAIRN_HOME: scratchDir,
    CAIRN_SKILLS_DIR: join(scratchDir, 'skills'),
    CAIRN_MCP_CONFIG: join(scratchDir, 'mcp.json'),
    CAIRN_AGENT_IMPORT_HOME: join(scratchDir, 'no-agent-config'),
    PI_CODING_AGENT_DIR: join(scratchDir, 'pi'),
    CAIRN_WEB_DIR: WEB_DIST_DIR,
    NODE_ENV: 'production',
    VITEST: '1',
    LOG_LEVEL: 'info',
    CAIRN_DISABLE_EXTERNAL_CONNECTORS: '1',
    CAIRN_SIGNAL_URL: 'off',
    CAIRN_WEBRTC_ICE_SERVERS: 'off',
  };
  delete env.CAIRN_MDNS;
  delete env.CAIRN_REQUIRE_TOKEN;
  return env;
}

async function startLiveServer(scratchDir: string): Promise<{
  owned: ReturnType<typeof spawnOwned>;
  baseUrl: string;
  port: number;
}> {
  const useDist = process.env.CAIRN_E2E_SERVER_ENTRY === 'dist';
  const args = useDist ? [join(SERVER_DIR, 'dist/index.mjs')] : ['--import', 'tsx', 'src/index.ts'];
  const owned = spawnOwned(process.execPath, args, {
    cwd: SERVER_DIR,
    env: buildIsolatedServerEnv(scratchDir),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let logs = '';
  let resolvedPort: number | null = null;
  let onPortFound: ((port: number) => void) | null = null;

  const portPromise = new Promise<number>((resolvePort, rejectPort) => {
    onPortFound = resolvePort;
    owned.child.once('exit', (code, signal) => {
      if (resolvedPort === null) {
        rejectPort(
          new Error(
            `Live server exited prematurely (code=${String(code)}, signal=${String(signal)}):\n${logs}`,
          ),
        );
      }
    });
  });

  const inspectChunk = (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    logs += text;
    if (resolvedPort !== null) return;
    const match = /cairn-server online at http:\/\/127\.0\.0\.1:(\d+)\/app/.exec(logs);
    if (match?.[1] !== undefined) {
      resolvedPort = Number(match[1]);
      onPortFound?.(resolvedPort);
      return;
    }
    for (const line of text.split('\n')) {
      if (!line.trim().startsWith('{')) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed) && typeof parsed.port === 'number' && parsed.port > 0) {
          const msg = readString(parsed, 'msg') ?? '';
          if (msg.includes('cairn-server online')) {
            resolvedPort = parsed.port;
            onPortFound?.(resolvedPort);
            return;
          }
        }
      } catch {}
    }
  };

  owned.child.stdout.on('data', inspectChunk);
  owned.child.stderr?.on('data', inspectChunk);

  const timeoutCtrl = new AbortController();
  let startupSettled = false;
  const timeoutPromise = delay(30_000, undefined, { signal: timeoutCtrl.signal }).then(
    () => {
      throw new Error(`Timed out waiting for live server startup:\n${logs}`);
    },
    (err: unknown) => {
      if (startupSettled) return -1;
      throw err;
    },
  );
  try {
    const port = await Promise.race([portPromise, timeoutPromise]);
    startupSettled = true;
    timeoutCtrl.abort();
    const baseUrl = `http://127.0.0.1:${port}`;

    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const res = await fetch(`${baseUrl}/api/user/me`);
        if (res.status === 200) return { owned, baseUrl, port };
      } catch {}
      await delay(100);
    }
    throw new Error(
      `Live server bound on ${baseUrl} but /api/user/me never returned 200:\n${logs}`,
    );
  } catch (err) {
    startupSettled = true;
    timeoutCtrl.abort();
    await owned.stop();
    throw err;
  }
}

function attachWireStatusTracker(cdp: CDPSession): WireStatusTracker {
  const requestPaths = new Map<string, string>();
  const pendingExtra = new Map<string, Array<{ statusCode: number; recording: boolean }>>();
  const recorded: WireStatusEvent[] = [];
  const waiters: Array<{
    pathname: string;
    resolve: (event: WireStatusEvent) => void;
  }> = [];
  let recording = true;

  const emitStatus = (
    requestId: string,
    pathname: string,
    statusCode: number,
    shouldRecord: boolean,
  ): void => {
    const event: WireStatusEvent = {
      requestId,
      pathname,
      statusCode,
    };
    if (shouldRecord) {
      recorded.push(event);
    }
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      if (waiter !== undefined && waiter.pathname === pathname) {
        waiters.splice(i, 1);
        waiter.resolve(event);
      }
    }
  };

  const bindPath = (requestId: string, url: string): void => {
    let pathname: string;
    try {
      pathname = new URL(url).pathname;
    } catch {
      return;
    }
    requestPaths.set(requestId, pathname);
    const queued = pendingExtra.get(requestId);
    if (queued !== undefined) {
      pendingExtra.delete(requestId);
      for (const item of queued) {
        emitStatus(requestId, pathname, item.statusCode, item.recording);
      }
    }
  };

  cdp.on('Network.requestWillBeSent', (params) => {
    bindPath(params.requestId, params.request.url);
  });

  cdp.on('Network.responseReceived', (params) => {
    if (!requestPaths.has(params.requestId)) {
      bindPath(params.requestId, params.response.url);
    }
  });

  cdp.on('Network.responseReceivedExtraInfo', (params) => {
    const pathname = requestPaths.get(params.requestId);
    if (pathname !== undefined) {
      emitStatus(params.requestId, pathname, params.statusCode, recording);
      return;
    }
    const queued = pendingExtra.get(params.requestId);
    if (queued !== undefined) {
      queued.push({ statusCode: params.statusCode, recording });
    } else {
      pendingExtra.set(params.requestId, [{ statusCode: params.statusCode, recording }]);
    }
  });

  return {
    startRecording: () => {
      recording = true;
    },
    stopRecording: () => {
      recording = false;
    },
    reset: () => {
      recorded.length = 0;
      waiters.length = 0;
      pendingExtra.clear();
    },
    events: () => [...recorded],
    waitForPath: (pathname: string, timeoutMs = 15_000): Promise<WireStatusEvent | null> => {
      const existing = recorded.find((ev) => ev.pathname === pathname);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<WireStatusEvent | null>((resolve) => {
        const entry = {
          pathname,
          resolve: (ev: WireStatusEvent) => {
            clearTimeout(timer);
            resolve(ev);
          },
        };
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          resolve(null);
        }, timeoutMs);
        waiters.push(entry);
      });
    },
  };
}

async function createIsolatedContext(
  browser: Browser,
  throttled: boolean,
): Promise<{ context: BrowserContext; page: Page; wireTracker: WireStatusTracker }> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 732 },
    colorScheme: 'dark',
    locale: 'zh-CN',
    reducedMotion: 'no-preference',
  });
  const page = await context.newPage();
  await page.addInitScript(PERF_INIT_SCRIPT);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const wireTracker = attachWireStatusTracker(cdp);
  if (throttled) {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 60,
      downloadThroughput: (10 * 1024 * 1024) / 8,
      uploadThroughput: (5 * 1024 * 1024) / 8,
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 2 });
  }
  return { context, page, wireTracker };
}

async function readBrowserTelemetry(page: Page): Promise<BrowserTelemetrySnapshot> {
  return page.evaluate<BrowserTelemetrySnapshot>(READ_TELEMETRY_SCRIPT);
}

async function timedFetch(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  status: number;
  etag: string | null;
  cacheControl: string | null;
  ms: number;
  text: string;
}> {
  const started = performance.now();
  const res = await fetch(url, headers === undefined ? undefined : { headers });
  const text = await res.text();
  const ms = performance.now() - started;
  return {
    status: res.status,
    etag: res.headers.get('etag'),
    cacheControl: res.headers.get('cache-control'),
    ms,
    text,
  };
}

let scratchDir = '';
let serverHandle: ReturnType<typeof spawnOwned> | null = null;
let browserInstance: Browser | null = null;
let baseUrl = '';
let teamId = '';
let primaryThreadId = '';
let hostOpsPerMs = REFERENCE_OPS_PER_MS;
let pragmaSnapshot: PragmaSnapshot = { journalMode: '', synchronous: -1, tempStore: -1 };
let explainPlans: ExplainPlanCheck[] = [];

function requireBrowser(): Browser {
  if (browserInstance === null) {
    throw new Error('Playwright browser instance was not initialized');
  }
  return browserInstance;
}

beforeAll(async () => {
  if (!existsSync(join(WEB_DIST_DIR, 'index.html'))) {
    const build = spawnSync('pnpm', ['--filter', '@cairn/web', 'exec', 'vite', 'build'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    if (build.status !== 0) {
      throw new Error(`web build failed:\n${build.stdout}\n${build.stderr}`);
    }
  }
  scratchDir = makeTestTempDir('perf-live-e2e-');
  const seeded = seedProdScaleWorkspace(scratchDir);
  teamId = seeded.teamId;
  primaryThreadId = seeded.primaryThreadId;
  pragmaSnapshot = seeded.pragmaSnapshot;
  explainPlans = seeded.explainPlans;

  const started = await startLiveServer(scratchDir);
  serverHandle = started.owned;
  baseUrl = started.baseUrl;

  const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
  expect(bootRes.status).toBe(200);
  const bootJson: unknown = await bootRes.json();
  if (isRecord(bootJson)) {
    const discoveredTeam = readString(bootJson, 'teamId');
    if (discoveredTeam !== null) {
      expect(discoveredTeam).toBe(teamId);
      teamId = discoveredTeam;
    }
  }

  browserInstance = await chromium.launch({
    headless: true,
    args: [
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      '--proxy-server=http://127.0.0.1:9',
      '--proxy-bypass-list=127.0.0.1;localhost;[::1]',
    ],
  });
  const probeContext = await browserInstance.newContext();
  try {
    const probePage = await probeContext.newPage();
    const measured = await probePage.evaluate<number>(MEASURE_THROUGHPUT_SCRIPT);
    if (Number.isFinite(measured) && measured > 0) {
      hostOpsPerMs = measured;
    }
  } finally {
    await probeContext.close();
  }
}, 180_000);

afterAll(async () => {
  if (browserInstance !== null) {
    await browserInstance.close();
    browserInstance = null;
  }
  if (serverHandle !== null) {
    await serverHandle.stop();
    serverHandle = null;
  }
  if (scratchDir !== '') {
    releaseTestTempDir(scratchDir);
    scratchDir = '';
  }
}, 60_000);

describe('Tier 1: Live-stack core contracts (bundle, SQLite, ETag/304, API schema)', () => {
  test('T1.1 built web bundle meets chunk budget and eliminates Lucide micro-chunk explosion', () => {
    const index = loadBootAssetsIndex();
    let lucideTinyChunks = 0;
    for (const fileName of index.jsFiles) {
      const size = index.fileSizeCache.get(fileName) ?? 0;
      if (size < 4096) {
        const text = readAssetText(index, fileName);
        if (
          text.includes('createLucideIcon') ||
          text.includes('__iconData') ||
          text.includes('__iconNode')
        ) {
          lucideTinyChunks += 1;
        }
      }
    }

    const routes = [
      'board-page',
      'settings-page',
      'model-routing-page',
      'skills-page',
      'project-new-page',
    ];
    const routeChunkCounts: Record<string, number> = {};
    for (const prefix of routes) {
      const entry = findChunkByPrefix(index, prefix);
      routeChunkCounts[prefix] = collectTransitiveStaticChunks(index, entry).length;
    }

    expect(index.jsFiles.length).toBeLessThan(900);
    expect(lucideTinyChunks).toBeLessThanOrEqual(5);
    for (const prefix of routes) {
      expect(routeChunkCounts[prefix], `route ${prefix} static chunks`).toBeLessThan(30);
    }
  });

  test('T1.2 pi-ai (add-provider-flow) and genui (catalog/genui-parser) remain isolated from initial route bundles', () => {
    const index = loadBootAssetsIndex();

    for (const prefix of ['model-routing-page', 'project-new-page']) {
      const entry = findChunkByPrefix(index, prefix);
      const chunks = collectTransitiveStaticChunks(index, entry);
      const hasAddProviderFlow = chunks.some((name) => name.startsWith('add-provider-flow-'));
      const hasPiAiCatalog = chunks.some((name) => {
        const text = readAssetText(index, name);
        return text.includes('bedrock-converse-stream') && text.includes('google-generative-ai');
      });
      expect(hasAddProviderFlow, `${prefix} pulls add-provider-flow`).toBe(false);
      expect(hasPiAiCatalog, `${prefix} pulls pi-ai provider catalog`).toBe(false);
    }

    for (const prefix of ['board-page', 'skills-page']) {
      const entry = findChunkByPrefix(index, prefix);
      const chunks = collectTransitiveStaticChunks(index, entry);
      const hasGenuiParser = chunks.some((name) => name.startsWith('genui-parser-'));
      const hasHeavyCatalog = chunks.some(
        (name) => name.startsWith('catalog-') && (index.fileSizeCache.get(name) ?? 0) > 50_000,
      );
      expect(hasGenuiParser, `${prefix} pulls genui-parser`).toBe(false);
      expect(hasHeavyCatalog, `${prefix} pulls heavy genui catalog`).toBe(false);
    }
  });

  test('T1.3 index.html modulepreload includes core boot vendors and excludes heavy lazy viewers', () => {
    const html = readFileSync(join(WEB_DIST_DIR, 'index.html'), 'utf8');
    const preloads: string[] = [];
    const linkTagRe = /<link\b[^>]*>/gi;
    let match = linkTagRe.exec(html);
    while (match !== null) {
      const tag = match[0];
      if (/\brel=["']modulepreload["']/i.test(tag)) {
        const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(tag);
        if (hrefMatch?.[1] !== undefined) preloads.push(hrefMatch[1]);
      }
      match = linkTagRe.exec(html);
    }

    const coreVendors = ['react-vendor-', 'router-query-vendor-', 'base-ui-vendor-', 'ui-vendor-'];
    for (const vendor of coreVendors) {
      expect(
        preloads.some((href) => href.includes(vendor)),
        `index.html modulepreload missing ${vendor}`,
      ).toBe(true);
    }

    const lazyHeavyVendors = [
      'xterm-vendor-',
      'pdf-vendor-',
      'docx-vendor-',
      'novnc-vendor-',
      'genui-parser-',
    ];
    for (const heavy of lazyHeavyVendors) {
      expect(
        preloads.some((href) => href.includes(heavy)),
        `index.html modulepreload must not include ${heavy}`,
      ).toBe(false);
    }
  });

  test('T1.4 SQLite WAL tuning sets synchronous=NORMAL and temp_store=MEMORY and all 10 hot-path queries use indexes', () => {
    expect(pragmaSnapshot.journalMode).toBe('wal');
    expect(pragmaSnapshot.synchronous).toBe(1);
    expect(pragmaSnapshot.tempStore).toBe(2);

    expect(explainPlans.length).toBe(10);
    for (const plan of explainPlans) {
      const joined = plan.details.join(' | ');
      const usesIndex = /\b(?:SEARCH|SCAN)\s+\w+\s+USING\s+(?:COVERING\s+)?INDEX\b/i.test(joined);
      const hasFullScan = new RegExp(
        `\\bSCAN\\s+${plan.table}\\b(?!\\s+USING\\s+(?:COVERING\\s+)?INDEX)`,
        'i',
      ).test(joined);
      expect(usesIndex && !hasFullScan, `${plan.table} plan: ${joined}`).toBe(true);
    }
  });

  test('T1.5 HTTP ETag/304 contract holds across /api/bootstrap, /chief, /server/accounts, /mcp-servers, index.html, and toolkits.json', async () => {
    const endpoints = [
      { path: '/api/bootstrap', expectedCache: null },
      { path: `/api/teams/${teamId}/chief?threadId=${primaryThreadId}`, expectedCache: null },
      { path: `/api/teams/${teamId}/machines/server/accounts`, expectedCache: null },
      { path: `/api/teams/${teamId}/mcp-servers`, expectedCache: null },
      { path: '/', expectedCache: 'no-cache' },
      { path: '/data/composio/toolkits.json', expectedCache: 'max-age=3600' },
    ];

    for (const ep of endpoints) {
      const first = await timedFetch(`${baseUrl}${ep.path}`);
      expect(first.status, `first GET ${ep.path}`).toBe(200);
      expect(first.etag, `ETag missing on ${ep.path}`).not.toBeNull();
      if (ep.expectedCache !== null) {
        expect(first.cacheControl ?? '', `Cache-Control on ${ep.path}`).toContain(ep.expectedCache);
      }
      await delay(15);
      const second = await timedFetch(`${baseUrl}${ep.path}`, {
        'If-None-Match': first.etag ?? '',
      });
      expect(second.status, `304 revalidation failed on ${ep.path}`).toBe(304);
    }
  });

  test('T1.6 live Settings and Core APIs return 200 with expected seeded counts and valid schemas under CAIRN_AUTH=off', async () => {
    const me = await timedFetch(`${baseUrl}/api/user/me`);
    expect(me.status).toBe(200);
    const meJson: unknown = JSON.parse(me.text);
    expect(isRecord(meJson) && readString(meJson, 'type') === 'user').toBe(true);

    const boot = await timedFetch(`${baseUrl}/api/bootstrap`);
    expect(boot.status).toBe(200);
    const bootJson: unknown = JSON.parse(boot.text);
    expect(isRecord(bootJson)).toBe(true);
    if (isRecord(bootJson)) {
      const todos = Array.isArray(bootJson.todos) ? bootJson.todos : [];
      const archived = Array.isArray(bootJson.archivedTodos) ? bootJson.archivedTodos : [];
      const machines = Array.isArray(bootJson.machines) ? bootJson.machines : [];
      expect(todos.length + archived.length).toBe(150);
      expect(machines.length).toBe(3);
    }

    const secretsRes = await timedFetch(`${baseUrl}/api/teams/${teamId}/secrets`);
    expect(secretsRes.status).toBe(200);
    const secretsJson: unknown = JSON.parse(secretsRes.text);
    expect(Array.isArray(secretsJson) ? secretsJson.length : 0).toBe(40);

    const skillsRes = await timedFetch(`${baseUrl}/api/skills?teamId=${teamId}`);
    expect(skillsRes.status).toBe(200);
    const skillsJson: unknown = JSON.parse(skillsRes.text);
    expect(Array.isArray(skillsJson) ? skillsJson.length : 0).toBe(25);

    const acctRes = await timedFetch(`${baseUrl}/api/teams/${teamId}/machines/server/accounts`);
    expect(acctRes.status).toBe(200);
    const acctJson: unknown = JSON.parse(acctRes.text);
    const accountsObj = isRecord(acctJson) && isRecord(acctJson.accounts) ? acctJson.accounts : {};
    expect(Object.keys(accountsObj).length).toBeGreaterThanOrEqual(3);

    const auxPaths = [
      '/api/server/version',
      `/api/teams/${teamId}/model-sources`,
      `/api/teams/${teamId}/mcp-connectors/composio`,
      '/api/capabilities',
      '/api/remote/routes',
      '/api/remote/tailscale',
      '/api/remote/lan/hosts',
    ];
    for (const p of auxPaths) {
      const res = await timedFetch(`${baseUrl}${p}`);
      expect(res.status, `GET ${p}`).toBe(200);
    }
  });
});

describe('Tier 2: Live-stack latency, ETag stability, cached concurrent burst throughput, cache invalidation and throttled boot boundaries', () => {
  test('T2.1 prod-scale /api/bootstrap and /api/server/version meet latency budgets under heavy DB and disk load', async () => {
    const bootLatencies: number[] = [];
    const versionLatencies: number[] = [];

    for (let i = 0; i < 5; i += 1) {
      const b = await timedFetch(`${baseUrl}/api/bootstrap`);
      expect(b.status).toBe(200);
      bootLatencies.push(b.ms);
      const v = await timedFetch(`${baseUrl}/api/server/version`);
      expect(v.status).toBe(200);
      versionLatencies.push(v.ms);
    }

    const bootMedian = percentile(bootLatencies, 0.5);
    const bootP95 = percentile(bootLatencies, 0.95);
    const versionMedian = percentile(versionLatencies, 0.5);

    expect(bootMedian).toBeLessThan(150);
    expect(bootP95).toBeLessThan(250);
    expect(versionMedian).toBeLessThan(25);
  });

  test('T2.2 consecutive If-None-Match calls across time drift return 100% 304 Not Modified on /api/bootstrap and /chief', async () => {
    const targets = ['/api/bootstrap', `/api/teams/${teamId}/chief?threadId=${primaryThreadId}`];
    for (const path of targets) {
      const seedRes = await timedFetch(`${baseUrl}${path}`);
      expect(seedRes.status).toBe(200);
      expect(seedRes.etag).not.toBeNull();
      const etag = seedRes.etag ?? '';

      let ok304 = 0;
      for (let i = 0; i < 4; i += 1) {
        await delay(25);
        const follow = await timedFetch(`${baseUrl}${path}`, { 'If-None-Match': etag });
        if (follow.status === 304) ok304 += 1;
      }
      expect(ok304, `304 hits on ${path}`).toBe(4);
    }
  });

  test('T2.3 cold vs warm Settings endpoint latencies stay within cached budgets', async () => {
    const checks = [
      { path: '/api/remote/lan/hosts', warmBudgetMs: 100 },
      { path: `/api/teams/${teamId}/machines/server/accounts`, warmBudgetMs: 50 },
      { path: `/api/skills?teamId=${teamId}`, warmBudgetMs: 40 },
      { path: '/api/remote/tailscale', warmBudgetMs: 40 },
      { path: '/api/capabilities', warmBudgetMs: 30 },
    ];

    for (const item of checks) {
      const cold = await timedFetch(`${baseUrl}${item.path}`);
      expect(cold.status, `cold ${item.path}`).toBe(200);
      const warm = await timedFetch(`${baseUrl}${item.path}`);
      expect(warm.status, `warm ${item.path}`).toBe(200);
      expect(warm.ms, `warm latency for ${item.path} (cold=${Math.round(cold.ms)}ms)`).toBeLessThan(
        item.warmBudgetMs,
      );
    }
  });

  test('T2.4 5x concurrent bursts stay within cached latency budgets on /remote/lan/hosts, /server/accounts, and /api/bootstrap', async () => {
    const lanStart = performance.now();
    const lanBurst1 = await Promise.all(
      Array.from({ length: 5 }, () => timedFetch(`${baseUrl}/api/remote/lan/hosts`)),
    );
    const lanBurst1Wall = performance.now() - lanStart;
    for (const res of lanBurst1) expect(res.status).toBe(200);
    expect(lanBurst1Wall).toBeLessThan(1600);

    const lanStart2 = performance.now();
    const lanBurst2 = await Promise.all(
      Array.from({ length: 5 }, () => timedFetch(`${baseUrl}/api/remote/lan/hosts`)),
    );
    const lanBurst2Wall = performance.now() - lanStart2;
    for (const res of lanBurst2) expect(res.status).toBe(200);
    expect(lanBurst2Wall).toBeLessThan(150);

    const acctStart = performance.now();
    const acctBurst = await Promise.all(
      Array.from({ length: 5 }, () =>
        timedFetch(`${baseUrl}/api/teams/${teamId}/machines/server/accounts`),
      ),
    );
    const acctBurstWall = performance.now() - acctStart;
    for (const res of acctBurst) expect(res.status).toBe(200);
    expect(acctBurstWall).toBeLessThan(250);

    const bootStart = performance.now();
    const bootBurst = await Promise.all(
      Array.from({ length: 5 }, () => timedFetch(`${baseUrl}/api/bootstrap`)),
    );
    const bootWall = performance.now() - bootStart;
    for (const res of bootBurst) expect(res.status).toBe(200);
    expect(bootWall).toBeLessThan(600);
  });

  test('T2.5 cache and ETag invalidation serve fresh 200 responses after POST and DELETE skill mutations', async () => {
    const before = await timedFetch(`${baseUrl}/api/skills?teamId=${teamId}`);
    expect(before.status).toBe(200);
    const etagBefore = before.etag ?? '';
    expect(etagBefore.length).toBeGreaterThan(0);

    const tempSkillName = 'perf-temp-invalidation-skill';
    const createRes = await fetch(`${baseUrl}/api/skills?teamId=${teamId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: tempSkillName,
        description: 'Temporary skill verifying cache invalidation',
        files: [
          {
            path: 'SKILL.md',
            content: `---\nname: ${tempSkillName}\ndescription: Temporary skill verifying cache invalidation\n---\nBody\n`,
          },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const createdJson: unknown = await createRes.json();
    const createdId = isRecord(createdJson)
      ? (readString(createdJson, 'id') ?? tempSkillName)
      : tempSkillName;

    const afterCreate = await timedFetch(`${baseUrl}/api/skills?teamId=${teamId}`, {
      'If-None-Match': etagBefore,
    });
    expect(afterCreate.status).toBe(200);
    const afterCreateList: unknown = JSON.parse(afterCreate.text);
    const hasCreated =
      Array.isArray(afterCreateList) &&
      afterCreateList.some((item) => isRecord(item) && readString(item, 'id') === createdId);
    expect(hasCreated).toBe(true);

    const etagAfterCreate = afterCreate.etag ?? '';
    const delRes = await fetch(`${baseUrl}/api/teams/${teamId}/skills/${createdId}`, {
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);

    const afterDelete = await timedFetch(`${baseUrl}/api/skills?teamId=${teamId}`, {
      'If-None-Match': etagAfterCreate,
    });
    expect(afterDelete.status).toBe(200);
    const afterDeleteList: unknown = JSON.parse(afterDelete.text);
    const stillPresent =
      Array.isArray(afterDeleteList) &&
      afterDeleteList.some((item) => isRecord(item) && readString(item, 'id') === createdId);
    expect(stillPresent).toBe(false);
  });

  test('T2.6 throttled VPS cold boot (60ms RTT / 10Mbps / 2x CPU) stays under 45 JS requests and 3500ms interactive', async () => {
    expect(browserInstance).not.toBeNull();
    const { context, page } = await createIsolatedContext(requireBrowser(), true);
    let jsRequestCount = 0;
    page.on('request', (req) => {
      if (new URL(req.url()).pathname.endsWith('.js')) jsRequestCount += 1;
    });

    try {
      const started = performance.now();
      await page.goto(`${baseUrl}/app`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('sidebar-settings').waitFor({ state: 'visible', timeout: 30_000 });
      const bootMs = performance.now() - started;

      expect(jsRequestCount).toBeLessThan(45);
      expect(bootMs).toBeLessThan(3500);
    } finally {
      await context.close();
    }
  });
});

describe('Tier 3: Live-stack cross-feature combinations', () => {
  test('T3.1 live browser + prod-scale server + live SSE + 8-section Settings tour with zero double nav, zero errors, zero flashes, and clean revisit caching', async () => {
    const { context, page, wireTracker } = await createIsolatedContext(requireBrowser(), false);
    const apiErrors: string[] = [];

    page.on('response', (res) => {
      const pathname = new URL(res.url()).pathname;
      if (pathname.startsWith('/api/') && res.status() >= 400) {
        apiErrors.push(`${res.status()} ${pathname}`);
      }
    });

    try {
      await page.goto(`${baseUrl}/app`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('sidebar-settings').waitFor({ state: 'visible', timeout: 20_000 });
      await page.evaluate(RESET_HISTORY_AND_PERF_SCRIPT);

      await page.getByTestId('sidebar-settings').click();
      const dialog = page.getByRole('dialog', { name: '设置' });
      await dialog.waitFor({ state: 'visible', timeout: 15_000 });

      const afterOpen = await readBrowserTelemetry(page);
      expect(afterOpen.historyOps.filter((op) => op.pathname === '/app/settings')).toEqual([]);

      const tour = ['routing', 'machines', 'skills', 'mcp', 'im', 'secrets', 'remote', 'account'];
      for (const slug of tour) {
        await dialog.locator(`[data-settings-section="${slug}"]`).click();
        await dialog
          .locator(`[data-settings-section="${slug}"][aria-current="page"]`)
          .waitFor({ state: 'visible', timeout: 10_000 });
      }

      wireTracker.reset();
      wireTracker.startRecording();
      await dialog.locator('[data-settings-section="routing"]').click();
      await dialog
        .locator('[data-settings-section="routing"][aria-current="page"]')
        .waitFor({ state: 'visible', timeout: 10_000 });
      await delay(300);
      wireTracker.stopRecording();
      const revisitApi200s = wireTracker
        .events()
        .filter((ev) => ev.pathname.startsWith('/api/') && ev.statusCode === 200)
        .map((ev) => ev.pathname);

      const telemetry = await readBrowserTelemetry(page);
      expect(apiErrors).toEqual([]);
      expect(telemetry.opacityZeroFlashCount).toBe(0);
      expect(revisitApi200s.length).toBeLessThanOrEqual(2);
    } finally {
      await context.close();
    }
  });

  test('T3.2 live page.reload() revalidation gets HTTP 304 on SPA shell and /api/bootstrap under 1000ms interactive', async () => {
    const { context, page, wireTracker } = await createIsolatedContext(requireBrowser(), false);

    try {
      const initialBoot = wireTracker.waitForPath('/api/bootstrap', 20_000);
      await page.goto(`${baseUrl}/app`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('sidebar-settings').waitFor({ state: 'visible', timeout: 20_000 });
      await initialBoot;
      await delay(200);

      wireTracker.reset();
      wireTracker.startRecording();
      const reloadBootPromise = wireTracker.waitForPath('/api/bootstrap', 15_000);
      const started = performance.now();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByTestId('sidebar-settings').waitFor({ state: 'visible', timeout: 20_000 });
      const reloadMs = performance.now() - started;

      const bootEvent = await reloadBootPromise;
      const wireEvents = wireTracker.events();
      const docEvent = wireEvents.find((ev) => ev.pathname === '/' || ev.pathname === '/app');
      const docStatus = docEvent?.statusCode ?? 0;
      const bootStatus = bootEvent?.statusCode ?? 0;

      expect(docStatus).toBe(304);
      expect(bootStatus).toBe(304);
      expect(reloadMs).toBeLessThan(1000);
    } finally {
      await context.close();
    }
  });

  test('T3.3 live server 我 popover vertical stability and 高级→记忆 zero whole-app unmount', async () => {
    const { context, page } = await createIsolatedContext(requireBrowser(), false);

    try {
      await page.goto(`${baseUrl}/app`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('sidebar-account').waitFor({ state: 'visible', timeout: 20_000 });
      await page.evaluate(INSTALL_SHELL_OBSERVER_SCRIPT);

      await page.getByTestId('sidebar-account').click();
      const popover = page.getByTestId('sidebar-account-popover');
      await popover.waitFor({ state: 'visible', timeout: 10_000 });
      const box0 = await popover.boundingBox();
      await delay(300);
      const box1 = await popover.boundingBox();
      expect(Math.abs((box1?.y ?? 0) - (box0?.y ?? 0))).toBeLessThanOrEqual(2);
      await page.keyboard.press('Escape');

      await page.getByTestId('drawer-toggle').click();
      await page.getByTestId('drawer-tab-advanced').click();
      await page.getByTestId('advanced-row-memory').click();
      await page.getByTestId('memory-side-panel').waitFor({ state: 'visible', timeout: 15_000 });

      const telemetry = await readBrowserTelemetry(page);
      expect(telemetry.wholeAppUnmountCount).toBe(0);
    } finally {
      await context.close();
    }
  });
});

describe('Tier 4: Live-stack end-to-end real-world workloads with BEFORE/AFTER metrics', () => {
  test('W1 cold boot over throttled VPS link (60ms RTT / 10Mbps / 2x CPU)', async () => {
    const { context, page, wireTracker } = await createIsolatedContext(requireBrowser(), true);
    let jsRequestCount = 0;

    page.on('response', (res) => {
      const pathname = new URL(res.url()).pathname;
      if (pathname.endsWith('.js')) jsRequestCount += 1;
    });

    try {
      const started = performance.now();
      await page.goto(`${baseUrl}/app`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('chief-body').waitFor({ state: 'visible', timeout: 30_000 });
      await page.getByTestId('sidebar-settings').waitFor({ state: 'visible', timeout: 30_000 });
      const bootToInteractiveMs = Math.round(performance.now() - started);
      const rafMaxGapMs = await page.evaluate<number>(measureRafGapScript(400));
      const telemetry = await readBrowserTelemetry(page);
      const wireEvents = wireTracker.events();
      const http304Count = wireEvents.filter((ev) => ev.statusCode === 304).length;
      const http200ApiCount = wireEvents.filter(
        (ev) => ev.pathname.startsWith('/api/') && ev.statusCode === 200,
      ).length;
      const longTaskBudgetMs = Math.round(scaledBudgetMs(250, hostOpsPerMs));

      const metric: LiveMetricRecord = {
        workload: 'W1_cold_boot',
        profile: 'throttled_60ms_10mbps_2xcpu',
        bootToInteractiveMs,
        clickToInteractiveMs: null,
        jsRequestCount,
        totalJsTransferKB: Math.round(telemetry.jsTransferBytes / 1024),
        http304Count,
        http200ApiCount,
        longTaskCount: telemetry.longTaskCount,
        maxLongTaskMs: telemetry.maxLongTaskMs,
        cls: telemetry.cls,
        opacityZeroFlashCount: telemetry.opacityZeroFlashCount,
        wholeAppUnmountCount: telemetry.wholeAppUnmountCount,
        rafMaxGapMs,
        extra: {
          hostOpsPerMs: Math.round(hostOpsPerMs),
          scaledLongTaskBudgetMs: longTaskBudgetMs,
        },
      };
      emitLiveMetric(metric);

      expect(metric.jsRequestCount).toBeLessThan(45);
      expect(metric.totalJsTransferKB).toBeLessThan(1500);
      expect(metric.bootToInteractiveMs ?? 99_999).toBeLessThan(3500);
      expect(metric.cls).toBeLessThan(0.05);
      expect(metric.maxLongTaskMs).toBeLessThanOrEqual(longTaskBudgetMs);
    } finally {
      await context.close();
    }
  });

  test('W2 warm reload and 304 revalidation over throttled VPS link', async () => {
    const { context, page, wireTracker } = await createIsolatedContext(requireBrowser(), true);
    let watching = false;
    let jsRequestCount = 0;

    page.on('response', (res) => {
      if (!watching) return;
      const pathname = new URL(res.url()).pathname;
      if (pathname.endsWith('.js')) jsRequestCount += 1;
    });

    try {
      const initialBoot = wireTracker.waitForPath('/api/bootstrap', 30_000);
      await page.goto(`${baseUrl}/app`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('sidebar-settings').waitFor({ state: 'visible', timeout: 30_000 });
      await initialBoot;
      await delay(200);

      wireTracker.reset();
      wireTracker.startRecording();
      watching = true;
      const reloadBootPromise = wireTracker.waitForPath('/api/bootstrap', 20_000);
      const started = performance.now();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByTestId('sidebar-settings').waitFor({ state: 'visible', timeout: 30_000 });
      const reloadToInteractiveMs = Math.round(performance.now() - started);
      await reloadBootPromise;
      const rafMaxGapMs = await page.evaluate<number>(measureRafGapScript(400));
      const telemetry = await readBrowserTelemetry(page);
      const wireEvents = wireTracker.events();
      const http304Count = wireEvents.filter((ev) => ev.statusCode === 304).length;
      const http200ApiCount = wireEvents.filter(
        (ev) => ev.pathname.startsWith('/api/') && ev.statusCode === 200,
      ).length;
      const staticAndBootstrap304 = wireEvents.filter(
        (ev) =>
          ev.statusCode === 304 &&
          (ev.pathname === '/' || ev.pathname === '/app' || ev.pathname === '/api/bootstrap'),
      ).length;

      const metric: LiveMetricRecord = {
        workload: 'W2_warm_reload',
        profile: 'throttled_60ms_10mbps_2xcpu',
        bootToInteractiveMs: reloadToInteractiveMs,
        clickToInteractiveMs: null,
        jsRequestCount,
        totalJsTransferKB: Math.round(telemetry.jsTransferBytes / 1024),
        http304Count,
        http200ApiCount,
        longTaskCount: telemetry.longTaskCount,
        maxLongTaskMs: telemetry.maxLongTaskMs,
        cls: telemetry.cls,
        opacityZeroFlashCount: telemetry.opacityZeroFlashCount,
        wholeAppUnmountCount: telemetry.wholeAppUnmountCount,
        rafMaxGapMs,
        extra: { staticAndBootstrap304 },
      };
      emitLiveMetric(metric);

      expect(reloadToInteractiveMs).toBeLessThan(1500);
      expect(staticAndBootstrap304).toBeGreaterThanOrEqual(2);
      expect(metric.cls).toBeLessThan(0.02);
    } finally {
      await context.close();
    }
  });

  test('W3 full Settings open and 8-section walkthrough on prod-scale DB', async () => {
    const { context, page, wireTracker } = await createIsolatedContext(requireBrowser(), false);
    let jsRequestCount = 0;

    page.on('response', (res) => {
      const pathname = new URL(res.url()).pathname;
      if (pathname.endsWith('.js')) jsRequestCount += 1;
    });

    try {
      const initialBoot = wireTracker.waitForPath('/api/bootstrap', 20_000);
      await page.goto(`${baseUrl}/app`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('sidebar-settings').waitFor({ state: 'visible', timeout: 20_000 });
      await initialBoot;
      const liveOps = await page.evaluate<number>(MEASURE_THROUGHPUT_SCRIPT);
      const w3OpsPerMs =
        Number.isFinite(liveOps) && liveOps > 0 ? Math.min(hostOpsPerMs, liveOps) : hostOpsPerMs;
      await page.evaluate(RESET_HISTORY_AND_PERF_SCRIPT);

      const openStarted = performance.now();
      await page.getByTestId('sidebar-settings').click();
      const dialog = page.getByRole('dialog', { name: '设置' });
      await dialog.waitFor({ state: 'visible', timeout: 15_000 });
      await dialog.locator('[data-settings-section="routing"]').click();
      await dialog
        .getByTestId('routing-add-provider')
        .waitFor({ state: 'visible', timeout: 15_000 });
      const clickToInteractiveMs = Math.round(performance.now() - openStarted);

      const sections = [
        'machines',
        'skills',
        'mcp',
        'secrets',
        'im',
        'remote',
        'account',
        'routing',
      ];
      const tabSwitchMs: number[] = [];
      for (const slug of sections) {
        const t0 = performance.now();
        await dialog.locator(`[data-settings-section="${slug}"]`).click();
        await dialog
          .locator(`[data-settings-section="${slug}"][aria-current="page"]`)
          .waitFor({ state: 'visible', timeout: 10_000 });
        tabSwitchMs.push(Math.round(performance.now() - t0));
      }

      const lanCold = await timedFetch(`${baseUrl}/api/remote/lan/hosts`);
      const lanWarm = await timedFetch(`${baseUrl}/api/remote/lan/hosts`);
      const rafMaxGapMs = await page.evaluate<number>(measureRafGapScript(400));
      const telemetry = await readBrowserTelemetry(page);
      const wireEvents = wireTracker.events();
      const http304Count = wireEvents.filter((ev) => ev.statusCode === 304).length;
      const http200ApiCount = wireEvents.filter(
        (ev) => ev.pathname.startsWith('/api/') && ev.statusCode === 200,
      ).length;

      const metric: LiveMetricRecord = {
        workload: 'W3_settings_8tab_tour',
        profile: 'loopback_prod_scale',
        bootToInteractiveMs: null,
        clickToInteractiveMs,
        jsRequestCount,
        totalJsTransferKB: Math.round(telemetry.jsTransferBytes / 1024),
        http304Count,
        http200ApiCount,
        longTaskCount: telemetry.longTaskCount,
        maxLongTaskMs: telemetry.maxLongTaskMs,
        cls: telemetry.cls,
        opacityZeroFlashCount: telemetry.opacityZeroFlashCount,
        wholeAppUnmountCount: telemetry.wholeAppUnmountCount,
        rafMaxGapMs,
        extra: {
          maxTabSwitchMs: Math.max(...tabSwitchMs),
          lanColdMs: Math.round(lanCold.ms),
          lanWarmMs: Math.round(lanWarm.ms),
        },
      };
      emitLiveMetric(metric);

      expect(clickToInteractiveMs).toBeLessThan(Math.round(scaledBudgetMs(500, w3OpsPerMs)));
      expect(Math.max(...tabSwitchMs)).toBeLessThan(Math.round(scaledBudgetMs(300, w3OpsPerMs)));
      expect(telemetry.opacityZeroFlashCount).toBe(0);
      expect(telemetry.cls).toBeLessThan(0.05);
      expect(lanWarm.ms).toBeLessThan(100);
    } finally {
      await context.close();
    }
  });

  test('W4 multi-project channel switching + right drawer + MemoryPanel inspection on prod-scale DB', async () => {
    const { context, page, wireTracker } = await createIsolatedContext(requireBrowser(), false);
    let jsRequestCount = 0;

    page.on('response', (res) => {
      const pathname = new URL(res.url()).pathname;
      if (pathname.endsWith('.js')) jsRequestCount += 1;
    });

    try {
      await page.goto(`${baseUrl}/app`, { waitUntil: 'domcontentloaded' });
      await page
        .getByTestId('sidebar-projects-list')
        .waitFor({ state: 'visible', timeout: 20_000 });
      await page.evaluate(INSTALL_SHELL_OBSERVER_SCRIPT);
      await page.evaluate(RESET_HISTORY_AND_PERF_SCRIPT);

      const projectRows = page.locator(
        '[data-testid="sidebar-projects-list"] [data-slot="sidebar-project-row"]',
      );
      const availableCount = await projectRows.count();
      expect(availableCount).toBeGreaterThanOrEqual(3);
      const switchTargets = Math.min(3, availableCount);
      const switchLatencies: number[] = [];

      for (let i = 0; i < switchTargets; i += 1) {
        const row = projectRows.nth(i);
        const expectedProjectId =
          (await row
            .locator('xpath=ancestor::*[@data-sidebar-project-id][1]')
            .getAttribute('data-sidebar-project-id')) ?? '';
        expect(expectedProjectId.length).toBeGreaterThan(0);

        const started = performance.now();
        await row.click();
        await page.waitForURL((url) => url.searchParams.get('project') === expectedProjectId, {
          timeout: 10_000,
        });
        await page
          .locator(
            `[data-sidebar-project-id="${expectedProjectId}"] [data-slot="sidebar-project-row"][aria-current="page"]`,
          )
          .waitFor({ state: 'visible', timeout: 10_000 });
        await page.getByTestId('chief-body').waitFor({ state: 'visible', timeout: 10_000 });
        switchLatencies.push(Math.round(performance.now() - started));
      }

      const memStart = performance.now();
      await page.getByTestId('drawer-toggle').click();
      await page.getByTestId('drawer-tab-advanced').click();
      await page.getByTestId('advanced-row-memory').click();
      await page.getByTestId('memory-side-panel').waitFor({ state: 'visible', timeout: 15_000 });
      const clickToInteractiveMs = Math.round(performance.now() - memStart);

      await page.locator('.board-sidebar [data-slot="sidebar-nav-row"]').first().click();
      await page.getByTestId('chief-body').waitFor({ state: 'visible', timeout: 10_000 });

      const rafMaxGapMs = await page.evaluate<number>(measureRafGapScript(400));
      const telemetry = await readBrowserTelemetry(page);
      const wireEvents = wireTracker.events();
      const http304Count = wireEvents.filter((ev) => ev.statusCode === 304).length;
      const http200ApiCount = wireEvents.filter(
        (ev) => ev.pathname.startsWith('/api/') && ev.statusCode === 200,
      ).length;
      const medianSwitchMs = Math.round(percentile(switchLatencies, 0.5));
      const longTaskBudgetMs = Math.round(scaledBudgetMs(150, hostOpsPerMs));

      const metric: LiveMetricRecord = {
        workload: 'W4_channel_and_memory',
        profile: 'loopback_prod_scale',
        bootToInteractiveMs: null,
        clickToInteractiveMs,
        jsRequestCount,
        totalJsTransferKB: Math.round(telemetry.jsTransferBytes / 1024),
        http304Count,
        http200ApiCount,
        longTaskCount: telemetry.longTaskCount,
        maxLongTaskMs: telemetry.maxLongTaskMs,
        cls: telemetry.cls,
        opacityZeroFlashCount: telemetry.opacityZeroFlashCount,
        wholeAppUnmountCount: telemetry.wholeAppUnmountCount,
        rafMaxGapMs,
        extra: {
          medianSwitchMs,
          switchTargets,
          hostOpsPerMs: Math.round(hostOpsPerMs),
          scaledLongTaskBudgetMs: longTaskBudgetMs,
        },
      };
      emitLiveMetric(metric);

      expect(telemetry.wholeAppUnmountCount).toBe(0);
      expect(telemetry.cls).toBeLessThan(0.05);
      expect(telemetry.maxLongTaskMs).toBeLessThanOrEqual(longTaskBudgetMs);
      expect(medianSwitchMs).toBeLessThan(Math.round(scaledBudgetMs(250, hostOpsPerMs)));
    } finally {
      await context.close();
    }
  });

  test('W5 live idle stability and zero hidden-tab background polling storm', async () => {
    const { context, page, wireTracker } = await createIsolatedContext(requireBrowser(), false);
    const watchedPaths = new Set([
      '/api/remote/routes',
      '/api/remote/devices',
      '/api/remote/pairing',
      `/api/teams/${teamId}/im/connections`,
      '/api/computers',
    ]);
    let observingIdle = false;
    const idlePolls: string[] = [];

    page.on('request', (req) => {
      if (!observingIdle) return;
      const pathname = new URL(req.url()).pathname;
      if (watchedPaths.has(pathname)) {
        idlePolls.push(pathname);
      }
    });

    try {
      await page.goto(`${baseUrl}/app`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('sidebar-settings').waitFor({ state: 'visible', timeout: 20_000 });
      await page.getByTestId('sidebar-settings').click();
      const dialog = page.getByRole('dialog', { name: '设置' });
      await dialog.waitFor({ state: 'visible', timeout: 15_000 });

      await dialog.locator('[data-settings-section="remote"]').click();
      await dialog
        .locator('[data-settings-section="remote"][aria-current="page"]')
        .waitFor({ state: 'visible', timeout: 10_000 });
      await delay(300);

      await dialog.locator('[data-settings-section="im"]').click();
      await dialog
        .locator('[data-settings-section="im"][aria-current="page"]')
        .waitFor({ state: 'visible', timeout: 10_000 });
      await delay(300);

      await dialog.locator('[data-settings-section="routing"]').click();
      await dialog
        .locator('[data-settings-section="routing"][aria-current="page"]')
        .waitFor({ state: 'visible', timeout: 10_000 });
      await delay(400);

      await page.evaluate(RESET_HISTORY_AND_PERF_SCRIPT);
      wireTracker.reset();
      wireTracker.startRecording();
      observingIdle = true;
      const rafMaxGapMs = await page.evaluate<number>(measureRafGapScript(6500));
      observingIdle = false;
      wireTracker.stopRecording();
      const telemetry = await readBrowserTelemetry(page);
      const wireEvents = wireTracker.events();
      const http304Count = wireEvents.filter((ev) => ev.statusCode === 304).length;
      const http200ApiCount = wireEvents.filter(
        (ev) => ev.pathname.startsWith('/api/') && ev.statusCode === 200,
      ).length;

      const metric: LiveMetricRecord = {
        workload: 'W5_idle_zero_poll',
        profile: 'loopback_prod_scale',
        bootToInteractiveMs: null,
        clickToInteractiveMs: null,
        jsRequestCount: 0,
        totalJsTransferKB: 0,
        http304Count,
        http200ApiCount,
        longTaskCount: telemetry.longTaskCount,
        maxLongTaskMs: telemetry.maxLongTaskMs,
        cls: telemetry.cls,
        opacityZeroFlashCount: telemetry.opacityZeroFlashCount,
        wholeAppUnmountCount: telemetry.wholeAppUnmountCount,
        rafMaxGapMs,
        extra: { idlePollCount: idlePolls.length },
      };
      emitLiveMetric(metric);

      expect(idlePolls).toEqual([]);
      expect(rafMaxGapMs).toBeLessThan(120);
    } finally {
      await context.close();
    }
  });
});
