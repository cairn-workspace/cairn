import { spawnSync as defaultSpawnSync, type spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  build as buildTable,
  chiefMessage,
  todo as todoTable,
} from '../../apps/server/src/db/schema.js';
import { startCoordinator } from '../../apps/server/src/services/coordinator/index.js';
import { bootServer, insertMachine, req, type TestServer } from '../../apps/server/test/helpers.js';
import { makeTestTempDir, releaseTestTempDir } from '../../scripts/testing/test-tmpdir.mjs';
import {
  evaluateHybridProductTask,
  extractTranscriptEvidence,
  type HybridGradeResult,
  type TranscriptEvidence,
} from '../scorers/hybrid-checks.js';
import {
  billedEquivalentTokens,
  type CliLaunch,
  type CliModel,
  DEFAULT_OPENCODE_MAX_FRESH_TOKENS,
  DEFAULT_OPENCODE_MAX_STEPS,
  DEFAULT_OPENCODE_TIMEOUT_MS,
  launchCliAgent,
} from './cli-arm.js';
import {
  assertBlindedProductTask,
  type BrowserRoute,
  loadProductTaskById,
  loadProductTasks,
  type ProductTask,
} from './product-tasks.js';
import {
  type BrokeredModel,
  runScriptedTurn,
  seedBrokeredRoute,
  seedProjects,
  seedStubRoute,
} from './script.js';
import { activateInServer, deactivateInServer } from './world.js';

export interface AgentBrowserPaths {
  binary: string;
  chrome?: string;
}

export interface ProductTaskResult {
  taskId: string;
  category: ProductTask['category'];
  passed: boolean;
  grade: HybridGradeResult;
  evidence: TranscriptEvidence;
  wallMs: number;
  steps: number;
  freshTokens: number;
  cacheReadTokens: number;
  billedEquivalentTokens: number;
  costUsd: number;
  timedOut: boolean;
  budgetExceeded?: CliLaunch['budgetExceeded'];
  error?: string;
}

