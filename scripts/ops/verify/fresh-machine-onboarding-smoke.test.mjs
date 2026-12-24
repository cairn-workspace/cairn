import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ONBOARDING_SLO_MS,
  runFreshMachineOnboardingSmoke,
} from './fresh-machine-onboarding-smoke.mjs';

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function makeFakeFetch(overrides = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const path = new URL(String(url)).pathname;
    const key = `${method} ${path}`;
    calls.push({ method, path, headers: init.headers ?? {}, body: init.body });
    if (overrides[key]) return overrides[key]({ url, init, calls });
    if (key === 'GET /api/projects') {
      const hasAuth = Boolean(init.headers?.authorization || init.headers?.cookie);
      return hasAuth
        ? jsonResponse({ projects: [] }, 200)
        : jsonResponse({ error: 'unauthorized' }, 401);
    }
    if (key === 'GET /api/user/me') {
      return jsonResponse({ id: 'owner-1', name: 'Owner' }, 200);
    }
    if (key === 'POST /api/remote/pairing') {
      return jsonResponse({ code: '1234-5678', environmentId: 'env-smoke-1' }, 201);
    }
    if (key === 'POST /api/remote/pair') {
      return jsonResponse(
        { token: 'cairn_dev_smoke_token_1', deviceId: 'dev-1', environmentId: 'env-smoke-1' },
        201,
        { 'set-cookie': 'cairn_auth=sess_smoke_1; Path=/; HttpOnly' },
      );
    }
    if (key === 'GET /api/instance') {
      return jsonResponse({ environmentId: 'env-smoke-1' }, 200);
    }
    if (key === 'POST /api/machine/enroll/start') {
      return jsonResponse({ enrollId: 'enr-1', code: 'ABCD-EFGH' }, 200);
    }
    if (key === 'POST /api/machine/enroll/confirm') {
      return jsonResponse({ ok: true }, 200);
    }
    if (key === 'POST /api/machine/enroll/poll') {
      return jsonResponse(
        { status: 'authorized', machine: { machineId: 'mach-1', token: 'mach-tok-1' } },
        200,
      );
    }
    if (key === 'POST /api/projects') {
      return jsonResponse({ id: 'proj-1', name: 'Fresh Onboarding Smoke' }, 201);
    }
    if (key === 'POST /api/projects/proj-1/todos') {
      return jsonResponse(
        { id: 'todo-1', projectId: 'proj-1', title: 'First smoke task', phase: 'todo' },
        201,
      );
    }
    if (key === 'GET /api/todos/todo-1') {
      return jsonResponse(
        { id: 'todo-1', projectId: 'proj-1', title: 'First smoke task', phase: 'todo' },
        200,
      );
    }
    return jsonResponse({ error: `unhandled ${key}` }, 404);
  };
  return { fetch: fn, calls };
}

test('runs all fresh-machine onboarding stages in order within the 5-minute SLO', async () => {
  const { fetch, calls } = makeFakeFetch();
  let tick = 1000;
  let cleaned = false;

  const result = await runFreshMachineOnboardingSmoke({
    serverUrl: 'http://127.0.0.1:18787',
    ownerToken: 'owner-smoke-token',
    fetch,
    now: () => {
      tick += 25;
      return tick;
    },
    onCleanup: async () => {
      cleaned = true;
    },
  });

  assert.equal(ONBOARDING_SLO_MS, 300_000);
  assert.equal(result.ok, true);
  assert.equal(result.withinSlo, true);
  assert.equal(result.budgetMs, 300_000);
  assert.equal(result.deviceId, 'dev-1');
  assert.equal(result.machineId, 'mach-1');
  assert.equal(result.projectId, 'proj-1');
  assert.equal(result.todoId, 'todo-1');
  assert.deepEqual(
    result.stages.map((s) => s.name),
    [
      'unauthenticated_guard',
      'owner_boot_health',
      'remote_pairing',
      'runner_enrollment',
      'first_task',
    ],
  );
  assert.equal(cleaned, true);
  assert.ok(calls.length >= 10);
});

test('fails and still runs cleanup when unauthenticated guard leaks 200', async () => {
  const { fetch } = makeFakeFetch({
    'GET /api/projects': () => jsonResponse({ projects: [] }, 200),
  });
  let cleaned = false;

  await assert.rejects(
    () =>
      runFreshMachineOnboardingSmoke({
        serverUrl: 'http://127.0.0.1:18787',
        ownerToken: 'owner-smoke-token',
        fetch,
        onCleanup: async () => {
          cleaned = true;
        },
      }),
    /Expected unauthenticated GET \/api\/projects to return 401/,
  );
  assert.equal(cleaned, true);
});

test('fails when remote pairing does not issue a cairn_dev_ device token', async () => {
  const { fetch } = makeFakeFetch({
    'POST /api/remote/pair': () =>
      jsonResponse({ token: 'bad_token', deviceId: 'dev-1', environmentId: 'env-smoke-1' }, 201),
  });

  await assert.rejects(
    () =>
      runFreshMachineOnboardingSmoke({
        serverUrl: 'http://127.0.0.1:18787',
        ownerToken: 'owner-smoke-token',
        fetch,
      }),
    /Expected paired device token to start with cairn_dev_/,
  );
});

test('fails when total elapsed time exceeds the configured SLO budget', async () => {
  const { fetch } = makeFakeFetch();
  let calls = 0;

  await assert.rejects(
    () =>
      runFreshMachineOnboardingSmoke({
        serverUrl: 'http://127.0.0.1:18787',
        ownerToken: 'owner-smoke-token',
        budgetMs: 500,
        fetch,
        now: () => {
          calls += 1;
          return calls === 1 ? 0 : 600;
        },
      }),
    /exceeded onboarding SLO budget/,
  );
});
