import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect as createNetConnection, createServer as createNetServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnOwned } from '../../testing/owned-process.mjs';
import {
  enrollVerifyMachine,
  writeDaemonMachineJson,
} from '../../testing/verify-cairn/scripts/enroll-machine.mjs';
import { assertIsolatedTarget, auditSessionStatuses, auditStreamsDir } from './gate2-real-run.mjs';

const FORBIDDEN_PORTS = new Set([8787, 5173, 8399]);
const WAITING_STATUSES = new Set(['opening', 'rate_limited', 'parked_offline']);
const STUCK_ACTIVE_THRESHOLD_MS = 120_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function allocateEphemeralPort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) rejectPort(err);
        else if (FORBIDDEN_PORTS.has(port)) rejectPort(new Error(`Refused protected port ${port}`));
        else resolvePort(port);
      });
    });
  });
}

function cleanProxyEnv(base) {
  const out = { ...base, NO_PROXY: '*' };
  for (const key of [
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
  ]) {
    delete out[key];
  }
  return out;
}

export function assertSafeSoakTarget({ homeDir, ports = [] }) {
  for (const port of ports) {
    if (port != null && FORBIDDEN_PORTS.has(Number(port))) {
      throw new Error(`Refusing to target protected port ${port}`);
    }
  }
  if (homeDir) {
    assertIsolatedTarget({ homeDir });
    const prodDaemonHome = join(homedir(), '.cairn');
    const resolvedHome = resolve(homeDir);
    if (resolvedHome === prodDaemonHome) {
      throw new Error(`Refusing to target production daemon home ${prodDaemonHome}`);
    }
  }
}

export function sampleProcessRssMb(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const kb = Number.parseInt(out, 10);
    if (!Number.isFinite(kb) || kb <= 0) return null;
    return Number((kb / 1024).toFixed(2));
  } catch {
    return null;
  }
}

function selfAndAncestorPids() {
  const set = new Set([process.pid]);
  let cur = process.pid;
  for (let i = 0; i < 16; i += 1) {
    let ppid = 0;
    try {
      ppid = Number.parseInt(
        execFileSync('ps', ['-o', 'ppid=', '-p', String(cur)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim(),
        10,
      );
    } catch {
      break;
    }
    if (!Number.isInteger(ppid) || ppid <= 1 || set.has(ppid)) break;
    set.add(ppid);
    cur = ppid;
  }
  return set;
}

export function findOrphanProcesses({ markers = [], ports = [], excludePids = [] } = {}) {
  const protectedPids = new Set([...selfAndAncestorPids(), ...excludePids]);
  const expandedMarkers = [];
  for (const raw of markers) {
    if (!raw || typeof raw !== 'string') continue;
    expandedMarkers.push(raw);
    try {
      const real = realpathSync(raw);
      if (!expandedMarkers.includes(real)) expandedMarkers.push(real);
    } catch {}
  }

  const found = new Map();
  if (expandedMarkers.length > 0) {
    try {
      const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const line of out.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!match) continue;
        const pid = Number.parseInt(match[1], 10);
        const ppid = Number.parseInt(match[2], 10);
        const command = match[3].trim();
        if (!Number.isInteger(pid) || protectedPids.has(pid)) continue;
        if (expandedMarkers.some((m) => command.includes(m))) {
          found.set(pid, { pid, ppid, command: command.slice(0, 240), source: 'ps' });
        }
      }
    } catch {}
  }

  for (const port of ports) {
    if (!Number.isInteger(port) || port <= 0) continue;
    try {
      const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp', '-Fc'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let currentPid = null;
      for (const line of out.split('\n')) {
        if (line.startsWith('p')) {
          currentPid = Number.parseInt(line.slice(1), 10);
        } else if (line.startsWith('c') && Number.isInteger(currentPid)) {
          if (!protectedPids.has(currentPid) && !found.has(currentPid)) {
            found.set(currentPid, {
              pid: currentPid,
              ppid: null,
              command: `${line.slice(1)} listening on :${port}`,
              source: 'lsof',
            });
          }
        }
      }
    } catch {}
  }

  return [...found.values()];
}

function groupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(child, signal) {
  if (!child || !Number.isInteger(child.pid)) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

async function stopChildProcess(child, timeoutMs = 6000) {
  if (!child || !Number.isInteger(child.pid)) return;
  const pid = child.pid;
  const isAlive = () => (child.exitCode === null && child.signalCode === null) || groupAlive(pid);
  if (!isAlive()) return;
  killGroup(child, 'SIGTERM');
  const deadline = Date.now() + timeoutMs;
  while (isAlive() && Date.now() < deadline) {
    await sleep(80);
  }
  if (isAlive()) {
    killGroup(child, 'SIGKILL');
    const killDeadline = Date.now() + 2000;
    while (isAlive() && Date.now() < killDeadline) {
      await sleep(50);
    }
  }
}

function resolveTsxCli(repoRoot, appName) {
  const candidates = [
    join(repoRoot, 'apps', appName, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const req = createRequire(join(repoRoot, 'apps', appName, 'package.json'));
  return req.resolve('tsx/cli');
}

async function waitForHttpOk(url, timeoutMs, isDead) {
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

export async function startControllableFakeLlm() {
  let remaining429 = 0;
  let totalRequests = 0;
  let rateLimitedRequests = 0;
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'soak-model', object: 'model', created: 1700000000, owned_by: 'soak' }],
        }),
      );
      return;
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      res
        .writeHead(404, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    totalRequests += 1;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (remaining429 > 0) {
      remaining429 -= 1;
      rateLimitedRequests += 1;
      res
        .writeHead(429, {
          'content-type': 'application/json',
          'retry-after': '1',
        })
        .end(
          JSON.stringify({
            error: {
              message: 'Too many requests (injected 429 fault)',
              type: 'rate_limit_error',
              code: 'rate_limit_exceeded',
            },
          }),
        );
      return;
    }

    const model = String(body.model || 'soak-model');
    const reply = 'soak-ok';
    if (body.stream !== false) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const base = {
        id: `chatcmpl-soak-${totalRequests}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
      };
      res.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: reply }, finish_reason: null }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        id: `chatcmpl-soak-${totalRequests}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: reply },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }),
    );
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    armRateLimit429(count = 1) {
      remaining429 = Math.max(0, Number(count) || 0);
    },
    getStats() {
      return { totalRequests, rateLimitedRequests, remaining429 };
    },
    close() {
      server.closeAllConnections?.();
      return new Promise((resolveClose) => {
        const timer = setTimeout(resolveClose, 2000);
        server.close(() => {
          clearTimeout(timer);
          resolveClose();
        });
      });
    },
  };
}

export async function startTcpFaultProxy(targetHost, targetPort) {
  let blackout = false;
  let droppedCount = 0;
  const activeSockets = new Set();

  const server = createNetServer((clientSocket) => {
    if (blackout) {
      droppedCount += 1;
      clientSocket.destroy();
      return;
    }
    const upstream = createNetConnection({ host: targetHost, port: targetPort });
    activeSockets.add(clientSocket);
    activeSockets.add(upstream);

    clientSocket.on('close', () => activeSockets.delete(clientSocket));
    upstream.on('close', () => activeSockets.delete(upstream));
    clientSocket.on('error', () => upstream.destroy());
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    async dropAllConnections(blackoutMs = 800) {
      blackout = true;
      const snapshot = [...activeSockets];
      for (const sock of snapshot) {
        droppedCount += 1;
        sock.destroy();
      }
      activeSockets.clear();
      await sleep(blackoutMs);
      blackout = false;
      return { socketsDropped: snapshot.length, totalDropped: droppedCount };
    },
    getStats() {
      return { activeSockets: activeSockets.size, droppedCount, blackout };
    },
    close() {
      blackout = true;
      for (const sock of [...activeSockets]) sock.destroy();
      activeSockets.clear();
      return new Promise((resolveClose) => {
        const timer = setTimeout(resolveClose, 2000);
        server.close(() => {
          clearTimeout(timer);
          resolveClose();
        });
      });
    },
  };
}

async function apiJson(
  origin,
  method,
  pathStr,
  body = undefined,
  headers = {},
  timeoutMs = 15_000,
) {
  const init = {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  };
  const res = await fetch(`${origin}${pathStr}`, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  return { status: res.status, ok: res.ok, text, data };
}

function initScratchGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# soak workspace\n', 'utf8');
  execFileSync('git', ['init', '--quiet', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'user.name=soak',
      '-c',
      'user.email=soak@example.invalid',
      'add',
      'README.md',
    ],
    { stdio: 'ignore' },
  );
  execFileSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'user.name=soak',
      '-c',
      'user.email=soak@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'init',
    ],
    { stdio: 'ignore' },
  );
}

function readStructuredErrorLines(paths) {
  const errors = [];
  for (const filePath of paths) {
    if (!filePath || !existsSync(filePath)) continue;
    const raw = readFileSync(filePath, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.level === 'error' || entry?.level === 'fatal') {
          errors.push({
            file: filePath,
            source: entry.source ?? 'structured-log',
            message: String(entry.message ?? entry.error ?? 'structured error'),
            at: entry.at ?? null,
          });
        }
      } catch {}
    }
  }
  return errors;
}