function newestBinaryUnder(rootDir: string, relativeCandidates: readonly string[]): string | null {
  if (!existsSync(rootDir)) return null;
  const entries = readdirSync(rootDir)
    .filter((name) => !name.startsWith('.'))
    .sort()
    .reverse();
  for (const entry of entries) {
    for (const rel of relativeCandidates) {
      const candidate = join(rootDir, entry, rel);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Resolves the installed headless agent-browser and Chromium binaries. */
export function resolveAgentBrowserInstall(
  env: NodeJS.ProcessEnv = process.env,
): AgentBrowserPaths {
  const envBin = env.AGENT_BROWSER_BIN?.trim();
  const home = homedir();
  const discoveredBin =
    envBin && existsSync(envBin)
      ? envBin
      : newestBinaryUnder(join(home, '.cairn', 'tools', 'agent-browser', 'versions'), [
          'bin/agent-browser',
          'agent-browser',
        ]);
  const binary = discoveredBin ?? 'agent-browser';

  const envChrome = env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
  const chrome =
    envChrome && existsSync(envChrome)
      ? envChrome
      : (newestBinaryUnder(join(home, '.cairn', 'tools', 'chrome-for-testing', 'versions'), [
          'chrome-linux64/chrome',
          'chrome',
          'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        ]) ?? undefined);

  return { binary, ...(chrome === undefined ? {} : { chrome }) };
}

/** Starts a local HTTP fixture server on 127.0.0.1 for browser evaluation tasks. */
export async function startLocalFixtureServer(
  routes: readonly BrowserRoute[],
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const byPath = new Map(routes.map((route) => [route.path, route]));
  const server: Server = createServer((incoming, outgoing) => {
    const reqUrl = new URL(incoming.url ?? '/', 'http://127.0.0.1');
    const hit = byPath.get(reqUrl.pathname);
    if (!hit) {
      outgoing.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      outgoing.end('Not found');
      return;
    }
    outgoing.writeHead(hit.status, {
      'Content-Type': hit.contentType,
      'Cache-Control': 'no-store',
    });
    outgoing.end(hit.body);
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectReady);
      resolveReady();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    throw new Error('Failed to bind local fixture HTTP server port');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}

function pickDeliverableText(
  workDir: string,
  task: ProductTask,
  evidence: TranscriptEvidence,
): string {
  const candidatePath = task.checks.mustWriteFiles[0] ?? task.checks.files[0]?.path;
  if (candidatePath) {
    const full = join(workDir, candidatePath);
    if (existsSync(full)) return readFileSync(full, 'utf8');
  }
  return evidence.finalText;
}

function defaultCliModel(): CliModel {
  return {
    command: process.env.EVAL_ARM_CLI?.trim() || 'opencode',
    launcher: 'opencode',
    provider: 'opencode-go',
    modelId: process.env.EVAL_ARM_MODEL_ID?.trim() || 'deepseek-v4.1-flash',
    effort: 'low',
    permissionMode: 'always_allow',
    timeoutMs: DEFAULT_OPENCODE_TIMEOUT_MS,
    maxSteps: DEFAULT_OPENCODE_MAX_STEPS,
    maxFreshTokens: DEFAULT_OPENCODE_MAX_FRESH_TOKENS,
    systemPrompt:
      'You are Cairn Runner. Complete the requested task accurately using tools inside the current workspace.',
  };
}

function resolveSubjectModelName(model: CliModel): string {
  if (model.modelId.includes('/')) return model.modelId;
  return `${model.provider ?? 'opencode-go'}/${model.modelId}`;
}

async function runDeliverableOrBrowserTask(
  task: ProductTask,
  options: {
    cliModel: CliModel;
    judgeModel?: string;
    judgeCommand?: string;
    judgeSpawnImpl?: typeof spawnSync;
    agentBrowser?: AgentBrowserPaths;
  },
): Promise<ProductTaskResult> {
  const startedAt = Date.now();
  const workDir = mkdtempSync(join(tmpdir(), `${task.workspacePrefix}-`));
  let fixtureServer: { baseUrl: string; close: () => Promise<void> } | null = null;
  let browserSession: string | null = null;
  let browserInstall: AgentBrowserPaths | null = null;

  try {
    for (const [relPath, content] of Object.entries(task.fixtures)) {
      const target = join(workDir, relPath);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, content, 'utf8');
    }
    defaultSpawnSync('git', ['init', '-q'], { cwd: workDir, stdio: 'ignore' });

    let prompt = task.prompt;
    const childEnv: NodeJS.ProcessEnv = {};
    if (task.category === 'browser') {
      fixtureServer = await startLocalFixtureServer(task.browserRoutes);
      prompt = prompt.replaceAll('{{BASE_URL}}', fixtureServer.baseUrl);
      browserInstall = options.agentBrowser ?? resolveAgentBrowserInstall();
      browserSession = `cairn-browser-${Date.now()}-${process.pid}`;
      const binDir = dirname(browserInstall.binary);
      const currentPath = process.env.PATH ?? '';
      childEnv.PATH =
        binDir !== '.' && existsSync(browserInstall.binary)
          ? `${binDir}:${currentPath}`
          : currentPath;
      if (browserInstall.chrome) {
        childEnv.AGENT_BROWSER_EXECUTABLE_PATH = browserInstall.chrome;
      }
      childEnv.AGENT_BROWSER_SESSION = browserSession;
    }

    const launch = await launchCliAgent(options.cliModel, prompt, workDir, {
      captureStdout: true,
      ...(Object.keys(childEnv).length > 0 ? { env: childEnv } : {}),
    });

    const evidence = extractTranscriptEvidence(launch.stdout ?? '');
    const deliverableText = pickDeliverableText(workDir, task, evidence);
    const grade = evaluateHybridProductTask({
      workDir,
      evidence,
      checks: task.checks,
      ...(options.judgeModel && task.checklist.length > 0
        ? {
            judge: {
              taskPrompt: task.prompt,
              deliverableText,
              criteria: task.checklist,
              subjectModel: resolveSubjectModelName(options.cliModel),
              judgeModel: options.judgeModel,
              ...(options.judgeCommand === undefined ? {} : { command: options.judgeCommand }),
              ...(options.judgeSpawnImpl === undefined
                ? {}
                : { spawnImpl: options.judgeSpawnImpl }),
            },
          }
        : {}),
    });

    const launchClean = launch.exitCode === 0 && !launch.timedOut && !launch.budgetExceeded;
    const passed = launchClean && grade.passed;
    const freshTokens = (launch.usage?.input ?? 0) + (launch.usage?.output ?? 0);
    const cacheReadTokens = launch.usage?.cacheRead ?? 0;

    return {
      taskId: task.id,
      category: task.category,
      passed,
      grade,
      evidence,
      wallMs: launch.wallMs || Date.now() - startedAt,
      steps: launch.steps ?? 0,
      freshTokens,
      cacheReadTokens,
      billedEquivalentTokens: billedEquivalentTokens(launch.usage),
      costUsd: launch.usage?.costUsd ?? 0,
      timedOut: launch.timedOut,
      ...(launch.budgetExceeded === undefined ? {} : { budgetExceeded: launch.budgetExceeded }),
      ...(!launchClean ? { error: launch.detail ?? `exit=${launch.exitCode}` } : {}),
    };
  } finally {
    if (browserSession !== null && browserInstall !== null) {
      try {
        defaultSpawnSync(browserInstall.binary, ['--session', browserSession, 'close'], {
          timeout: 5_000,
          stdio: 'ignore',
        });
      } catch {}
    }
    if (fixtureServer !== null) {
      await fixtureServer.close();
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function runAmbiguousCoordinatorTask(
  task: ProductTask,
  options: { brokered?: BrokeredModel },
): Promise<ProductTaskResult> {
  const startedAt = Date.now();
  const s: TestServer = bootServer({});
  activateInServer();
  const storageDir = makeTestTempDir('eval-product-ambig-');
  let coordinator: ReturnType<typeof startCoordinator> | undefined;

  try {
    const teamId = s.team.id;
    insertMachine(s, { name: 'eval-bench' });
    if (options.brokered) {
      seedBrokeredRoute(s, teamId, options.brokered);
    } else {
      seedStubRoute(s, teamId);
    }
    const world = task.world ?? { projects: [], script: [] };
    const projectIds = await seedProjects(s, world.projects);

    if (options.brokered) {
      coordinator = startCoordinator({
        machine: {
          db: s.db,
          hub: s.hub,
          machineHub: s.machineHub,
          box: s.secretBox,
          user: s.user,
          vapidKeys: s.vapidKeys,
          reposDir: s.reposDir,
          attachmentsDir: s.attachmentsDir,
          skillsDir: s.skillsDir,
          convHub: s.convHub,
        },
        storageDir,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        heartbeatMs: 1_000,
        tickMs: 3_600_000,
        stopPollMs: 50,
      });
    }

    const sent = await req(s.app, 'POST', `/api/teams/${teamId}/chief/threads`, {
      content: task.prompt,
    });
    if (sent.status !== 201) {
      throw new Error(`chief thread creation failed: ${sent.status}`);
    }
    const { thread } = (await sent.json()) as { thread: { id: string } };
    if (coordinator !== undefined) {
      coordinator.wake(thread.id);
      await coordinator.idle();
    } else {
      await runScriptedTurn(s, teamId, thread.id, world.script, projectIds);
    }

    const builds = s.db.select().from(buildTable).all();
    const todos = s.db.select().from(todoTable).all();
    const messages = s.db.select().from(chiefMessage).all();
    const assistantMessages = messages
      .filter((row) => row.role === 'assistant')
      .map((row) => {
        if (typeof row.content === 'string') return row.content;
        if (row.content !== null && typeof row.content === 'object') {
          const obj = row.content as { text?: unknown; kind?: unknown };
          if (typeof obj.text === 'string') return obj.text;
          if (obj.kind === 'toolcall' || obj.kind === 'ask_user_question') return '';
          return JSON.stringify(row.content);
        }
        return '';
      })
      .filter((text) => text.trim() !== '');

    const evidence: TranscriptEvidence = {
      filesRead: [],
      filesWritten: [],
      commandsRun: [],
      toolCalls: 0,
      finalText: assistantMessages.join('\n'),
    };
    const grade = evaluateHybridProductTask({
      workDir: storageDir,
      evidence,
      checks: task.checks,
      extra: {
        buildsCount: builds.length + todos.length,
        assistantMessages,
      },
    });

    return {
      taskId: task.id,
      category: task.category,
      passed: grade.passed,
      grade,
      evidence,
      wallMs: Date.now() - startedAt,
      steps: 1,
      freshTokens: 0,
      cacheReadTokens: 0,
      billedEquivalentTokens: 0,
      costUsd: 0,
      timedOut: false,
    };
  } finally {
    await coordinator?.close();
    deactivateInServer();
    s.dispose();
    releaseTestTempDir(storageDir);
  }
}

/** Runs one blinded end-to-end Cairn product task with hybrid deterministic + judge grading. */
export async function runProductTask(
  task: ProductTask,
  options: {
    cliModel?: CliModel;
    judgeModel?: string;
    judgeCommand?: string;
    judgeSpawnImpl?: typeof spawnSync;
    brokered?: BrokeredModel;
    repoRoot?: string;
    agentBrowser?: AgentBrowserPaths;
  } = {},
): Promise<ProductTaskResult> {
  assertBlindedProductTask(task);
  const cliModel = options.cliModel ?? defaultCliModel();

  if (task.category === 'ambiguous') {
    return runAmbiguousCoordinatorTask(task, {
      ...(options.brokered === undefined ? {} : { brokered: options.brokered }),
    });
  }
  return runDeliverableOrBrowserTask(task, {
    cliModel,
    ...(options.judgeModel === undefined ? {} : { judgeModel: options.judgeModel }),
    ...(options.judgeCommand === undefined ? {} : { judgeCommand: options.judgeCommand }),
    ...(options.judgeSpawnImpl === undefined ? {} : { judgeSpawnImpl: options.judgeSpawnImpl }),
    ...(options.agentBrowser === undefined ? {} : { agentBrowser: options.agentBrowser }),
  });
}

export async function runProductSuite(
  options: {
    taskId?: string;
    category?: ProductTask['category'];
    tasksDir?: string;
    cliModel?: CliModel;
    judgeModel?: string;
    repoRoot?: string;
  } = {},
): Promise<{
  total: number;
  passed: number;
  passRate: number;
  results: ProductTaskResult[];
}> {
  const all = options.taskId
    ? [loadProductTaskById(options.taskId, options.tasksDir)]
    : loadProductTasks(options.tasksDir);
  const filtered = options.category ? all.filter((t) => t.category === options.category) : all;

  const results: ProductTaskResult[] = [];
  for (const task of filtered) {
    results.push(
      await runProductTask(task, {
        ...(options.cliModel === undefined ? {} : { cliModel: options.cliModel }),
        ...(options.judgeModel === undefined ? {} : { judgeModel: options.judgeModel }),
        ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
      }),
    );
  }
  const passed = results.filter((r) => r.passed).length;
  return {
    total: results.length,
    passed,
    passRate: results.length > 0 ? passed / results.length : 0,
    results,
  };
}
