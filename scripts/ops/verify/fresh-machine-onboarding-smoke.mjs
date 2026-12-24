import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const ONBOARDING_SLO_MS = 300_000;

const BROWSER_AUTH_HEADER = 'x-cairn-browser-auth';
const AUTH_COOKIE = 'cairn_auth';

function extractCookieValue(setCookieHeader, name) {
  if (!setCookieHeader) return null;
  const match = new RegExp(`(?:^|,\\s*)${name}=([^;]+)`).exec(setCookieHeader);
  return match?.[1] ?? null;
}

async function readJson(res, label) {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw new Error(
      `${label} returned non-JSON body (status ${res.status}): ${text.slice(0, 200)}`,
    );
  }
}

async function runStage(stages, name, now, fn) {
  const startedAt = now();
  const value = await fn();
  const finishedAt = now();
  stages.push({ name, durationMs: Math.max(0, finishedAt - startedAt) });
  return value;
}

export async function runFreshMachineOnboardingSmoke(options) {
  const {
    serverUrl,
    ownerToken,
    environmentId,
    budgetMs = ONBOARDING_SLO_MS,
    fetch: fetchImpl = globalThis.fetch,
    now = () => Date.now(),
    onCleanup,
  } = options;

  if (!serverUrl) throw new Error('serverUrl is required');
  if (!ownerToken) throw new Error('ownerToken is required');

  const baseUrl = serverUrl.replace(/\/+$/, '');
  const stages = [];
  const startedAt = now();
  const request = (path, init = {}) => fetchImpl(`${baseUrl}${path}`, init);

  try {
    await runStage(stages, 'unauthenticated_guard', now, async () => {
      const res = await request('/api/projects');
      if (res.status !== 401) {
        throw new Error(
          `Expected unauthenticated GET /api/projects to return 401, got ${res.status}`,
        );
      }
    });

    await runStage(stages, 'owner_boot_health', now, async () => {
      const res = await request('/api/user/me', {
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      if (res.status !== 200) {
        throw new Error(`Expected owner GET /api/user/me to return 200, got ${res.status}`);
      }
      await readJson(res, 'GET /api/user/me');
    });

    const pairing = await runStage(stages, 'remote_pairing', now, async () => {
      const grantRes = await request('/api/remote/pairing', {
        method: 'POST',
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      if (grantRes.status !== 201) {
        throw new Error(`Expected POST /api/remote/pairing to return 201, got ${grantRes.status}`);
      }
      const grant = await readJson(grantRes, 'POST /api/remote/pairing');
      if (!grant?.code) {
        throw new Error('POST /api/remote/pairing did not return a pairing code');
      }

      const resolvedEnvId = environmentId ?? grant.environmentId;
      const pairRes = await request('/api/remote/pair', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [BROWSER_AUTH_HEADER]: '1',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({
          code: grant.code,
          name: 'Fresh Machine Onboarding Smoke',
          ...(resolvedEnvId ? { environmentId: resolvedEnvId } : {}),
        }),
      });
      if (pairRes.status !== 201) {
        throw new Error(`Expected POST /api/remote/pair to return 201, got ${pairRes.status}`);
      }
      const paired = await readJson(pairRes, 'POST /api/remote/pair');
      if (typeof paired?.token !== 'string' || !paired.token.startsWith('cairn_dev_')) {
        throw new Error('Expected paired device token to start with cairn_dev_');
      }
      const sessionCookie = extractCookieValue(pairRes.headers.get('set-cookie'), AUTH_COOKIE);
      if (!sessionCookie) {
        throw new Error('Expected POST /api/remote/pair to set cairn_auth cookie');
      }

      const pairedHeaders = {
        cookie: `${AUTH_COOKIE}=${sessionCookie}`,
        [BROWSER_AUTH_HEADER]: '1',
        'sec-fetch-site': 'same-origin',
      };
      const instanceRes = await request('/api/instance', { headers: pairedHeaders });
      if (instanceRes.status !== 200) {
        throw new Error(
          `Expected paired GET /api/instance to return 200, got ${instanceRes.status}`,
        );
      }
      await readJson(instanceRes, 'GET /api/instance');
      return { deviceId: paired.deviceId, pairedHeaders };
    });

    const enrolled = await runStage(stages, 'runner_enrollment', now, async () => {
      const startRes = await request('/api/machine/enroll/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'fresh-onboarding-runner' }),
      });
      if (startRes.status !== 200) {
        throw new Error(
          `Expected POST /api/machine/enroll/start to return 200, got ${startRes.status}`,
        );
      }
      const startBody = await readJson(startRes, 'POST /api/machine/enroll/start');
      if (!startBody?.enrollId) {
        throw new Error('POST /api/machine/enroll/start did not return enrollId');
      }

      const confirmRes = await request('/api/machine/enroll/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...pairing.pairedHeaders },
        body: JSON.stringify({ enrollId: startBody.enrollId }),
      });
      if (confirmRes.status !== 200) {
        throw new Error(
          `Expected POST /api/machine/enroll/confirm to return 200, got ${confirmRes.status}`,
        );
      }

      const pollRes = await request('/api/machine/enroll/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enrollId: startBody.enrollId,
          ...(startBody.pollSecret ? { pollSecret: startBody.pollSecret } : {}),
        }),
      });
      if (pollRes.status !== 200) {
        throw new Error(
          `Expected POST /api/machine/enroll/poll to return 200, got ${pollRes.status}`,
        );
      }
      const pollBody = await readJson(pollRes, 'POST /api/machine/enroll/poll');
      if (
        pollBody?.status !== 'authorized' ||
        typeof pollBody?.machine?.machineId !== 'string' ||
        typeof pollBody?.machine?.token !== 'string'
      ) {
        throw new Error('Expected runner enrollment poll to return authorized machine credentials');
      }
      return { machineId: pollBody.machine.machineId };
    });

    const task = await runStage(stages, 'first_task', now, async () => {
      const projectRes = await request('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...pairing.pairedHeaders },
        body: JSON.stringify({ name: 'Fresh Onboarding Smoke' }),
      });
      if (projectRes.status !== 201) {
        throw new Error(`Expected POST /api/projects to return 201, got ${projectRes.status}`);
      }
      const createdProject = await readJson(projectRes, 'POST /api/projects');
      if (!createdProject?.id) {
        throw new Error('POST /api/projects did not return project id');
      }

      const todoRes = await request(`/api/projects/${createdProject.id}/todos`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...pairing.pairedHeaders },
        body: JSON.stringify({
          title: 'First fresh-machine smoke task',
          spec: 'Verify clean onboarding reaches task creation within 5 minutes.',
        }),
      });
      if (todoRes.status !== 201) {
        throw new Error(
          `Expected POST /api/projects/:id/todos to return 201, got ${todoRes.status}`,
        );
      }
      const createdTodo = await readJson(todoRes, 'POST /api/projects/:id/todos');
      if (!createdTodo?.id) {
        throw new Error('POST /api/projects/:id/todos did not return todo id');
      }

      const readRes = await request(`/api/todos/${createdTodo.id}`, {
        headers: pairing.pairedHeaders,
      });
      if (readRes.status !== 200) {
        throw new Error(`Expected GET /api/todos/:id to return 200, got ${readRes.status}`);
      }
      await readJson(readRes, 'GET /api/todos/:id');
      return { projectId: createdProject.id, todoId: createdTodo.id };
    });

    const totalMs = Math.max(0, now() - startedAt);
    const withinSlo = totalMs <= budgetMs;
    if (!withinSlo) {
      throw new Error(
        `Fresh-machine onboarding took ${totalMs}ms, exceeded onboarding SLO budget of ${budgetMs}ms`,
      );
    }

    return {
      ok: true,
      withinSlo,
      totalMs,
      budgetMs,
      deviceId: pairing.deviceId,
      machineId: enrolled.machineId,
      projectId: task.projectId,
      todoId: task.todoId,
      stages,
    };
  } finally {
    if (onCleanup) await onCleanup();
  }
}

