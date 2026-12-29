import { afterEach, expect, test } from 'vitest';
import type { AppContext } from '../src/system/context.js';
import {
  bootServer,
  insertMachine,
  machineHeaders,
  machineToken,
  type TestServer,
} from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

function boot(): TestServer {
  const s = bootServer({ authToken: 'owner-token-oar-runtimes' });
  disposables.push(() => s.dispose());
  return s;
}

function sampleInventory() {
  return {
    installation: {
      kind: 'ok',
      value: {
        binaryPath: '/Users/alice/.local/bin/agy',
        version: '1.2.3',
      },
    },
    capabilities: { kind: 'ok', value: { sessionless: true } },
    models: { kind: 'ok', value: [{ id: 'agy-1' }] },
    auth: {
      kind: 'ok',
      value: {
        account: 'alice@example.com',
        token: `ya29.${'a'.repeat(32)}`,
      },
    },
    quota: { kind: 'ok', value: { remainingPct: 80 } },
    update: { kind: 'ok', value: { latest: '1.2.3' } },
  };
}

test('GET /api/oar/runtimes/antigravity is removed and returns 404', async () => {
  const s = boot();
  const res = await s.app.request('/api/oar/runtimes/antigravity', {
    headers: { authorization: 'Bearer owner-token-oar-runtimes' },
  });
  expect(res.status).toBe(404);
});

test('POST /api/machine/oar/runtimes/antigravity redacts and stores valid machine snapshots', async () => {
  const s = boot();
  const machineId = insertMachine(s, { name: 'agy-host-1' });
  const token = machineToken(s, machineId);
  const res = await s.app.request('/api/machine/oar/runtimes/antigravity', {
    method: 'POST',
    headers: {
      ...machineHeaders(token),
      'content-type': 'application/json',
    },
    body: JSON.stringify(sampleInventory()),
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  const stored = (s.ctx as AppContext).agySessionlessReports?.get(machineId);
  expect(stored?.teamId).toBe(s.team.id);
  const serialized = JSON.stringify(stored?.inventory);
  expect(serialized).not.toContain('alice@example.com');
  expect(serialized).not.toContain('/Users/alice');
  expect(serialized).not.toContain('ya29.');
});

test('POST /api/machine/oar/runtimes/antigravity rejects missing token or malformed body', async () => {
  const s = boot();
  const machineId = insertMachine(s, { name: 'agy-host-2' });
  const token = machineToken(s, machineId);
  const unauth = await s.app.request('/api/machine/oar/runtimes/antigravity', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(sampleInventory()),
  });
  expect(unauth.status).toBe(401);
  const malformed = await s.app.request('/api/machine/oar/runtimes/antigravity', {
    method: 'POST',
    headers: {
      ...machineHeaders(token),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ installation: { kind: 'ok', value: {} } }),
  });
  expect(malformed.status).toBe(400);
});
