import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrollVerifyMachine } from '../../../.agents/skills/verify-cairn/scripts/enroll-machine.mjs';
import { probeHostDiskFree } from './agent-passage.mjs';
import {
  buildPairwiseAssumptionMatrix,
  compareDifferentialRuns,
  runAssumptionMatrix,
  runInvariantMonkey,
} from './unknown-bugs-sources.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MACMINI_NODE_BIN =
  process.env.CAIRN_MACMINI_NODE_BIN ||
  '$HOME/Library/Application Support/fnm/node-versions/v24.14.0/installation/bin/node';
const MACMINI_REPO_DIR = process.env.CAIRN_MACMINI_REPO_DIR || '$HOME/cairn-runner';

export function allocateFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

function killGroup(child) {
  if (!child || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {}
  }
}

function forceKillGroup(child) {
  if (!child || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {}
  }
}

async function stopChild(child, timeoutMs = 4000) {
  if (!child || child.exitCode !== null) return;
  killGroup(child);
  const deadline = Date.now() + timeoutMs;
  while (child.exitCode === null && Date.now() < deadline) {
    await sleep(80);
  }
  if (child.exitCode === null) forceKillGroup(child);
}

async function waitForHttp(url, timeoutMs, isDead) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isDead()) throw new Error(`process exited before ${url} became ready`);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return res;
    } catch {}
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${url}`);
}

function cleanProxyEnv(base) {
  const out = { ...base, NO_PROXY: '*' };
  for (const k of [
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
  ]) {
    delete out[k];
  }
  return out;
}

export async function startEphemeralVerifyStack({
  repoRoot,
  withWeb = false,
  envOverrides = {},
  timeoutMs = 90_000,
} = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'cairn-ub-stack-'));
  const homeDir = join(tmpDir, 'home');
  const skillsDir = join(tmpDir, 'skills');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });

  const serverPort = await allocateFreePort();
  const webPort = withWeb ? await allocateFreePort() : 0;
  const apiBase = `http://127.0.0.1:${serverPort}`;
  const webOrigin = withWeb ? `http://127.0.0.1:${webPort}` : apiBase;
  const serverLogPath = join(tmpDir, 'server.log');
  const webLogPath = join(tmpDir, 'web.log');
  const structuredErrorLogPath = join(homeDir, 'structured-errors.jsonl');

  let serverChild = null;
  let webChild = null;

  const spawnServer = async (extraEnv = {}) => {
    const serverFd = openSync(serverLogPath, 'a');
    serverChild = spawn('pnpm', ['exec', 'tsx', 'src/index.ts'], {
      cwd: join(repoRoot, 'apps', 'server'),
      detached: true,
      stdio: ['ignore', serverFd, serverFd],
      env: {
        ...cleanProxyEnv(process.env),
        PORT: String(serverPort),
        CAIRN_HOME: homeDir,
        CAIRN_SKILLS_DIR: skillsDir,
        CAIRN_AUTH: 'off',
        CAIRN_WEB_ORIGIN: webOrigin,
        PI_CODING_AGENT_DIR: join(homeDir, 'homes', 'pi'),
        ...envOverrides,
        ...extraEnv,
      },
    });
    await waitForHttp(`${apiBase}/api/user/me`, timeoutMs, () => serverChild.exitCode !== null);
  };

  try {
    await spawnServer();
    const teamsRes = await waitForHttp(
      `${apiBase}/api/teams`,
      30_000,
      () => serverChild.exitCode !== null,
    );
    const teams = await teamsRes.json();
    const teamId = Array.isArray(teams) ? teams[0]?.id : null;
    if (!teamId) throw new Error('verify stack returned no teamId');

    if (withWeb) {
      const webFd = openSync(webLogPath, 'a');
      webChild = spawn(
        process.execPath,
        [
          join('node_modules', 'vite', 'bin', 'vite.js'),
          '--port',
          String(webPort),
          '--strictPort',
          '--host',
          '127.0.0.1',
        ],
        {
          cwd: join(repoRoot, 'apps', 'web'),
          detached: true,
          stdio: ['ignore', webFd, webFd],
          env: {
            ...cleanProxyEnv(process.env),
            CAIRN_DEV_SERVER_PORT: String(serverPort),
          },
        },
      );
      await waitForHttp(`${webOrigin}/app`, 60_000, () => webChild.exitCode !== null);
    }

    return {
      repoRoot,
      tmpDir,
      homeDir,
      serverPort,
      webPort,
      apiBase,
      webOrigin,
      teamId,
      serverLogPath,
      webLogPath,
      structuredErrorLogPath,
      async restartServer(extraEnv = {}) {
        await stopChild(serverChild);
        await spawnServer(extraEnv);
      },
      async stop() {
        await Promise.all([stopChild(webChild), stopChild(serverChild)]);
        rmSync(tmpDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await Promise.all([stopChild(webChild), stopChild(serverChild)]);
    const tail = existsSync(serverLogPath)
      ? readFileSync(serverLogPath, 'utf8').split('\n').slice(-20).join('\n')
      : '';
    rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n${tail}`);
  }
}

async function apiJson(
  apiBase,
  method,
  pathStr,
  body = undefined,
  extraHeaders = {},
  signal = undefined,
) {
  const init = {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: signal ?? AbortSignal.timeout(15_000),
  };
  const res = await fetch(`${apiBase}${pathStr}`, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, ok: res.ok, text, data };
}

function loadPlaywright(repoRoot) {
  const candidates = [
    join(repoRoot, 'integration', 'package.json'),
    join(repoRoot, 'apps', 'web', 'package.json'),
    join(repoRoot, 'package.json'),
  ];
  for (const pkg of candidates) {
    if (!existsSync(pkg)) continue;
    try {
      const req = createRequire(pkg);
      return req('@playwright/test');
    } catch {}
  }
  throw new Error('Could not resolve @playwright/test from repoRoot');
}

export async function runRealPlaywrightMonkey({ repoRoot, stack, seed = 18501, steps = 12 } = {}) {
  const { chromium } = loadPlaywright(repoRoot);
  const browser = await chromium.launch({ headless: true });
  const wsDir = mkdtempSync(join(tmpdir(), 'cairn-monkey-ws-'));
  let projectId = null;

  try {
    const projRes = await apiJson(stack.apiBase, 'POST', '/api/projects', {
      teamId: stack.teamId,
      name: `monkey-${seed}`,
      kind: 'local',
      localPath: wsDir,
    });
    if (projRes.ok && projRes.data?.id) projectId = projRes.data.id;

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      colorScheme: 'dark',
      locale: 'zh-CN',
    });
    const page = await context.newPage();

    const monkey = await runInvariantMonkey({
      seed,
      steps,
      stepExecutor: async ({ action, probe }) => {
        const consoleErrors = [];
        const pageErrors = [];
        const onConsole = (msg) => {
          if (msg.type() === 'error') consoleErrors.push(msg.text());
        };
        const onPageError = (err) => {
          pageErrors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
        };
        page.on('console', onConsole);
        page.on('pageerror', onPageError);

        const t0 = Date.now();
        let roundTripInput;
        let roundTripOutput;
        try {
          if (action === 'open_chief') {
            await page.setViewportSize({ width: 1280, height: 800 });
            await page.goto(`${stack.webOrigin}/app`, {
              waitUntil: 'domcontentloaded',
              timeout: 25_000,
            });
            await page.waitForTimeout(450);
          } else if (action === 'open_board') {
            await page.goto(`${stack.webOrigin}/app/board`, {
              waitUntil: 'domcontentloaded',
              timeout: 25_000,
            });
            await page.waitForTimeout(450);
          } else if (action === 'open_settings') {
            await page.goto(`${stack.webOrigin}/app/settings`, {
              waitUntil: 'domcontentloaded',
              timeout: 25_000,
            });
            await page.waitForTimeout(450);
          } else if (action === 'switch_viewport_800') {
            await page.setViewportSize({ width: 800, height: 900 });
            if (!page.url().startsWith(stack.webOrigin)) {
              await page.goto(`${stack.webOrigin}/app`, {
                waitUntil: 'domcontentloaded',
                timeout: 25_000,
              });
            }
            await page.waitForTimeout(350);
          } else if (action === 'reload_current_route') {
            if (!page.url().startsWith(stack.webOrigin)) {
              await page.goto(`${stack.webOrigin}/app`, {
                waitUntil: 'domcontentloaded',
                timeout: 25_000,
              });
            } else {
              await page.reload({ waitUntil: 'domcontentloaded', timeout: 25_000 });
            }
            await page.waitForTimeout(450);
          } else if (action === 'send_unicode_probe' && probe) {
            roundTripInput = probe;
            if (projectId) {
              const todoRes = await apiJson(
                stack.apiBase,
                'POST',
                `/api/projects/${projectId}/todos`,
                {
                  title: probe,
                  spec: `Monkey probe: ${probe}`,
                },
              );
              if (todoRes.ok && todoRes.data?.title) {
                const listRes = await apiJson(
                  stack.apiBase,
                  'GET',
                  `/api/todos?teamId=${stack.teamId}`,
                );
                const found = Array.isArray(listRes.data)
                  ? listRes.data.find((t) => t.id === todoRes.data.id)
                  : null;
                roundTripOutput = found?.title ?? '';
              } else {
                roundTripOutput = '';
              }
            } else {
              roundTripOutput = '';
            }
            await page.goto(`${stack.webOrigin}/app/board`, {
              waitUntil: 'domcontentloaded',
              timeout: 25_000,
            });
            await page.waitForTimeout(350);
          }

          const metrics = await page.evaluate(() => ({
            visibleText: (document.body?.innerText ?? '').slice(0, 4000),
            viewportWidth: window.innerWidth,
            scrollWidth: document.documentElement?.scrollWidth ?? window.innerWidth,
          }));
          return {
            consoleErrors,
            pageErrors,
            visibleText: metrics.visibleText,
            loadingDurationMs: Date.now() - t0,
            viewportWidth: metrics.viewportWidth,
            scrollWidth: metrics.scrollWidth,
            ...(roundTripInput !== undefined ? { roundTripInput, roundTripOutput } : {}),
          };
        } finally {
          page.off('console', onConsole);
          page.off('pageerror', onPageError);
        }
      },
    });
    return { ...monkey, realBrowser: true };
  } finally {
    await browser.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
}

export async function runRealAssumptionMatrix({ stack } = {}) {
  const enrolled = await enrollVerifyMachine(stack.apiBase, {
    teamId: stack.teamId,
    name: `ub-matrix-${randomUUID().slice(0, 6)}`,
    cliVersion: '0.2.3',
  });

  await apiJson(stack.apiBase, 'POST', `/api/teams/${stack.teamId}/providers`, {
    providerId: 'stub-gw',
    label: 'Stub Gateway',
    baseUrl: 'http://127.0.0.1:9/v1',
    api: 'openai-completions',
    authHeader: true,
    compat: { supportsDeveloperRole: false },
    models: [{ id: 'stub-model', name: 'stub-model' }],
  });
  await apiJson(stack.apiBase, 'PATCH', `/api/teams/${stack.teamId}/routing-rules/coordinator`, {
    provider: 'stub-gw',
    modelId: 'stub-model',
    machineId: enrolled.machineId,
  });

  let restartedOnce = false;
  const matrix = buildPairwiseAssumptionMatrix();
  const result = await runAssumptionMatrix({
    matrix,
    scenarioRunner: async (tc) => {
      const wsBase = mkdtempSync(join(tmpdir(), 'cairn-matrix-'));
      try {
        const wsPath =
          tc.env.path_layout === 'spaces_and_unicode_paths'
            ? join(wsBase, '项目 路径 🚀', 'workspace dir')
            : join(wsBase, 'repo');
        mkdirSync(wsPath, { recursive: true });
        writeFileSync(join(wsPath, 'README.md'), `# ${tc.id}\n`);

        const probeText =
          tc.env.text_script === 'cjk_emoji_rtl'
            ? `[${tc.id}] 修复中文搜索与派发 🚀 مرحبا`
            : `[${tc.id}] ASCII task dispatch check`;

        const headers = {};
        if (tc.env.clock_skew === 'skew_plus_5m') {
          headers['x-client-time'] = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        }
        if (tc.env.timezone === 'Asia/Shanghai') {
          headers['x-client-timezone'] = 'Asia/Shanghai';
        }

        const projRes = await apiJson(
          stack.apiBase,
          'POST',
          '/api/projects',
          {
            teamId: stack.teamId,
            name: tc.env.text_script === 'cjk_emoji_rtl' ? `项目-${tc.id}` : `proj-${tc.id}`,
            kind: 'local',
            localPath: wsPath,
            localMachineId: enrolled.machineId,
          },
          headers,
        );
        if (!projRes.ok || !projRes.data?.id) {
          return {
            ok: false,
            error: `create project failed (${projRes.status}): ${projRes.text.slice(0, 200)}`,
          };
        }
        const projectId = projRes.data.id;
        if (projRes.data.localPath !== wsPath) {
          return {
            ok: false,
            error: `project localPath mismatch: expected "${wsPath}" got "${projRes.data.localPath}"`,
          };
        }

        const clientMsgId = `ub-${tc.id}-${randomUUID().slice(0, 8)}`;
        if (tc.env.offline === 'offline_drop') {
          const ac = new AbortController();
          ac.abort();
          try {
            await apiJson(
              stack.apiBase,
              'POST',
              `/api/teams/${stack.teamId}/chief/threads`,
              { content: probeText, projectId, clientMessageId: clientMsgId },
              headers,
              ac.signal,
            );
          } catch {}
        }

        const threadRes = await apiJson(
          stack.apiBase,
          'POST',
          `/api/teams/${stack.teamId}/chief/threads`,
          { content: probeText, projectId, clientMessageId: clientMsgId },
          headers,
        );
        if (!threadRes.ok || !threadRes.data?.thread?.id) {
          return {
            ok: false,
            error: `chief thread failed (${threadRes.status}): ${threadRes.text.slice(0, 200)}`,
          };
        }
        const threadId = threadRes.data.thread.id;

        const todoPayload = {
          title: probeText,
          spec: `Matrix scenario ${tc.id}: ${probeText}`,
          machineId: enrolled.machineId,
        };

        let todoId;
        if (tc.env.concurrent_clients === 'two_clients_simultaneous') {
          const [r1, r2] = await Promise.all([
            apiJson(
              stack.apiBase,
              'POST',
              `/api/projects/${projectId}/todos`,
              todoPayload,
              headers,
            ),
            apiJson(
              stack.apiBase,
              'POST',
              `/api/projects/${projectId}/todos`,
              { ...todoPayload, title: `${probeText} #2` },
              headers,
            ),
          ]);
          if (!r1.ok || !r2.ok) {
            return {
              ok: false,
              error: `concurrent todo create failed (${r1.status}, ${r2.status})`,
            };
          }
          todoId = r1.data.id;
        } else {
          const r1 = await apiJson(
            stack.apiBase,
            'POST',
            `/api/projects/${projectId}/todos`,
            todoPayload,
            headers,
          );
          if (!r1.ok || !r1.data?.id) {
            return {
              ok: false,
              error: `todo create failed (${r1.status}): ${r1.text.slice(0, 200)}`,
            };
          }
          todoId = r1.data.id;
        }

        if (tc.env.disk_full === 'enospc_low_disk') {
          const lowDisk = probeHostDiskFree(wsPath, () => ({
            bsize: 4096,
            bavail: 12_800,
            blocks: 1_000_000,
          }));
          if (lowDisk.ok !== false) {
            return { ok: false, error: 'probeHostDiskFree failed to detect low-disk condition' };
          }
        }

        if (tc.env.sleep_wake === 'suspended_wake') {
          await sleep(150);
        }

        if (tc.env.restart_mid_op === 'restart_mid_turn' && !restartedOnce) {
          restartedOnce = true;
          await stack.restartServer({
            TZ: tc.env.timezone === 'Asia/Shanghai' ? 'Asia/Shanghai' : 'UTC',
          });
        }

        const [todosAfter, threadAfter] = await Promise.all([
          apiJson(stack.apiBase, 'GET', `/api/todos?teamId=${stack.teamId}`),
          apiJson(stack.apiBase, 'GET', `/api/teams/${stack.teamId}/chief/threads/${threadId}`),
        ]);
        if (!todosAfter.ok || !Array.isArray(todosAfter.data)) {
          return { ok: false, error: `GET /api/todos failed (${todosAfter.status})` };
        }
        const persistedTodo = todosAfter.data.find((t) => t.id === todoId);
        if (!persistedTodo) {
          return {
            ok: false,
            error: `todo ${todoId} lost after scenario (${tc.stressed.join('+')})`,
          };
        }
        if (String(persistedTodo.title).normalize('NFC') !== probeText.normalize('NFC')) {
          return {
            ok: false,
            error: `todo title round-trip mismatch: expected "${probeText}" got "${persistedTodo.title}"`,
          };
        }
        if (!threadAfter.ok || threadAfter.data?.id !== threadId) {
          return { ok: false, error: `GET chief thread failed (${threadAfter.status})` };
        }

        return { ok: true };
      } finally {
        rmSync(wsBase, { recursive: true, force: true });
      }
    },
  });

  return { ...result, realVerifyStack: true };
}