function allocateLoopbackPort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => rejectPort(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

async function waitForServerReady(serverUrl, ownerToken, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${serverUrl}/api/user/me`, {
        headers: { authorization: `Bearer ${ownerToken}` },
      });
      if (res.status === 200) return;
    } catch {}
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 150));
  }
  throw new Error(`Timed out waiting for fresh Cairn server at ${serverUrl}`);
}

function parseCliArgs(argv) {
  const parsed = { serverUrl: '', ownerToken: '', serverEntry: '', budgetMs: ONBOARDING_SLO_MS };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--server-url' && argv[i + 1]) parsed.serverUrl = argv[++i];
    else if (arg === '--token' && argv[i + 1]) parsed.ownerToken = argv[++i];
    else if (arg === '--server-entry' && argv[i + 1]) parsed.serverEntry = argv[++i];
    else if (arg === '--budget-ms' && argv[i + 1]) parsed.budgetMs = Number(argv[++i]);
  }
  return parsed;
}

async function runCli() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.serverUrl) {
    const report = await runFreshMachineOnboardingSmoke({
      serverUrl: args.serverUrl,
      ownerToken: args.ownerToken || process.env.CAIRN_TOKEN || '',
      budgetMs: args.budgetMs,
    });
    console.log(JSON.stringify(report));
    return;
  }

  const freshHome = mkdtempSync(join(tmpdir(), 'cairn-fresh-onboarding-'));
  const port = await allocateLoopbackPort();
  const ownerToken = args.ownerToken || randomBytes(24).toString('hex');
  const serverEntry = resolve(args.serverEntry || 'apps/server/dist/index.mjs');
  const serverUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      CAIRN_HOME: freshHome,
      CAIRN_REQUIRE_TOKEN: '1',
      CAIRN_TOKEN: ownerToken,
      CAIRN_PASSWORD: `fresh-smoke-${randomBytes(8).toString('hex')}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const cleanup = async () => {
    if (!child.killed && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolveExit) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolveExit();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
    rmSync(freshHome, { recursive: true, force: true });
  };

  try {
    await waitForServerReady(serverUrl, ownerToken);
    const report = await runFreshMachineOnboardingSmoke({
      serverUrl,
      ownerToken,
      budgetMs: args.budgetMs,
      onCleanup: cleanup,
    });
    console.log(JSON.stringify(report));
  } catch (error) {
    await cleanup();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  runCli().catch((error) => {
    console.error(
      `Fresh-machine onboarding smoke failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
}
