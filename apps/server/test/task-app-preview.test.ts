import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import { resolveTaskAppPreviewTarget } from '../src/services/tasks/task-app-preview.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER = 'owner-secret-token-7226';
const ownerHeaders = { authorization: `Bearer ${OWNER}` };
const disposables: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (disposables.length > 0) {
    await disposables.pop()?.();
  }
});

async function startLocalEchoServer(): Promise<{
  port: number;
  seenHeaders: Array<Record<string, string | string[] | undefined>>;
  seenPaths: string[];
}> {
  const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
  const seenPaths: string[] = [];
  const server: Server = createServer((req, res) => {
    seenHeaders.push({ ...req.headers });
    seenPaths.push(req.url ?? '/');
    if (req.url === '/redirect-local') {
      const addr = server.address() as AddressInfo;
      res.writeHead(302, { location: `http://localhost:${addr.port}/dashboard?tab=1` });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(req.url === '/hello' ? 'hello:/hello' : 'ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  disposables.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { port, seenHeaders, seenPaths };
}

async function seedMachineAndRunningApp(
  s: ReturnType<typeof bootServer>,
  opts: {
    machineId: string;
    kind: 'local' | 'remote';
    status?: 'running' | 'stopped' | 'starting' | 'failed' | 'gone';
    port?: number;
  },
): Promise<{ machineId: string; todoId: string }> {
  const now = Date.now();
  const machineId = insertMachine(s, {
    name: opts.machineId,
    kind: opts.kind,
  });
  const projRes = await s.app.request('/api/projects', {
    method: 'POST',
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ name: `proj-${opts.machineId}` }),
  });
  const proj = (await projRes.json()) as { id: string };
  const todoRes = await s.app.request(`/api/projects/${proj.id}/todos`, {
    method: 'POST',
    headers: { ...ownerHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Preview App Task', spec: 'Preview spec' }),
  });
  const created = (await todoRes.json()) as { id: string };
  s.db
    .update(todo)
    .set({
      app: {
        name: 'Demo App',
        command: 'pnpm dev',
        cwd: '.',
        status: opts.status ?? 'running',
        machineId,
        sessionId: 'sess-1',
        offeredAt: now,
        startedAt: now,
        ...(opts.port !== undefined ? { port: opts.port } : {}),
      },
    })
    .where(eq(todo.id, created.id))
    .run();
  return { machineId, todoId: created.id };
}

describe('cross-machine task app preview security boundary', () => {
  test('resolves local URL only when viewerMachineId matches owning machine and never leaks localhost for remote viewers', async () => {
    const s = bootServer({ authToken: OWNER });
    disposables.push(() => s.dispose());
    const { machineId, todoId } = await seedMachineAndRunningApp(s, {
      machineId: 'm-local-1',
      kind: 'local',
      port: 4321,
    });

    const sameMachine = resolveTaskAppPreviewTarget(s.ctx, {
      teamId: s.team.id,
      todoId,
      viewerMachineId: machineId,
    });
    expect(sameMachine).toMatchObject({
      mode: 'local',
      machineId,
      port: 4321,
      url: 'http://127.0.0.1:4321/',
      proxyPath: `/api/todos/${todoId}/app/preview/`,
    });

    const remoteViewer = resolveTaskAppPreviewTarget(s.ctx, {
      teamId: s.team.id,
      todoId,
      viewerMachineId: 'm-other-2',
    });
    expect(remoteViewer).toMatchObject({
      mode: 'proxy',
      machineId,
      port: 4321,
      proxyPath: `/api/todos/${todoId}/app/preview/`,
    });
    expect('url' in remoteViewer && remoteViewer.url).toBeFalsy();
  });

  test('fails closed with 409 for non-running apps or invalid/privileged ports', async () => {
    const s = bootServer({ authToken: OWNER });
    disposables.push(() => s.dispose());
    const { todoId: stoppedId } = await seedMachineAndRunningApp(s, {
      machineId: 'm-stopped',
      kind: 'local',
      status: 'stopped',
      port: 4322,
    });
    const { todoId: privPortId } = await seedMachineAndRunningApp(s, {
      machineId: 'm-priv',
      kind: 'local',
      status: 'running',
      port: 80,
    });

    expect(() =>
      resolveTaskAppPreviewTarget(s.ctx, { teamId: s.team.id, todoId: stoppedId }),
    ).toThrow(/not running/i);
    expect(() =>
      resolveTaskAppPreviewTarget(s.ctx, { teamId: s.team.id, todoId: privPortId }),
    ).toThrow(/port/i);
  });

  test('never silently falls back to local localhost for remote runner apps and routes exclusively via remote tunnel', async () => {
    const echo = await startLocalEchoServer();
    const s = bootServer({ authToken: OWNER });
    disposables.push(() => s.dispose());
    const { machineId: remoteMachineId, todoId } = await seedMachineAndRunningApp(s, {
      machineId: 'm-remote-1',
      kind: 'remote',
      port: echo.port,
    });

    const failClosed = await s.app.request(`/api/todos/${todoId}/app/preview/`, {
      headers: ownerHeaders,
    });
    expect(failClosed.status).toBe(502);
    expect(echo.seenPaths).toHaveLength(0);

    const tunneledCalls: Array<{ machineId: string; port: number; path: string }> = [];
    s.ctx.proxyRemoteTaskApp = async (req) => {
      tunneledCalls.push({ machineId: req.machineId, port: req.port, path: req.path });
      return new Response('remote-ok', { status: 200, headers: { 'content-type': 'text/plain' } });
    };

    const okRes = await s.app.request(`/api/todos/${todoId}/app/preview/app?x=1`, {
      headers: ownerHeaders,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('remote-ok');
    expect(tunneledCalls).toEqual([
      { machineId: remoteMachineId, port: echo.port, path: '/app?x=1' },
    ]);
    expect(echo.seenPaths).toHaveLength(0);
  });

  test('strips Cairn auth headers, rewrites localhost redirects, and invalidates immediately on stop', async () => {
    const echo = await startLocalEchoServer();
    const s = bootServer({ authToken: OWNER });
    disposables.push(() => s.dispose());
    const { todoId } = await seedMachineAndRunningApp(s, {
      machineId: 'm-local-proxy',
      kind: 'local',
      port: echo.port,
    });

    const res = await s.app.request(`/api/todos/${todoId}/app/preview/hello`, {
      headers: { ...ownerHeaders, cookie: 'cairn_session=secret-cookie' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hello:/hello');
    expect(echo.seenHeaders[0]?.authorization).toBeUndefined();
    expect(echo.seenHeaders[0]?.cookie).toBeUndefined();

    const redir = await s.app.request(`/api/todos/${todoId}/app/preview/redirect-local`, {
      headers: ownerHeaders,
    });
    expect(redir.status).toBe(302);
    expect(redir.headers.get('location')).toBe(`/api/todos/${todoId}/app/preview/dashboard?tab=1`);

    s.db
      .update(todo)
      .set({
        app: {
          name: 'Demo App',
          command: 'pnpm dev',
          cwd: '.',
          status: 'stopped',
          machineId: 'm-local-proxy',
          sessionId: 'sess-1',
          offeredAt: Date.now(),
          startedAt: Date.now(),
        },
      })
      .where(eq(todo.id, todoId))
      .run();

    const afterStop = await s.app.request(`/api/todos/${todoId}/app/preview/hello`, {
      headers: ownerHeaders,
    });
    expect(afterStop.status).toBe(409);
  });
});
