import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildNshUpdaterManifest,
  generateEd25519KeyPair,
} from '@cairn/shared/client-host/updater-publisher';
import { afterEach, describe, expect, test } from 'vitest';
import { resolveDesktopHostPaths } from '../src/desktop-host/paths.js';
import { startDesktopHostServer } from '../src/desktop-host/service.js';

describe('desktop-host loopback bridge onto @cairn/shared/client-host (#6007)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  test('guards auth/origin and bridges remotes, switch, awake, presence, tray, unlock, lan, and notifications', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-dh-bridge-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const remoteCalls: Array<{ path: string; method: string }> = [];
    const mockServer = createServer(async (req, res) => {
      remoteCalls.push({ path: req.url ?? '', method: req.method ?? 'GET' });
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

    const awake = await reqJson('POST', '/host/awake', { mode: 'off' });
    expect(awake.status).toBe(200);
    expect(awake.json.mode).toBe('off');

    const presence = await reqJson('POST', '/host/presence/window', {
      mainWindowOpen: true,
      windowFocused: false,
    });
    expect(presence.status).toBe(200);
    expect(presence.json.windowFocused).toBe(false);

    const pushed = await reqJson('POST', '/host/presence/push', { teamId: 'team-1' });
    expect(pushed.status).toBe(200);
    expect(remoteCalls.some((c) => c.path === '/api/teams/team-1/presence')).toBe(true);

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
    expect(channel.status).toBe(200);
    expect(channel.json.format).toBe('nshpkg');

    const tray = await reqJson('GET', '/host/tray');
    expect(tray.status).toBe(200);
    expect(tray.json.activeHostId).toBe(remoteId);
  });

  test('wires nsh updater check/stage/trial-rollback and preserves legacy Tauri hosts and tokens (#6064)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-dh-updater-'));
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

    const keys = generateEd25519KeyPair();
    const pkgPath = join(dir, 'Cairn-0.2.0-darwin-arm64.nshpkg');
    const pkgBytes = Buffer.from('verified-nsh-0.2.0');
    writeFileSync(pkgPath, pkgBytes);
    const manifest = buildNshUpdaterManifest({
      channel: 'preview',
      version: '0.2.0',
      baseUrl: 'https://releases.example.test/nsh-preview',
      keyId: 'key-1',
      privateKeyPem: keys.privateKeyPem,
      trialRollback: { maxBootFailures: 2 },
      platforms: { 'darwin-arm64': { fullFilePath: pkgPath } },
    });

    const paths = resolveDesktopHostPaths({ env: { CAIRN_DESKTOP_DATA_DIR: dir } });
    const host = await startDesktopHostServer({
      paths,
      platform: 'darwin',
      autoBoot: false,
      appVersion: '0.1.0',
      updaterChannel: 'preview',
      updaterPlatform: 'darwin-arm64',
      updaterBaseUrl: 'https://releases.example.test/nsh-preview',
      updaterPublicKeyPem: keys.publicKeyPem,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('.json')) {
          return new Response(JSON.stringify(manifest), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(pkgBytes, { status: 200 });
      },
    });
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

    const checked = await reqJson('POST', '/host/update/check', {});
    expect(checked.status).toBe(200);
    expect(checked.json.available).toBe(true);

    const badStage = await reqJson('POST', '/host/update/stage', {
      manifest,
      artifactBase64: Buffer.from('corrupt').toString('base64'),
    });
    expect(badStage.status).toBe(400);
    expect(badStage.json.reason).toBe('sha256-mismatch');

    const staged = await reqJson('POST', '/host/update/stage', {
      manifest,
      artifactBase64: pkgBytes.toString('base64'),
    });
    expect(staged.status).toBe(200);
    expect(staged.json.ok).toBe(true);

    const attempt1 = await reqJson('POST', '/host/update/boot-attempt', {});
    expect(attempt1.status).toBe(200);
    expect(attempt1.json.rolledBack).toBe(false);

    const attempt2 = await reqJson('POST', '/host/update/boot-attempt', {});
    expect(attempt2.status).toBe(200);
    expect(attempt2.json.rolledBack).toBe(true);
    expect((attempt2.json.state as { activeVersion: string }).activeVersion).toBe('0.1.0');
  });
});