export async function runRealDifferentialRuns({ repoRoot, stack } = {}) {
  const runs = [];
  const sampleTitle = '差异测试：中文与路径归一化 🚀';
  const sampleSpec = 'Verify consistent Cairn task outcome across runners and runtimes';

  const twMachine = await enrollVerifyMachine(stack.apiBase, {
    teamId: stack.teamId,
    name: `diff-tw-dev-${randomUUID().slice(0, 6)}`,
    cliVersion: '0.2.3',
  });

  const wsDir = mkdtempSync(join(tmpdir(), 'cairn-diff-'));
  try {
    const projRes = await apiJson(stack.apiBase, 'POST', '/api/projects', {
      teamId: stack.teamId,
      name: 'diff-project',
      kind: 'local',
      localPath: wsDir,
      localMachineId: twMachine.machineId,
    });
    if (!projRes.ok || !projRes.data?.id) {
      runs.push({
        label: 'tw-dev-runner/tsx',
        exitCode: 1,
        status: 'failed',
        payload: `project create failed (${projRes.status})`,
      });
    } else {
      const todoRes = await apiJson(
        stack.apiBase,
        'POST',
        `/api/projects/${projRes.data.id}/todos`,
        {
          title: sampleTitle,
          spec: sampleSpec,
          machineId: twMachine.machineId,
        },
      );
      const listRes = await apiJson(stack.apiBase, 'GET', `/api/todos?teamId=${stack.teamId}`);
      const found = Array.isArray(listRes.data)
        ? listRes.data.find((t) => t.id === todoRes.data?.id)
        : null;
      const canonical = found
        ? JSON.stringify({
            title: String(found.title).normalize('NFC'),
            spec: String(found.spec ?? '').normalize('NFC'),
          })
        : 'missing';
      runs.push({
        label: 'tw-dev-runner/server-api',
        exitCode: found ? 0 : 1,
        status: found ? 'completed' : 'failed',
        payload: canonical,
      });
    }
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }

  const tsxBin = join(repoRoot, 'apps', 'server', 'node_modules', '.bin', 'tsx');
  const todoSchemaEntry = join(repoRoot, 'packages', 'shared', 'src', 'records', 'todo.ts');
  const buildEvalLine = (entryPath) =>
    `import { createTodoBodySchema } from ${JSON.stringify(entryPath)}; const p = createTodoBodySchema.parse({ title: ${JSON.stringify(sampleTitle)}, spec: ${JSON.stringify(sampleSpec)} }); console.log(JSON.stringify({ title: String(p.title).normalize('NFC'), spec: String(p.spec ?? '').normalize('NFC') }));`;

  try {
    const out = execFileSync(tsxBin, ['-e', buildEvalLine(todoSchemaEntry)], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 15_000,
    }).trim();
    runs.push({
      label: 'tw-dev-runtime/shared-tsx',
      exitCode: 0,
      status: 'completed',
      payload: out,
    });
  } catch (err) {
    runs.push({
      label: 'tw-dev-runtime/shared-tsx',
      exitCode: 1,
      status: 'failed',
      payload: String(err instanceof Error ? err.message : err).slice(0, 300),
    });
  }

  try {
    const miniEntry = `${MACMINI_REPO_DIR}/packages/shared/src/records/todo.ts`;
    const miniJsB64 = Buffer.from(buildEvalLine(miniEntry), 'utf8').toString('base64');
    const miniCmd = [
      `NODE="${MACMINI_NODE_BIN}"`,
      `REPO="${MACMINI_REPO_DIR}"`,
      `TSX="$REPO/apps/daemon/node_modules/tsx/dist/cli.mjs"`,
      `CODE=$(printf '%s' ${JSON.stringify(miniJsB64)} | base64 --decode)`,
      `"$NODE" "$TSX" -e "$CODE"`,
    ].join('; ');
    const miniOut = execFileSync(
      'ssh',
      ['-o', 'ConnectTimeout=5', '-o', 'BatchMode=yes', 'macmini', miniCmd],
      { encoding: 'utf8', timeout: 20_000 },
    ).trim();
    runs.push({
      label: 'macmini-runner/darwin-node',
      exitCode: 0,
      status: 'completed',
      payload: miniOut,
    });
  } catch (err) {
    runs.push({
      label: 'macmini-runner/darwin-node',
      exitCode: 1,
      status: 'failed',
      payload: String(err instanceof Error ? err.message : err).slice(0, 300),
    });
  }

  return {
    runs,
    diffs: compareDifferentialRuns(runs),
  };
}
