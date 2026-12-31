import { execFileSync } from 'node:child_process';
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
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnOwned } from '../../testing/owned-process.mjs';
import { enrollVerifyMachine } from '../../testing/verify-cairn/scripts/enroll-machine.mjs';
import { probeHostDiskFree } from './agent-passage.mjs';
import {
  buildPairwiseAssumptionMatrix,
  compareDifferentialRuns,
  runAssumptionMatrix,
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
  envOverrides = {},
  timeoutMs = 90_000,
} = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'cairn-ub-stack-'));
  const homeDir = join(tmpDir, 'home');
  const skillsDir = join(tmpDir, 'skills');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });

  const serverPort = await allocateFreePort();
  const apiBase = `http://127.0.0.1:${serverPort}`;
  const serverLogPath = join(tmpDir, 'server.log');
  const structuredErrorLogPath = join(homeDir, 'structured-errors.jsonl');

  let serverChild = null;

  const spawnServer = async (extraEnv = {}) => {
    const serverFd = openSync(serverLogPath, 'a');
    serverChild = spawnOwned('pnpm', ['exec', 'tsx', 'src/index.ts'], {
      cwd: join(repoRoot, 'apps', 'server'),
      name: 'unknown-bugs-verify-server',
      stdio: ['ignore', serverFd, serverFd],
      env: {
        ...cleanProxyEnv(process.env),
        PORT: String(serverPort),
        CAIRN_HOME: homeDir,
        CAIRN_SKILLS_DIR: skillsDir,
        CAIRN_AUTH: 'off',
        CAIRN_WEB_ORIGIN: apiBase,
        PI_CODING_AGENT_DIR: join(homeDir, 'homes', 'pi'),
        ...envOverrides,
        ...extraEnv,
      },
    }).child;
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

    return {
      repoRoot,
      tmpDir,
      homeDir,
      serverPort,
      apiBase,
      teamId,
      serverLogPath,
      structuredErrorLogPath,
      async restartServer(extraEnv = {}) {
        await stopChild(serverChild);
        await spawnServer(extraEnv);
      },
      async stop() {
        await stopChild(serverChild);
        rmSync(tmpDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    await stopChild(serverChild);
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

export function resolveLocalTsxInvocation(repoRoot, { exists = existsSync } = {}) {
  const binCandidates = [
    join(repoRoot, 'node_modules', '.bin', 'tsx'),
    join(repoRoot, 'apps', 'server', 'node_modules', '.bin', 'tsx'),
    join(repoRoot, 'apps', 'daemon', 'node_modules', '.bin', 'tsx'),
  ];
  for (const binPath of binCandidates) {
    if (exists(binPath)) return { command: binPath, prefixArgs: [] };
  }
  const cliCandidates = [
    join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    join(repoRoot, 'apps', 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    join(repoRoot, 'apps', 'daemon', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  ];
  for (const cliPath of cliCandidates) {
    if (exists(cliPath)) return { command: process.execPath, prefixArgs: [cliPath] };
  }
  return { command: 'pnpm', prefixArgs: ['--dir', repoRoot, 'exec', 'tsx'] };
}

export function buildRemoteTsxEvalCommand({
  nodeBin = MACMINI_NODE_BIN,
  repoDir = MACMINI_REPO_DIR,
  codeB64,
}) {
  return [
    `NODE="${nodeBin}"`,
    `REPO="${repoDir}"`,
    `CODE=$(printf '%s' ${JSON.stringify(codeB64)} | base64 --decode)`,
    'if [ -x "$REPO/node_modules/.bin/tsx" ]; then "$REPO/node_modules/.bin/tsx" -e "$CODE"',
    'elif [ -x "$REPO/apps/server/node_modules/.bin/tsx" ]; then "$REPO/apps/server/node_modules/.bin/tsx" -e "$CODE"',
    'elif [ -x "$REPO/apps/daemon/node_modules/.bin/tsx" ]; then "$REPO/apps/daemon/node_modules/.bin/tsx" -e "$CODE"',
    'elif [ -f "$REPO/node_modules/tsx/dist/cli.mjs" ]; then "$NODE" "$REPO/node_modules/tsx/dist/cli.mjs" -e "$CODE"',
    'elif [ -f "$REPO/apps/server/node_modules/tsx/dist/cli.mjs" ]; then "$NODE" "$REPO/apps/server/node_modules/tsx/dist/cli.mjs" -e "$CODE"',
    'elif [ -f "$REPO/apps/daemon/node_modules/tsx/dist/cli.mjs" ]; then "$NODE" "$REPO/apps/daemon/node_modules/tsx/dist/cli.mjs" -e "$CODE"',
    'elif command -v pnpm >/dev/null 2>&1; then pnpm --dir "$REPO" exec tsx -e "$CODE"',
    'else echo "tsx not found under $REPO" >&2; exit 127; fi',
  ].join('; ');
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

  const tsxInvoke = resolveLocalTsxInvocation(repoRoot);
  const todoSchemaEntry = join(repoRoot, 'packages', 'shared', 'src', 'records', 'todo.ts');
  const buildEvalLine = (entryPath) =>
    `import { createTodoBodySchema } from ${JSON.stringify(entryPath)}; const p = createTodoBodySchema.parse({ title: ${JSON.stringify(sampleTitle)}, spec: ${JSON.stringify(sampleSpec)} }); console.log(JSON.stringify({ title: String(p.title).normalize('NFC'), spec: String(p.spec ?? '').normalize('NFC') }));`;

  try {
    const out = execFileSync(
      tsxInvoke.command,
      [...tsxInvoke.prefixArgs, '-e', buildEvalLine(todoSchemaEntry)],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 15_000,
      },
    ).trim();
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
    const miniCmd = buildRemoteTsxEvalCommand({
      nodeBin: MACMINI_NODE_BIN,
      repoDir: MACMINI_REPO_DIR,
      codeB64: miniJsB64,
    });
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
