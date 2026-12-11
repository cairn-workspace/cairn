import { machineEnrollResponseSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { peerHostOf } from '../src/lib/peer-host.js';
import { bootServer, createTestApiKey, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const streams: (() => void)[] = [];
afterEach(() => {
  for (const close of streams.splice(0)) close();
  for (const s of servers.splice(0)) s.dispose();
});

function boot(): TestServer {
  const s = bootServer();
  servers.push(s);
  return s;
}

function peerEnv(peer: string) {
  return { incoming: { socket: { remoteAddress: peer } } };
}

async function enroll(s: TestServer, name: string): Promise<{ machineId: string; token: string }> {
  const key = createTestApiKey(s, {
    teamId: s.team.id,
    name: `key-${name}`,
    gitAccess: false,
    mcpAccess: false,
    machineAccess: true,
    toolGrants: { read: [], write: [] },
  }).plaintext;
  const res = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(readyMachine({ teamId: s.team.id, name, cliVersion: '0.1.0' })),
  });
  expect(res.status).toBe(200);
  return machineEnrollResponseSchema.parse(await res.json());
}

// A runner's long-lived stream, opened from the computer at `peer`.
async function connect(
  s: TestServer,
  runner: { machineId: string; token: string },
  peer: string,
): Promise<() => void> {
  const ctrl = new AbortController();
  const res = await s.app.request(
    '/api/machine/stream',
    { headers: { authorization: `Bearer ${runner.token}` }, signal: ctrl.signal },
    peerEnv(peer),
  );
  expect(res.status).toBe(200);
  const reader = res.body?.getReader();
  const close = () => {
    ctrl.abort();
    void reader?.cancel().catch(() => {});
  };
  streams.push(close);
  const deadline = Date.now() + 5_000;
  while (s.machineHub.connectionId(runner.machineId) === undefined && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(s.machineHub.connectionId(runner.machineId)).toBeDefined();
  return close;
}

async function here(
  s: TestServer,
  peer: string,
  headers: Record<string, string> = {},
): Promise<string | null> {
  const res = await s.app.request(
    `/api/teams/${s.team.id}/machines/here`,
    { headers },
    peerEnv(peer),
  );
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return ((await res.json()) as { machineId: string | null }).machineId;
}

describe('the runner on the computer a page is open on', () => {
  test('names the connected runner that shares the page’s address, and none for a computer without one', async () => {
    const s = boot();
    const macbook = await enroll(s, 'macbook');
    const mini = await enroll(s, 'mac-mini');
    await connect(s, macbook, '100.64.0.5');
    await connect(s, mini, '::ffff:100.64.0.9');

    expect(await here(s, '100.64.0.5')).toBe(macbook.machineId);
    expect(await here(s, '100.64.0.9')).toBe(mini.machineId);
    expect(await here(s, '100.64.0.77')).toBeNull();
  });

  test('a page behind the dev proxy is matched by the address the proxy forwards', async () => {
    const s = boot();
    const macbook = await enroll(s, 'macbook');
    const local = await enroll(s, 'tw-dev');
    await connect(s, macbook, '100.64.0.5');
    await connect(s, local, '127.0.0.1');

    expect(await here(s, '127.0.0.1', { 'x-forwarded-for': '100.64.0.5' })).toBe(macbook.machineId);
    // A page open on the server's own computer, direct or through the proxy, finds the runner on loopback.
    expect(await here(s, '::1')).toBe(local.machineId);
    expect(await here(s, '127.0.0.1', { 'x-forwarded-for': '127.0.0.1' })).toBe(local.machineId);
  });

  test('two runners behind one address name neither, and a disconnected runner is no longer here', async () => {
    const s = boot();
    const first = await enroll(s, 'first');
    const second = await enroll(s, 'second');
    const closeFirst = await connect(s, first, '100.64.0.5');
    await connect(s, second, '100.64.0.5');
    expect(await here(s, '100.64.0.5')).toBeNull();

    closeFirst();
    const deadline = Date.now() + 5_000;
    while (s.machineHub.connectionId(first.machineId) !== undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(await here(s, '100.64.0.5')).toBe(second.machineId);
  });

  test('the server’s own interface addresses are the same computer as loopback', () => {
    const own = new Set(['100.106.216.59', '10.0.0.4']);
    expect(peerHostOf('100.106.216.59', own)).toBe(peerHostOf('127.0.0.1', own));
    expect(peerHostOf('::1', own)).toBe(peerHostOf('127.0.0.1', own));
    expect(peerHostOf('100.64.0.5', own)).toBe('100.64.0.5');
    expect(peerHostOf('unknown', own)).toBeNull();
  });
});
