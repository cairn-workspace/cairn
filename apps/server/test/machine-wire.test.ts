import {
  AGENT_TOOL_DEFAULTS,
  MACHINE_ENDPOINTS,
  MACHINE_WIRE,
  MACHINE_WIRE_EXTENSIONS,
  machineEnrollResponseSchema,
  machineOkResponseSchema,
  machineRecordSchema,
  machineStreamEventSchema,
} from '@cairn/shared';
import type { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { provider as providerTable } from '../src/db/schema.js';
import {
  bootServer,
  issueApiKey,
  postProject,
  seedSessionRoute,
} from './helpers.js';

type TestServer = ReturnType<typeof bootServer>;

async function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown; text?: string; contentType?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.contentType !== undefined) headers['content-type'] = opts.contentType;
  return Promise.resolve(
    app.request(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : opts.text,
    }),
  );
}

interface World {
  s: TestServer;
  apiKey: string;
  token: string;
  machineId: string;
  projectId: string;
  todoId: string;
  sessionRouteId: string;
}

async function setupWorld(
  opts: { claimHoldMs?: number; pingIntervalMs?: number } = {},
): Promise<World> {
  const s = bootServer({
    claimHoldMs: opts.claimHoldMs ?? 250,
    pingIntervalMs: opts.pingIntervalMs ?? 3_600_000,
  });
  const key = { plain: await issueApiKey(s) };
  s.db
    .insert(providerTable)
    .values({
      id: 'prov-1',
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'stub-gw',
      label: 'Stub Gateway',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'stub-model', name: 'stub-model' }],
      createdBy: s.user.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
  const sessionRouteId = seedSessionRoute(s, {
    provider: 'stub-gw',
    modelId: 'stub-model',
    tools: [...AGENT_TOOL_DEFAULTS],
  });
  const enrollRes = await call(s.app, 'POST', '/api/machine/enroll', {
    cred: key.plain,
    body: readyMachine({ teamId: s.team.id, name: 'test-mbp', cliVersion: '0.1.0' }),
  });

  expect(enrollRes.status).toBe(200);
  const machineJson = machineEnrollResponseSchema.parse(await enrollRes.json());
  const projectId = await postProject(s.app);
  const todoRes = await call(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    body: { title: '探针任务', spec: '写一行探针到 README.md' },
  });
  const todoBody = (await todoRes.json()) as { id: string };
  return {
    s,
    apiKey: key.plain,
    token: machineJson.token,
    machineId: machineJson.machineId,
    projectId,
    todoId: todoBody.id,
    sessionRouteId,
  };
}

function normalizePath(path: string): string {
  return path.replaceAll(/:([A-Za-z]+)/g, '{$1}');
}

describe('machine-surface routes = 02 section 5 vocabulary (6 endpoints single-source match)', () => {
  const s = bootServer();
  const have = new Set(
    s.app.routes
      .filter((r) => r.method !== 'ALL' && r.path.startsWith('/api/machine/'))
      .map((r) => `${r.method} ${normalizePath(r.path)}`),
  );

  test('implementation surface covers all 6 MACHINE_WIRE endpoints (verb+path one by one)', () => {
    for (const w of MACHINE_WIRE) {
      expect(have.has(`${w.method} ${w.path}`), `${w.method} ${w.path}`).toBe(true);
    }
    expect(MACHINE_WIRE).toHaveLength(6);
    expect(MACHINE_ENDPOINTS.map((e) => e.path)).toEqual(MACHINE_WIRE.map((w) => w.path));
  });

  test('only [design] extension endpoints registered outside the vocabulary (single source = shared MACHINE_WIRE_EXTENSIONS)', () => {
    const wire = new Set(MACHINE_WIRE.map((w) => `${w.method} ${w.path}`));
    const extra = [...have].filter((r) => !wire.has(r));
    expect(extra).toEqual(MACHINE_WIRE_EXTENSIONS.map((e) => `${e.method} ${e.path}`));
  });
});

