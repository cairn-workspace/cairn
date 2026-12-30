import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { resolveDesktopHostPaths } from '../src/machine/desktop-host/paths.js';
import {
  createDesktopHostController,
  startDesktopHostServer,
} from '../src/machine/desktop-host/service.js';

test('Windows keeps its data where the old app kept it', () => {
  const env = { APPDATA: '/Users/a/AppData/Roaming' };
  expect(resolveDesktopHostPaths({ env, platform: 'win32', home: '/Users/a' }).hostFile).toBe(
    join(env.APPDATA, 'com.xiechimon.cairn', 'cairn-host.json'),
  );
});

describe('desktop-host loopback bridge onto @cairn/shared/client-host (#6007)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  test('guards auth/origin and bridges remotes, switch, awake, presence, tray, unlock, lan, and notifications', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-dh-bridge-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const remoteCalls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
    const mockServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
      remoteCalls.push({ path: req.url ?? '', method: req.method ?? 'GET', body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/server/version') {
        res.end(JSON.stringify({ version: '0.1.0' }));
        return;
      }
      if (req.url === '/api/remote/descriptor') {
        res.end(JSON.stringify({ environmentId: 'env-test' }));
        return;
      }
      if (req.url?.includes('/presence') || req.url?.includes('/delivery-failed')) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => mockServer.close(() => r())));
    const mockOrigin = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;

    const paths = resolveDesktopHostPaths({ env: { CAIRN_DESKTOP_DATA_DIR: dir } });
    const host = await startDesktopHostServer({
      paths,
      platform: 'linux',
      autoBoot: false,
      discoverLan: async () => [
        {
          instanceId: 'lan-1',
          hostName: 'studio-mini',
          address: '192.168.1.50',
          port: 8787,
          url: 'http://192.168.1.50:8787',
          version: '0.1.0',
          source: 'lan',
        },
      ],
    });
    cleanups.push(() => host.close());

    expect(existsSync(paths.runtimeFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(paths.runtimeFile).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(paths.runtimeFile, 'utf8')).token).toBe(host.token);

    expect((await fetch(`${host.url}/host/status`)).status).toBe(401);
    expect(
      (
        await fetch(`${host.url}/host/status`, {
          headers: { authorization: `Bearer ${host.token}`, origin: 'http://evil.example' },
        })
      ).status,
    ).toBe(403);

    const reqJson = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${host.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${host.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    const added = await reqJson('POST', '/host/remotes', { url: mockOrigin });
    expect(added.status).toBe(200);
    const remoteId = (added.json.connections as Array<{ id: string; kind: string }>).find(
      (c) => c.kind === 'remote',
    )!.id;

    const switched = await reqJson('POST', '/host/switch', { id: remoteId });
    expect(switched.status).toBe(200);
    expect(switched.json.activeId).toBe(remoteId);

    const lan = await reqJson('GET', '/host/discover-lan?timeoutMs=200');
    expect(lan.status).toBe(200);
    expect((lan.json.hosts as Array<{ instanceId: string }>)[0]?.instanceId).toBe('lan-1');

    const events: Array<{ event: string; data: unknown }> = [];
    const unsubEvents = host.controller.subscribe((event, data) => {
      events.push({ event, data });
    });
    cleanups.push(unsubEvents);

    const awake = await reqJson('POST', '/host/awake', { mode: 'off' });
    expect(awake.status).toBe(200);
    expect(awake.json.mode).toBe('off');
    expect(events.some((e) => e.event === 'awake')).toBe(true);

    const presence = await reqJson('POST', '/host/presence/window', {
      mainWindowOpen: true,
      windowFocused: false,
      locked: true,
      sleeping: false,
      systemIdleSec: 120,
    });
    expect(presence.status).toBe(200);
    expect(presence.json.windowFocused).toBe(false);
    expect(presence.json.locked).toBe(true);
    expect(presence.json.systemIdleSec).toBe(120);

    const pushed = await reqJson('POST', '/host/presence/push', {
      teamId: 'team-1',
      activeThreadId: 'thread-9',
    });
    expect(pushed.status).toBe(200);
    const presenceCall = remoteCalls.find((c) => c.path === '/api/teams/team-1/presence');
    expect(presenceCall?.body).toMatchObject({
      focused: false,
      screenLocked: true,
      systemIdleSec: 120,
      activeThreadId: 'thread-9',
    });

    const failedDelivery = await reqJson('POST', '/host/notifications/delivery-failed', {
      teamId: 'team-1',
      entityId: 'todo-1',
      deliveryId: 'del-1',
    });
    expect(failedDelivery.status).toBe(200);
    expect(
      remoteCalls.some((c) => c.path === '/api/teams/team-1/notifications/todo-1/delivery-failed'),
    ).toBe(true);

    const unlock = await reqJson('GET', '/host/macos-unlock');
    expect(unlock.status).toBe(200);
    expect(unlock.json.supported).toBe(false);

    const channel = await reqJson('GET', '/host/update-channel');
    expect(channel.status).toBe(404);

    const tray = await reqJson('GET', '/host/tray');
    expect(tray.status).toBe(200);
    expect(tray.json.activeHostId).toBe(remoteId);
  });

  test('says which computer the Runner it started enrolled as, here and for a remote server', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-dh-self-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const serverEntry = join(dir, 'server.mjs');
    writeFileSync(
      serverEntry,
      `import { createServer } from 'node:http';
createServer((_req, res) => res.end('{}')).listen(Number(process.env.PORT), '127.0.0.1');`,
    );
    mkdirSync(join(dir, 'remote-runner'));
    writeFileSync(join(dir, 'machine.json'), JSON.stringify({ machineId: 'm-here' }));
    writeFileSync(
      join(dir, 'remote-runner', 'machine.json'),
      JSON.stringify({ machineId: 'm-there' }),
    );
    const paths = resolveDesktopHostPaths({
      env: { CAIRN_DESKTOP_DATA_DIR: dir },
      serverEntry,
      runnerEntry: join(dir, 'no-runner.mjs'),
    });
    const host = createDesktopHostController({ paths, localOnly: true });
    cleanups.push(() => host.close());

    expect(host.trayState().machineId).toBe(null);
    await host.bootActive();
    expect(host.trayState().machineId).toBe('m-here');
    await host.runForRemote('https://cairn.example.test', 'token');
    expect(host.trayState().machineId).toBe('m-there');
  });

  test('preserves legacy Tauri hosts and tokens and no longer serves the retired updater routes (#6064, #6192)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-dh-legacy-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    writeFileSync(
      join(dir, 'cairn-host.json'),
      JSON.stringify({
        hosts: {
          activeId: 'remote-1',
          remotes: [
            { id: 'remote-1', name: 'Legacy Mac', url: 'https://legacy-host.example.test' },
          ],
          deviceTokens: {},
          envDeviceTokens: {},
        },
      }),
    );
    writeFileSync(
      join(dir, 'desktop-device-tokens.json'),
      JSON.stringify({
        byOrigin: {
          'https://legacy-host.example.test': 'legacy-token-preserved',
        },
        byEnvironmentId: {},
      }),
    );

    const paths = resolveDesktopHostPaths({ env: { CAIRN_DESKTOP_DATA_DIR: dir } });
    const host = await startDesktopHostServer({ paths, platform: 'darwin', autoBoot: false });
    cleanups.push(() => host.close());

    const reqJson = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${host.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${host.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    const status = await reqJson('GET', '/host/status');
    expect(status.status).toBe(200);
    expect(status.json.activeId).toBe('remote-1');
    const savedToken = await host.controller.getDeviceToken('https://legacy-host.example.test');
    expect(savedToken).toBe('legacy-token-preserved');

    const own = createDesktopHostController({ paths, platform: 'darwin', localOnly: true });
    cleanups.push(() => own.close());
    expect(own.bootState().activeId).toBe('local');
    expect(own.trayState().activeHostId).toBe('local');
    expect(JSON.parse(readFileSync(paths.hostFile, 'utf8')).hosts.activeId).toBe('remote-1');

    const retiredRoutes = [
      ['GET', '/host/update-channel'],
      ['POST', '/host/update/check'],
      ['POST', '/host/update/stage'],
      ['POST', '/host/update/boot-attempt'],
      ['POST', '/host/update/confirm'],
      ['POST', '/host/update/rollback'],
    ] as const;
    for (const [method, path] of retiredRoutes) {
      const retired = await reqJson(method, path, method === 'POST' ? {} : undefined);
      expect(retired.status).toBe(404);
    }
  });
});