export async function startIsolatedSoakStack({
  repoRoot,
  withDaemon = true,
  timeoutMs = 90_000,
  keepTempDir = false,
} = {}) {
  const stackId = randomUUID();
  const tmpDir = mkdtempSync(join(tmpdir(), 'cairn-soak-stack-'));
  const homeDir = join(tmpDir, 'home');
  const skillsDir = join(homeDir, 'skills');
  const daemonHome = join(tmpDir, 'daemon-home');
  const projectDir = join(tmpDir, 'workspace');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(daemonHome, { recursive: true });
  initScratchGitRepo(projectDir);

  const serverPort = await allocateEphemeralPort();
  assertSafeSoakTarget({ homeDir, ports: [serverPort] });

  const fakeLlm = await startControllableFakeLlm();
  const tcpProxy = await startTcpFaultProxy('127.0.0.1', serverPort);

  const apiBase = `http://127.0.0.1:${serverPort}`;
  const serverLogPath = join(tmpDir, 'server.log');
  const daemonLogPath = join(tmpDir, 'daemon.log');

  let serverChild = null;
  let daemonChild = null;
  let expectedServerStop = false;
  let expectedDaemonStop = false;
  let unexpectedCrashes = [];
  let teamId = null;
  let projectId = null;
  let providerRecordId = null;
  let machineInfo = null;

  const serverTsxCli = resolveTsxCli(repoRoot, 'server');
  const daemonTsxCli = resolveTsxCli(repoRoot, 'daemon');

  const spawnServer = async () => {
    expectedServerStop = false;
    const serverFd = openSync(serverLogPath, 'a');
    const owned = spawnOwned(process.execPath, [serverTsxCli, 'src/index.ts'], {
      cwd: join(repoRoot, 'apps', 'server'),
      name: 'soak-verify-server',
      stdio: ['ignore', serverFd, serverFd],
      env: {
        ...cleanProxyEnv(process.env),
        PORT: String(serverPort),
        CAIRN_HOME: homeDir,
        CAIRN_SKILLS_DIR: skillsDir,
        CAIRN_AUTH: 'off',
        CAIRN_WEB_ORIGIN: apiBase,
        PI_CODING_AGENT_DIR: join(homeDir, 'homes', 'pi'),
        CAIRN_VERIFY_STACK_ID: stackId,
      },
    });
    const child = owned.child;
    serverChild = child;
    child.once('exit', (code, signal) => {
      if (!expectedServerStop) {
        unexpectedCrashes.push({
          component: 'server',
          code,
          signal,
          at: new Date().toISOString(),
        });
      }
    });
    await waitForHttpOk(`${apiBase}/api/user/me`, timeoutMs, () => child.exitCode !== null);
  };

  const waitForMachineState = async (expectConnected, waitMs = 30_000) => {
    if (!machineInfo || !teamId) return false;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      try {
        const res = await apiJson(apiBase, 'GET', `/api/teams/${teamId}/chief/diagnostics`);
        const machines = Array.isArray(res.data?.machines) ? res.data.machines : [];
        const hit = machines.find((m) => m.id === machineInfo.machineId);
        if (expectConnected && hit?.online === true && hit?.hubConnected === true) return true;
        if (!expectConnected && (hit?.hubConnected !== true || hit?.online !== true)) {
          return true;
        }
      } catch {}
      await sleep(300);
    }
    return false;
  };

  const spawnDaemon = async () => {
    if (!machineInfo) throw new Error('Cannot spawn daemon before enrollment');
    expectedDaemonStop = false;
    const daemonFd = openSync(daemonLogPath, 'a');
    const owned = spawnOwned(
      process.execPath,
      [
        daemonTsxCli,
        'src/cli.ts',
        'start',
        '--foreground',
        '--server',
        tcpProxy.origin,
        '--team',
        teamId,
        '--name',
        machineInfo.name,
      ],
      {
        cwd: join(repoRoot, 'apps', 'daemon'),
        name: 'soak-verify-daemon',
        stdio: ['ignore', daemonFd, daemonFd],
        env: {
          ...cleanProxyEnv(process.env),
          CAIRN_HOME: daemonHome,
          CAIRN_AGENT_IMPORT_HOME: homeDir,
          PI_CODING_AGENT_DIR: join(daemonHome, 'homes', 'pi'),
          CAIRN_VERIFY_STACK_ID: stackId,
        },
      },
    );
    const child = owned.child;
    daemonChild = child;
    child.once('exit', (code, signal) => {
      if (!expectedDaemonStop) {
        unexpectedCrashes.push({
          component: 'daemon',
          code,
          signal,
          at: new Date().toISOString(),
        });
      }
    });
    const online = await waitForMachineState(true, 60_000);
    if (!online) throw new Error(`verify daemon ${machineInfo.name} did not connect within 60s`);
  };

  try {
    await spawnServer();
    const teamsRes = await apiJson(apiBase, 'GET', '/api/teams');
    teamId = Array.isArray(teamsRes.data) ? teamsRes.data[0]?.id : null;
    if (!teamId) throw new Error('Isolated soak server returned no teamId');

    const providerRes = await apiJson(apiBase, 'POST', `/api/teams/${teamId}/providers`, {
      providerId: 'soak-relay',
      label: 'Soak Relay',
      baseUrl: fakeLlm.baseUrl,
      api: 'openai-completions',
      authHeader: true,
      apiKey: 'sk-soak-fake-key',
      models: [{ id: 'soak-model', name: 'Soak Model' }],
    });
    if (!providerRes.ok || !providerRes.data?.id) {
      throw new Error(`Failed to seed soak provider: ${providerRes.status} ${providerRes.text}`);
    }
    providerRecordId = providerRes.data.id;

    const projectRes = await apiJson(apiBase, 'POST', '/api/projects', {
      teamId,
      name: `soak-${stackId.slice(0, 8)}`,
      kind: 'local',
      localPath: projectDir,
    });
    if (!projectRes.ok || !projectRes.data?.id) {
      throw new Error(`Failed to seed soak project: ${projectRes.status} ${projectRes.text}`);
    }
    projectId = projectRes.data.id;

    if (withDaemon) {
      const machineName = `verify-soak-${stackId.slice(0, 8)}`;
      const enrolled = await enrollVerifyMachine(apiBase, { teamId, name: machineName });
      writeDaemonMachineJson(daemonHome, {
        machineId: enrolled.machineId,
        token: enrolled.token,
        teamId,
        serverUrl: tcpProxy.origin,
      });
      machineInfo = { ...enrolled, name: machineName };
      await spawnDaemon();
    }

    return {
      stackId,
      tmpDir,
      homeDir,
      daemonHome,
      projectDir,
      serverPort,
      proxyPort: tcpProxy.port,
      fakeLlmPort: fakeLlm.port,
      apiBase,
      proxyOrigin: tcpProxy.origin,
      teamId,
      projectId,
      machineInfo,
      serverLogPath,
      daemonLogPath,
      fakeLlm,
      tcpProxy,
      getServerPid() {
        return serverChild?.pid ?? null;
      },
      getDaemonPid() {
        return daemonChild?.pid ?? null;
      },
      sampleServerRssMb() {
        return sampleProcessRssMb(serverChild?.pid ?? null);
      },
      sampleDaemonRssMb() {
        return sampleProcessRssMb(daemonChild?.pid ?? null);
      },
      drainUnexpectedCrashes() {
        const drained = unexpectedCrashes;
        unexpectedCrashes = [];
        return drained;
      },
      readStructuredErrors() {
        return readStructuredErrorLines([
          join(homeDir, 'structured-errors.jsonl'),
          join(daemonHome, 'structured-errors.jsonl'),
        ]);
      },
      auditPersistence() {
        const streams = auditStreamsDir(join(homeDir, 'streams'));
        const dbPath = existsSync(join(homeDir, 'server', 'server.db'))
          ? join(homeDir, 'server', 'server.db')
          : join(homeDir, 'server.db');
        const sessions = auditSessionStatuses(dbPath);
        return {
          streams,
          sessions,
          violations: [...streams.violations, ...sessions.violations],
        };
      },
      async restartServer() {
        expectedServerStop = true;
        await stopChildProcess(serverChild);
        await spawnServer();
        if (withDaemon) {
          await waitForMachineState(true, 30_000);
        }
      },
      async injectRateLimit429() {
        fakeLlm.armRateLimit429(1);
        const testRes = await apiJson(
          apiBase,
          'POST',
          `/api/teams/${teamId}/providers/${providerRecordId}/test`,
          { model: 'soak-model' },
        );
        const statsAfter429 = fakeLlm.getStats();
        const recoveryRes = await apiJson(apiBase, 'POST', `/api/teams/${teamId}/chief/threads`, {
          content: `rate-limit-recovery-${Date.now()}`,
          clientMessageId: `rl-rec-${Date.now()}`,
        });
        const serverHealthy = (await apiJson(apiBase, 'GET', '/api/server/version')).ok;
        const rateLimitObserved =
          statsAfter429.rateLimitedRequests > 0 &&
          (testRes.status === 429 ||
            testRes.data?.failure === 'rate-limit' ||
            testRes.data?.ok === false);
        return {
          ok: serverHealthy && rateLimitObserved && recoveryRes.ok,
          rateLimitObserved,
          testStatus: testRes.status,
          testFailure: testRes.data?.failure ?? null,
          recoveryStatus: recoveryRes.status,
          recoveryOk: recoveryRes.ok,
        };
      },
      async injectRunnerOffline(offlineMs = 1500) {
        if (!withDaemon || !daemonChild) {
          return { ok: true, skipped: true };
        }
        expectedDaemonStop = true;
        await stopChildProcess(daemonChild);
        const observedOffline = await waitForMachineState(false, 15_000);
        const todoWhileOffline = await apiJson(
          apiBase,
          'POST',
          `/api/projects/${projectId}/todos`,
          {
            title: `offline-runner-probe-${Date.now()}`,
            spec: 'created while runner intentionally offline',
          },
        );
        await sleep(offlineMs);
        await spawnDaemon();
        const reconnected = await waitForMachineState(true, 30_000);
        return {
          ok: observedOffline && todoWhileOffline.ok && reconnected,
          observedOffline,
          todoCreatedWhileOffline: todoWhileOffline.ok,
          reconnected,
        };
      },
      async injectNetworkDrop(blackoutMs = 800) {
        const dropRes = await tcpProxy.dropAllConnections(blackoutMs);
        let proxyRecovered = false;
        for (let i = 0; i < 20; i += 1) {
          try {
            const res = await apiJson(
              tcpProxy.origin,
              'GET',
              '/api/server/version',
              undefined,
              {},
              3000,
            );
            if (res.ok) {
              proxyRecovered = true;
              break;
            }
          } catch {}
          await sleep(200);
        }
        const reconnected = withDaemon ? await waitForMachineState(true, 30_000) : true;
        return {
          ok: proxyRecovered && reconnected,
          socketsDropped: dropRes.socketsDropped,
          proxyRecovered,
          reconnected,
        };
      },
      async injectDeployMidTask() {
        const leaseOwner = randomUUID();
        const todoRes = await apiJson(apiBase, 'POST', `/api/projects/${projectId}/todos`, {
          title: `deploy-mid-task-${Date.now()}`,
          spec: 'active task during simulated rolling deploy',
        });
        const acquireRes = await apiJson(apiBase, 'PUT', '/api/server/deploy/lease', {
          owner: leaseOwner,
          ttlMs: 30_000,
        });
        const readLease = await apiJson(apiBase, 'GET', '/api/server/deploy/lease');
        expectedServerStop = true;
        await stopChildProcess(serverChild);
        await spawnServer();
        const releaseRes = await apiJson(apiBase, 'DELETE', '/api/server/deploy/lease', {
          owner: leaseOwner,
        });
        const reconnected = withDaemon ? await waitForMachineState(true, 30_000) : true;
        const todoStillReadable =
          todoRes.data?.id != null
            ? (await apiJson(apiBase, 'GET', `/api/todos/${todoRes.data.id}`)).ok
            : false;
        return {
          ok:
            todoRes.ok &&
            acquireRes.ok &&
            readLease.ok &&
            releaseRes.ok &&
            reconnected &&
            todoStillReadable,
          leaseAcquired: acquireRes.ok,
          leaseReleased: releaseRes.ok,
          reconnected,
          todoStillReadable,
        };
      },
      async stop({ deferCleanup = false } = {}) {
        expectedServerStop = true;
        expectedDaemonStop = true;
        await Promise.all([stopChildProcess(daemonChild), stopChildProcess(serverChild)]);
        await Promise.all([tcpProxy.close().catch(() => {}), fakeLlm.close().catch(() => {})]);
        await sleep(300);
        const orphans = findOrphanProcesses({
          markers: [homeDir, daemonHome, stackId, `http://127.0.0.1:${tcpProxy.port}`],
          ports: [serverPort],
        });
        if (!keepTempDir && !deferCleanup && orphans.length === 0) {
          rmSync(tmpDir, { recursive: true, force: true });
        }
        return { orphans };
      },
      cleanupTempDir() {
        if (!keepTempDir) {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    expectedServerStop = true;
    expectedDaemonStop = true;
    await Promise.all([
      stopChildProcess(daemonChild),
      stopChildProcess(serverChild),
      tcpProxy.close().catch(() => {}),
      fakeLlm.close().catch(() => {}),
    ]);
    const tail = existsSync(serverLogPath)
      ? readFileSync(serverLogPath, 'utf8').split('\n').slice(-25).join('\n')
      : '';
    if (!keepTempDir) rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n${tail}`);
  }
}

async function checkWaitingTasksAndSessions(apiBase, teamId) {
  const tasksRes = await apiJson(apiBase, 'GET', `/api/tasks?teamId=${encodeURIComponent(teamId)}`);
  if (!tasksRes.ok) {
    return {
      stuckTask: null,
      error: { source: 'server', message: `GET /api/tasks returned HTTP ${tasksRes.status}` },
    };
  }
  const entries = Array.isArray(tasksRes.data?.entries) ? tasksRes.data.entries : [];
  for (const entry of entries) {
    if (entry?.kind !== 'todo' || entry?.oarSessionId == null || entry?.archivedAt != null) {
      continue;
    }
    const sessRes = await apiJson(apiBase, 'GET', `/api/oar/sessions/${entry.oarSessionId}`);
    if (!sessRes.ok) continue;
    const sess = sessRes.data?.session;
    if (!sess) continue;
    const ageMs = Date.now() - Number(sess.updatedAt ?? sess.createdAt ?? Date.now());
    const hasReason =
      entry.waitingOn != null ||
      entry.quotaWait != null ||
      entry.retry != null ||
      (Array.isArray(entry.blockedBy) && entry.blockedBy.length > 0);
    if (WAITING_STATUSES.has(sess.status) && !hasReason) {
      return {
        stuckTask: {
          taskId: entry.id ?? entry.oarSessionId,
          waitMs: Math.max(0, ageMs),
          reason: null,
          status: sess.status,
        },
        error: null,
      };
    }
    if (sess.status === 'active' && ageMs > STUCK_ACTIVE_THRESHOLD_MS) {
      return {
        stuckTask: {
          taskId: entry.id ?? entry.oarSessionId,
          waitMs: ageMs,
          reason: null,
          status: sess.status,
        },
        error: null,
      };
    }
  }
  const sessionsRes = await apiJson(apiBase, 'GET', '/api/oar/sessions?kind=worker&limit=100');
  if (sessionsRes.ok && Array.isArray(sessionsRes.data?.sessions)) {
    const reasonBySession = new Set(
      entries
        .filter(
          (e) =>
            e?.oarSessionId != null &&
            (e.waitingOn != null ||
              e.quotaWait != null ||
              e.retry != null ||
              (Array.isArray(e.blockedBy) && e.blockedBy.length > 0)),
        )
        .map((e) => e.oarSessionId),
    );
    for (const sess of sessionsRes.data.sessions) {
      const ageMs = Date.now() - Number(sess.updatedAt ?? sess.createdAt ?? Date.now());
      if (WAITING_STATUSES.has(sess.status) && !reasonBySession.has(sess.id) && ageMs > 60_000) {
        return {
          stuckTask: {
            taskId: sess.id,
            waitMs: ageMs,
            reason: null,
            status: sess.status,
          },
          error: null,
        };
      }
      if (sess.status === 'active' && ageMs > STUCK_ACTIVE_THRESHOLD_MS) {
        return {
          stuckTask: {
            taskId: sess.id,
            waitMs: ageMs,
            reason: null,
            status: sess.status,
          },
          error: null,
        };
      }
    }
  }
  return { stuckTask: null, error: null };
}

export async function runVerifyStackSoakSession({
  repoRoot,
  targetUrl = null,
  homeDir = null,
  serverPid = null,
  artifactDir = null,
  runSoakSessionFn,
  soakOptions = {},
}) {
  const managed = !targetUrl;
  let stack = null;
  let effectiveApiBase = targetUrl ? targetUrl.replace(/\/$/, '') : null;
  let effectiveHomeDir = homeDir ? resolve(homeDir) : null;
  let effectiveServerPid = Number.isInteger(serverPid) ? serverPid : null;
  let effectiveTeamId = null;
  let effectiveProjectId = null;
  const faultResults = [];
  const serverRssSamplesMb = [];
  const daemonRssSamplesMb = [];

  if (artifactDir) {
    mkdirSync(artifactDir, { recursive: true });
  }

  try {
    if (managed) {
      stack = await startIsolatedSoakStack({ repoRoot, withDaemon: true });
      effectiveApiBase = stack.apiBase;
      effectiveHomeDir = stack.homeDir;
      effectiveServerPid = stack.getServerPid();
      effectiveTeamId = stack.teamId;
      effectiveProjectId = stack.projectId;
    } else {
      assertSafeSoakTarget({
        homeDir: effectiveHomeDir,
        ports: [Number(new URL(effectiveApiBase).port || 80)],
      });
      const teamsRes = await apiJson(effectiveApiBase, 'GET', '/api/teams');
      effectiveTeamId = Array.isArray(teamsRes.data) ? teamsRes.data[0]?.id : null;
      if (!effectiveTeamId) {
        throw new Error(`Target stack ${effectiveApiBase} returned no teamId`);
      }
      const projectsRes = await apiJson(
        effectiveApiBase,
        'GET',
        `/api/projects?teamId=${encodeURIComponent(effectiveTeamId)}`,
      );
      if (Array.isArray(projectsRes.data) && projectsRes.data[0]?.id) {
        effectiveProjectId = projectsRes.data[0].id;
      } else {
        const scratchWs = mkdtempSync(join(tmpdir(), 'cairn-soak-ext-ws-'));
        initScratchGitRepo(scratchWs);
        const created = await apiJson(effectiveApiBase, 'POST', '/api/projects', {
          teamId: effectiveTeamId,
          name: `soak-ext-${Date.now()}`,
          kind: 'local',
          localPath: scratchWs,
        });
        effectiveProjectId = created.data?.id ?? null;
      }
    }

    const executeStep = async ({ step, fuzz, fault }) => {
      let ok = true;
      let unhandledError = null;
      let stuckTask = null;
      let messageAnomaly = null;
      let detail = null;

      if (fault && stack) {
        let fRes = null;
        if (fault === 'rate_limit_429') {
          fRes = await stack.injectRateLimit429();
        } else if (fault === 'runner_offline') {
          fRes = await stack.injectRunnerOffline();
        } else if (fault === 'network_drop') {
          fRes = await stack.injectNetworkDrop();
        } else if (fault === 'server_restart') {
          await stack.restartServer();
          effectiveServerPid = stack.getServerPid();
          fRes = { ok: (await apiJson(effectiveApiBase, 'GET', '/api/server/version')).ok };
        } else if (fault === 'deploy_mid_task') {
          fRes = await stack.injectDeployMidTask();
          effectiveServerPid = stack.getServerPid();
        }
        faultResults.push({ step, kind: fault, ...fRes });
        if (fRes && !fRes.ok) {
          ok = false;
          detail = `fault ${fault} recovery failed: ${JSON.stringify(fRes)}`;
          unhandledError = { source: 'fault-injection', message: detail };
        }
      }

      const healthRes = await apiJson(effectiveApiBase, 'GET', '/api/server/version').catch(
        (err) => ({ ok: false, status: 0, text: err?.message ?? String(err), data: null }),
      );
      if (!healthRes.ok || healthRes.status >= 500) {
        ok = false;
        detail = detail ?? `GET /api/server/version failed (${healthRes.status})`;
        unhandledError = unhandledError ?? {
          source: 'server',
          message: `HTTP ${healthRes.status} on /api/server/version`,
        };
      }

      if (step % 2 === 1 && effectiveProjectId) {
        const todoTitle = `${fuzz.kind}:${fuzz.text.slice(0, 80)}`;
        const created = await apiJson(
          effectiveApiBase,
          'POST',
          `/api/projects/${effectiveProjectId}/todos`,
          { title: todoTitle, spec: fuzz.text.slice(0, 512) },
        ).catch((err) => ({ ok: false, status: 0, text: err?.message ?? String(err), data: null }));
        if (created.status >= 500) {
          ok = false;
          detail = `POST /api/projects/${effectiveProjectId}/todos HTTP ${created.status}`;
          unhandledError = { source: 'server', message: detail };
        } else if (created.ok && created.data?.id) {
          const readBack = await apiJson(effectiveApiBase, 'GET', `/api/todos/${created.data.id}`);
          if (!readBack.ok || readBack.data?.title !== todoTitle.trim()) {
            messageAnomaly = {
              kind: 'corrupted_or_lost',
              clientMessageId: created.data.id,
            };
          }
        }
      }

      if (step % 5 === 0) {
        const schedRes = await apiJson(effectiveApiBase, 'GET', '/api/schedules').catch((err) => ({
          ok: false,
          status: 0,
          text: err?.message ?? String(err),
        }));
        if (schedRes.status >= 500) {
          ok = false;
          detail = `GET /api/schedules HTTP ${schedRes.status}`;
          unhandledError = { source: 'server', message: detail };
        }
      }

      if (step % 4 === 0) {
        const clientMessageId = `soak-msg-${soakOptions.seed ?? 1}-${step}`;
        const firstSend = await apiJson(
          effectiveApiBase,
          'POST',
          `/api/teams/${effectiveTeamId}/chief/threads`,
          {
            content: `[soak-step-${step}] ${fuzz.text.slice(0, 120)}`,
            clientMessageId,
          },
        ).catch((err) => ({ ok: false, status: 0, data: null, text: err?.message ?? String(err) }));
        if (firstSend.status >= 500) {
          ok = false;
          detail = `POST chief/threads HTTP ${firstSend.status}`;
          unhandledError = { source: 'server', message: detail };
        } else if (firstSend.ok) {
          const dupSend = await apiJson(
            effectiveApiBase,
            'POST',
            `/api/teams/${effectiveTeamId}/chief/threads`,
            {
              content: `[soak-step-${step}] ${fuzz.text.slice(0, 120)}`,
              clientMessageId,
            },
          ).catch(() => ({ ok: false, status: 0, data: null }));
          if (
            dupSend.ok &&
            firstSend.data?.message?.id &&
            dupSend.data?.message?.id &&
            firstSend.data.message.id !== dupSend.data.message.id
          ) {
            messageAnomaly = { kind: 'duplicate', clientMessageId };
          }
        }
      }

      const taskCheck = await checkWaitingTasksAndSessions(effectiveApiBase, effectiveTeamId);
      if (taskCheck.stuckTask) stuckTask = taskCheck.stuckTask;
      if (taskCheck.error) {
        ok = false;
        unhandledError = unhandledError ?? taskCheck.error;
      }

      if (stack) {
        const crashes = stack.drainUnexpectedCrashes();
        if (crashes.length > 0) {
          ok = false;
          detail = `unexpected process exit: ${crashes.map((c) => `${c.component}(code=${c.code},sig=${c.signal})`).join(', ')}`;
          unhandledError = { source: 'crash', message: detail };
        }
      }

      const currentServerPid = stack ? stack.getServerPid() : effectiveServerPid;
      const serverRssMb = sampleProcessRssMb(currentServerPid);
      if (typeof serverRssMb === 'number') serverRssSamplesMb.push(serverRssMb);
      const daemonRssMb = stack ? stack.sampleDaemonRssMb() : null;
      if (typeof daemonRssMb === 'number') daemonRssSamplesMb.push(daemonRssMb);

      return {
        ok,
        unhandledError,
        stuckTask,
        messageAnomaly,
        serverRssMb,
        serverHeapMb: process.memoryUsage().heapUsed / (1024 * 1024),
        detail,
      };
    };

    const report = await runSoakSessionFn({
      ...soakOptions,
      targetUrl: effectiveApiBase,
      executeStep,
      recordHistory: false,
    });

    const extraFindings = [];
    const reproBase = `node scripts/ops/verify/agent-soak-fuzz.mjs --verify-stack --seed ${report.seed} --max-steps ${report.stepsCompleted}`;

    let orphans = [];
    let expectedDisconnectLogs = 0;
    if (stack) {
      const stopRes = await stack.stop({ deferCleanup: true });
      orphans = stopRes.orphans;

      const persistence = stack.auditPersistence();
      for (const v of persistence.violations) {
        extraFindings.push({
          invariant:
            v.code === 'session_stuck_active'
              ? 'stuck_task_no_reason'
              : 'lost_or_duplicated_message',
          step: report.stepsCompleted,
          detail: `persistence audit ${v.code}: ${JSON.stringify(v)}`,
          reproCommand: reproBase,
        });
      }

      const injectedDisconnectFault = faultResults.some((f) =>
        ['network_drop', 'server_restart', 'deploy_mid_task'].includes(f.kind),
      );
      const structuredErrors = stack.readStructuredErrors();
      const unexpectedStructured = [];
      for (const se of structuredErrors) {
        const isExpectedDisconnect =
          injectedDisconnectFault && se.source === 'runner' && /: fetch failed\b/i.test(se.message);
        if (isExpectedDisconnect) {
          expectedDisconnectLogs += 1;
        } else {
          unexpectedStructured.push(se);
        }
      }
      for (const se of unexpectedStructured.slice(0, 5)) {
        extraFindings.push({
          invariant: 'unhandled_error',
          step: report.stepsCompleted,
          detail: `${se.source}: ${se.message}`,
          reproCommand: reproBase,
        });
      }

      if (orphans.length === 0) {
        stack.cleanupTempDir();
      }
      stack = null;
    } else if (effectiveHomeDir) {
      orphans = findOrphanProcesses({
        markers: [effectiveHomeDir],
        excludePids: effectiveServerPid ? [effectiveServerPid] : [],
      });
    }

    for (const orphan of orphans) {
      extraFindings.push({
        invariant: 'orphan_process',
        step: report.stepsCompleted,
        detail: `Orphan process pid=${orphan.pid} (${orphan.source}): ${orphan.command}`,
        reproCommand: reproBase,
      });
    }

    const rssWarmupStart = serverRssSamplesMb.length >= 4 ? 1 : 0;
    const rssBaselineMb =
      serverRssSamplesMb.length > rssWarmupStart ? serverRssSamplesMb[rssWarmupStart] : null;
    const rssEndingMb = serverRssSamplesMb.length > 0 ? serverRssSamplesMb.at(-1) : null;
    const maxServerRssMb = serverRssSamplesMb.length > 0 ? Math.max(...serverRssSamplesMb) : null;
    const serverRssGrowthRatio =
      rssBaselineMb && rssEndingMb
        ? Number((rssEndingMb / Math.max(1, rssBaselineMb)).toFixed(3))
        : null;

    const allFindings = [...report.findings, ...extraFindings];
    const finalReport = {
      ...report,
      mode: 'verify-stack',
      managedStack: managed,
      stack: {
        apiBase: effectiveApiBase,
        teamId: effectiveTeamId,
        projectId: effectiveProjectId,
        homeDir: effectiveHomeDir,
      },
      faultResults,
      expectedDisconnectLogs,
      serverRssBaselineMb: rssBaselineMb,
      serverRssEndingMb: rssEndingMb,
      maxServerRssMb,
      serverRssGrowthRatio,
      maxDaemonRssMb: daemonRssSamplesMb.length > 0 ? Math.max(...daemonRssSamplesMb) : null,
      orphanCount: orphans.length,
      orphans,
      stuckTaskCount: allFindings.filter((f) => f.invariant === 'stuck_task_no_reason').length,
      crashCount: allFindings.filter(
        (f) => f.invariant === 'server_crash' || f.invariant === 'unhandled_error',
      ).length,
      findings: allFindings,
      verdict: allFindings.length === 0 ? 'pass' : 'fail',
    };

    if (artifactDir) {
      writeFileSync(
        join(artifactDir, 'soak-report.json'),
        `${JSON.stringify(finalReport, null, 2)}\n`,
        'utf8',
      );
    }

    return finalReport;
  } finally {
    if (stack) await stack.stop().catch(() => {});
  }
}