describe('enroll / me / presence (02 §5.2-§5.4)', () => {
  test('no credential or bad credential = 401 {error} (error shape r5 section 1 family)', async () => {
    const w = await setupWorld();
    for (const res of [
      await call(w.s.app, 'GET', '/api/machine/me'),
      await call(w.s.app, 'GET', '/api/machine/me', { cred: 'deadbeef' }),
      await call(w.s.app, 'POST', '/api/machine/enroll', {
        cred: 'cairn_nope',
        body: readyMachine({ teamId: w.s.team.id }),
      }),
    ]) {
      expect(res.status).toBe(401);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(['error']);
    }
  });

  test('re-registration reuses the same machineId (r3 section 1.2 observed: re-registering after logout unchanged)', async () => {
    const w = await setupWorld();
    const res = await call(w.s.app, 'POST', '/api/machine/enroll', {
      cred: w.apiKey,
      body: readyMachine({ teamId: w.s.team.id, name: 'test-mbp', cliVersion: '0.1.0' }),
    });
    const again = machineEnrollResponseSchema.parse(await res.json());
    expect(again.machineId).toBe(w.machineId);
    expect(again.token).not.toBe(w.token);
    expect((await call(w.s.app, 'GET', '/api/machine/me', { cred: w.token })).status).toBe(401);
    expect((await call(w.s.app, 'GET', '/api/machine/me', { cred: again.token })).status).toBe(200);
  });

  test('me = machine record field by field (02 section 6.2)', async () => {
    const w = await setupWorld();
    const res = await call(w.s.app, 'GET', '/api/machine/me', { cred: w.token });
    const record = machineRecordSchema.parse(await res.json());
    expect(record).toMatchObject({
      id: w.machineId,
      name: 'test-mbp',
      teamId: w.s.team.id,
      latestCliVersion: '0.1.0',
    });
  });

  test('presence sets online + team stream machine_presence event (02 section 1.2)', async () => {
    const w = await setupWorld();
    const streamP = (async () => {
      const ctrl = new AbortController();
      const res = await w.s.app.request(`/api/teams/${w.s.team.id}/stream`, {
        signal: ctrl.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const ev = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
            if (ev.type === 'machine_presence') {
              ctrl.abort();
              return ev;
            }
          }
          idx = buf.indexOf('\n\n');
        }
      }
      return null;
    })();
    const res = await call(w.s.app, 'POST', '/api/machine/presence', {
      cred: w.token,
      body: { cliVersion: '0.1.0' },
    });
    expect(machineOkResponseSchema.parse(await res.json())).toEqual({ ok: true });
    const ev = await streamP;
    expect(ev).toMatchObject({
      type: 'machine_presence',
      machineId: w.machineId,
      online: true,
    });
    const me = machineRecordSchema.parse(
      await (await call(w.s.app, 'GET', '/api/machine/me', { cred: w.token })).json(),
    );
    expect(me.online).toBe(true);
  });
});

describe('stream wake dispatch (02 section 1.2 machine channel)', () => {
  test('#1217 missed-wake re-awake: wake after baseline before arming -> waitWake returns immediately', async () => {
    const s = bootServer();
    const since = s.machineHub.wakeSeq(s.team.id);
    s.machineHub.wake(s.team.id);
    const t0 = Date.now();
    const woken = await s.machineHub.waitWake(s.team.id, 30_000, undefined, since);
    expect(woken).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_000);
    const bare = s.machineHub.waitWake(s.team.id, 50);
    const wokenBare = await bare;
    expect(wokenBare).toBe(false);
    s.dispose();
  });

  test('machine stream SSE pushes wake events (02 section 1.2 machine channel)', async () => {
    const w = await setupWorld({ claimHoldMs: 30_000 });
    const ctrl = new AbortController();
    const res = await w.s.app.request('/api/machine/stream', {
      headers: { authorization: `Bearer ${w.token}` },
      signal: ctrl.signal,
    });
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const readWake = (async () => {
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return null;
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const ev = JSON.parse(line.slice(5).trim()) as { type?: string };
            if (ev.type === 'wake') return ev;
          }
          idx = buf.indexOf('\n\n');
        }
      }
    })();
    for (let i = 0; i < 100 && w.s.machineHub.streamCount(w.s.team.id) === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    w.s.machineHub.wake(w.s.team.id);
    const ev = await readWake;
    ctrl.abort();
    expect(machineStreamEventSchema.parse(ev)).toEqual({ type: 'wake' });
  });

  test('#863 machine-channel keepalive: SSE comment frames heartbeat at pingInterval (streams of event-less machines no longer silently cut by the client bodyTimeout -> machine.online does not flap -> session-affinity gate criteria not wrongly allowed)', async () => {
    const w = await setupWorld({ claimHoldMs: 200, pingIntervalMs: 80 });
    const ctrl = new AbortController();
    const res = await w.s.app.request('/api/machine/stream', {
      headers: { authorization: `Bearer ${w.token}` },
      signal: ctrl.signal,
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let sawComment = false;
    const deadline = Date.now() + 5_000;
    read: for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (frame.split('\n').some((line) => line.startsWith(':'))) {
          sawComment = true;
          break read;
        }
        idx = buf.indexOf('\n\n');
      }
      if (Date.now() > deadline) break;
    }
    ctrl.abort();
    expect(sawComment).toBe(true);
  });
});
