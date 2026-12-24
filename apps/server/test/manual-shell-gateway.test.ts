import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { machine as machineTable } from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { closeUnclaimedUpgrades } from '../src/lib/upgrade-claims.js';
import { bootServer, type TestServer } from './helpers.js';

const open: { close: () => void }[] = [];

afterEach(() => {
  for (const entry of open.splice(0)) entry.close();
});

function upgradeCode(url: string, protocols?: string[], headers?: Record<string, string>) {
  return new Promise<number>((resolve) => {
    const ws = protocols
      ? new WebSocket(url, protocols, { headers })
      : new WebSocket(url, { headers });
    ws.on('error', () => {});
    ws.once('unexpected-response', (_req, resp) => {
      resolve(resp.statusCode ?? 0);
      ws.terminate();
    });
    ws.once('open', () => {
      resolve(101);
      ws.terminate();
    });
  });
}

test('manual-shell-gateway enforces same-origin when Origin is present and single-use tokens when Origin is absent', async () => {
  const s = bootServer() as TestServer;
  s.db
    .insert(machineTable)
    .values({
      id: 'ms-machine-1',
      teamId: s.team.id,
      name: 'mac-mini',
      online: true,
      tokenHash: hashCredential('ms-runner-token'),
      capabilities: { mcpServers: [], skills: [] },
    })
    .run();
  const disconnect = s.machineHub.subscribeMachine(s.team.id, 'ms-machine-1', () => {});
  const server = createServer();
  const manualShells = s.ctx.manualShells;
  expect(manualShells).toBeDefined();
  manualShells?.attach(server);
  const closeUnclaimed = closeUnclaimedUpgrades(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  open.push({
    close: () => {
      disconnect();
      closeUnclaimed();
      server.close();
      s.dispose();
    },
  });

  const mintRes = await s.app.request('/api/machines/ms-machine-1/pty-token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionKey: 'origin-guard-sess', cwd: '/tmp' }),
  });
  expect(mintRes.status).toBe(201);
  const mint = (await mintRes.json()) as { wsPath: string; wsProtocols: string[] };
  const wsUrl = `ws://127.0.0.1:${port}${mint.wsPath}`;

  expect(await upgradeCode(wsUrl, mint.wsProtocols, { Origin: 'https://evil.invalid' })).toBe(403);
  expect(await upgradeCode(wsUrl)).toBe(403);
  expect(await upgradeCode(wsUrl, ['cairn-pty.bogus'])).toBe(401);
  expect(await upgradeCode(wsUrl, mint.wsProtocols)).toBe(101);
  expect(await upgradeCode(wsUrl, mint.wsProtocols)).toBe(401);
});
