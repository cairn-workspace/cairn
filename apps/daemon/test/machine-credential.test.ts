import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MACHINE_CREDENTIAL_SIGNATURE_PURPOSE } from '@cairn/shared';
import { readDeviceKey } from '@cairn/shared/runner-credential';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MachineClient } from '../src/machine-client.js';
import { RunnerAccess, startRunnerAccess } from '../src/machine-credential.js';

const ORIGIN = 'http://server.test';
const homes: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const home of homes.splice(0)) releaseTestTempDir(home);
});

function newHome(): string {
  const home = makeTestTempDir('cairn-cred-');
  homes.push(home);
  return home;
}

interface FakeServer {
  fetch: typeof fetch;
  calls: string[];
  boundKey: string | null;
  issued: string[];
  validTokens: Set<string>;
  offline: boolean;
  bindStatus: number | null;
  mintStatus: number | null;
  expiresInMs: number;
}

function fakeServer(pairingToken: string): FakeServer {
  const state: FakeServer = {
    calls: [],
    boundKey: null,
    issued: [],
    validTokens: new Set(),
    offline: false,
    bindStatus: null,
    mintStatus: null,
    expiresInMs: 600_000,
    fetch: (async () => new Response(null, { status: 500 })) as typeof fetch,
  };
  state.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (state.offline) throw new TypeError('fetch failed');
    const url = new URL(String(input));
    state.calls.push(url.pathname);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (url.pathname === '/api/machine/credential/bind') {
      if (state.bindStatus !== null) return json(state.bindStatus, {});
      if (headers.get('authorization') !== `Bearer ${pairingToken}` || state.boundKey !== null)
        return json(401, {});
      state.boundKey = body.devicePublicKey;
      return json(200, { ok: true });
    }
    if (url.pathname === '/api/machine/credential/challenge') {
      return json(200, { challenge: `c${state.calls.length}` });
    }
    if (url.pathname === '/api/machine/credential/token') {
      if (state.mintStatus !== null) return json(state.mintStatus, {});
      const ok =
        state.boundKey !== null &&
        verify(
          null,
          Buffer.from(
            `${MACHINE_CREDENTIAL_SIGNATURE_PURPOSE}\n${body.machineId}\n${body.challenge}`,
          ),
          createPublicKey({
            key: Buffer.from(state.boundKey, 'base64url'),
            format: 'der',
            type: 'spki',
          }),
          Buffer.from(body.signature, 'base64url'),
        );
      if (!ok) return json(401, {});
      const token = `cmt1.m1.${state.issued.length}.sig`;
      state.issued.push(token);
      state.validTokens.add(token);
      return json(200, { token, expiresInMs: state.expiresInMs });
    }
    const bearer = headers.get('authorization')?.slice('Bearer '.length) ?? '';
    if (!state.validTokens.has(bearer)) return json(401, {});
    if (url.pathname === '/api/machine/me') {
      return json(200, {
        id: 'm1',
        name: 'tw-dev',
        teamId: 'team-1',
        online: true,
        latestCliVersion: null,
        kind: 'local',
        enabledRuntimes: [],
      });
    }
    return json(200, { ok: true });
  }) as typeof fetch;
  return state;
}

const start = (home: string, fetchImpl: typeof fetch, pairingToken: string | undefined) =>
  startRunnerAccess({ home, origin: ORIGIN, machineId: 'm1', pairingToken, fetchImpl });

describe('Runner device credential', () => {
  test('binds once with the pairing token, then authenticates with a minted token', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    expect(started.pairingTokenSpent).toBe(true);
    expect(server.boundKey).toBe(readDeviceKey(home)?.publicKey);
    expect((await started.access.fetch(server.fetch)(`${ORIGIN}/api/machine/me`)).status).toBe(401);
    const authed = await started.access.fetch(server.fetch)(`${ORIGIN}/api/machine/me`, {
      headers: { authorization: `Bearer ${started.access.token()}` },
    });
    expect(authed.status).toBe(200);
    started.access.stop();
    expect(readFileSync(join(home, 'device.json'), 'utf8')).toContain('devicePrivateKey');
  });

  test('a server without the bind route keeps the pairing token and writes nothing it needs', async () => {
    const server = fakeServer('p'.repeat(64));
    server.bindStatus = 404;
    const started = await start(newHome(), server.fetch, 'p'.repeat(64));
    expect(started).toEqual({ kind: 'legacy', token: 'p'.repeat(64) });
  });

  test('after bind a restart with no pairing token mints from the key alone, also after days offline', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const first = await start(home, server.fetch, 'p'.repeat(64));
    if (first.kind === 'device-key') first.access.stop();
    const again = await start(home, server.fetch, undefined);
    if (again.kind !== 'device-key') throw new Error('expected device key');
    expect(again.access.token()).toBe(server.issued.at(-1));
    again.access.stop();
  });

  test('a crash after bind but before machine.json was rewritten still recovers', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const first = await start(home, server.fetch, 'p'.repeat(64));
    if (first.kind === 'device-key') first.access.stop();
    const again = await start(home, server.fetch, 'p'.repeat(64));
    if (again.kind !== 'device-key') throw new Error('expected device key');
    expect(again.pairingTokenSpent).toBe(true);
    again.access.stop();
  });

  test('a request that meets an expired token renews once and is replayed', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    const stale = started.access.token();
    server.validTokens.delete(stale);
    const res = await started.access.fetch(server.fetch)(`${ORIGIN}/api/machine/me`, {
      headers: { authorization: `Bearer ${stale}` },
    });
    expect(res.status).toBe(200);
    expect(started.access.token()).not.toBe(stale);
    started.access.stop();
  });

  test('a deleted machine gets 401 back instead of a replay loop', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    const before = server.calls.length;
    server.validTokens.clear();
    server.mintStatus = 401;
    const res = await started.access.fetch(server.fetch)(`${ORIGIN}/api/machine/me`, {
      headers: { authorization: `Bearer ${started.access.token()}` },
    });
    expect(res.status).toBe(401);
    expect(server.calls.length - before).toBeLessThanOrEqual(5);
    started.access.stop();
  });

  test('the clock is the Runner own: a token near expiry is renewed before the request is sent', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const key = readDeviceKey(home);
    expect(key).toBeUndefined();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    started.access.stop();
    let clock = Date.now();
    const access = new RunnerAccess({
      origin: ORIGIN,
      machineId: 'm1',
      key: readDeviceKey(home) as NonNullable<ReturnType<typeof readDeviceKey>>,
      fetchImpl: server.fetch,
      now: () => clock,
    });
    await access.renew();
    const first = access.token();
    clock += 590_000;
    await access.fetch(server.fetch)(`${ORIGIN}/api/machine/me`);
    expect(access.token()).not.toBe(first);
    access.stop();
  });

  test('server unreachable at startup then reachable before first request mints and authenticates', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const initial = await start(home, server.fetch, 'p'.repeat(64));
    if (initial.kind !== 'device-key') throw new Error('expected device key');
    initial.access.stop();

    server.offline = true;
    const booted = await start(home, server.fetch, undefined);
    if (booted.kind !== 'device-key') throw new Error('expected device key');
    expect(booted.access.token()).toBe('');

    const client = new MachineClient({
      serverUrl: ORIGIN,
      getToken: () => booted.access.bearerHint(),
      fetchImpl: booted.access.fetch(server.fetch),
    });

    await expect(client.me()).rejects.toThrow('fetch failed');
    expect(server.calls).not.toContain('/api/machine/me');

    server.offline = false;
    const me = await client.me();
    expect(me.id).toBe('m1');
    expect(booted.access.token()).toMatch(/^cmt1\./);
    booted.access.stop();
  });

  test('a revoked machine after offline startup still returns 401 on client.me()', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const initial = await start(home, server.fetch, 'p'.repeat(64));
    if (initial.kind !== 'device-key') throw new Error('expected device key');
    initial.access.stop();

    server.offline = true;
    const booted = await start(home, server.fetch, undefined);
    if (booted.kind !== 'device-key') throw new Error('expected device key');

    const client = new MachineClient({
      serverUrl: ORIGIN,
      getToken: () => booted.access.bearerHint(),
      fetchImpl: booted.access.fetch(server.fetch),
    });

    server.offline = false;
    server.validTokens.clear();
    server.mintStatus = 401;
    await expect(client.me()).rejects.toMatchObject({ status: 401 });
    booted.access.stop();
  });

  test('fresh token is reused without re-minting until near expiry', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    started.access.stop();

    let clock = Date.now();
    const access = new RunnerAccess({
      origin: ORIGIN,
      machineId: 'm1',
      key: readDeviceKey(home) as NonNullable<ReturnType<typeof readDeviceKey>>,
      fetchImpl: server.fetch,
      now: () => clock,
    });
    expect(await access.renew()).toBe(true);
    const first = access.token();
    const issuedBefore = server.issued.length;

    clock += 10_000;
    const res = await access.fetch(server.fetch)(`${ORIGIN}/api/machine/me`, {
      headers: { authorization: `Bearer ${first}` },
    });
    expect(res.status).toBe(200);
    expect(server.issued.length).toBe(issuedBefore);
    expect(access.token()).toBe(first);
    access.stop();
  });

  test('renew returns false on network failure and rejected mint', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    started.access.stop();

    const access = new RunnerAccess({
      origin: ORIGIN,
      machineId: 'm1',
      key: readDeviceKey(home) as NonNullable<ReturnType<typeof readDeviceKey>>,
      fetchImpl: server.fetch,
    });

    server.offline = true;
    expect(await access.renew()).toBe(false);

    server.offline = false;
    server.mintStatus = 401;
    expect(await access.renew()).toBe(false);
    access.stop();
  });

  test('scheduled renewal fires at 60% lifetime, replaces prior timer on manual renew, and stops cleanly', async () => {
    const server = fakeServer('p'.repeat(64));
    server.expiresInMs = 100_000;
    const home = newHome();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    started.access.stop();

    vi.useFakeTimers();
    const access = new RunnerAccess({
      origin: ORIGIN,
      machineId: 'm1',
      key: readDeviceKey(home) as NonNullable<ReturnType<typeof readDeviceKey>>,
      fetchImpl: server.fetch,
    });

    expect(await access.renew()).toBe(true);
    const afterFirst = server.issued.length;

    await vi.advanceTimersByTimeAsync(40_000);
    expect(server.issued.length).toBe(afterFirst);

    expect(await access.renew()).toBe(true);
    const afterSecond = server.issued.length;
    expect(afterSecond).toBe(afterFirst + 1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(server.issued.length).toBe(afterSecond);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(server.issued.length).toBe(afterSecond + 1);

    access.stop();
    const afterStop = server.issued.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(server.issued.length).toBe(afterStop);

    expect(await access.renew()).toBe(true);
    const afterStoppedRenew = server.issued.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(server.issued.length).toBe(afterStoppedRenew);
  });

  test('fetch skips throwing exchange network error when token exists or request lacks machine auth', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    started.access.stop();

    let clock = Date.now();
    const access = new RunnerAccess({
      origin: ORIGIN,
      machineId: 'm1',
      key: readDeviceKey(home) as NonNullable<ReturnType<typeof readDeviceKey>>,
      fetchImpl: server.fetch,
      now: () => clock,
    });

    const passthrough: typeof fetch = async () => new Response('ok', { status: 200 });
    server.offline = true;
    const nonMachine = await access.fetch(passthrough)(`${ORIGIN}/public`, {
      headers: { authorization: 'Bearer other-token' },
    });
    expect(nonMachine.status).toBe(200);

    server.offline = false;
    expect(await access.renew()).toBe(true);
    const existing = access.token();

    clock += 590_000;
    server.offline = true;
    const withExisting = await access.fetch(passthrough)(`${ORIGIN}/api/machine/me`, {
      headers: { authorization: `Bearer ${existing}` },
    });
    expect(withExisting.status).toBe(200);
    access.stop();
  });

  test('a rejected renewal keeps the renewal loop alive instead of waiting for the token to lapse', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    started.access.stop();

    vi.useFakeTimers();
    const access = new RunnerAccess({
      origin: ORIGIN,
      machineId: 'm1',
      key: readDeviceKey(home) as NonNullable<ReturnType<typeof readDeviceKey>>,
      fetchImpl: server.fetch,
    });
    server.mintStatus = 401;
    expect(await access.renew()).toBe(false);
    server.mintStatus = null;
    const before = server.issued.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.issued.length).toBe(before + 1);
    expect(access.token()).toBe(server.issued.at(-1));
    access.stop();
  });

  test('falls back to legacy pairing token when both bind and mint are rejected', async () => {
    const server = fakeServer('p'.repeat(64));
    server.bindStatus = 401;
    server.mintStatus = 401;
    const started = await start(newHome(), server.fetch, 'p'.repeat(64));
    expect(started).toEqual({ kind: 'legacy', token: 'p'.repeat(64) });
  });

  test('expired token with renewal network failure throws renewal error instead of sending expired token for 401', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    started.access.stop();

    let clock = Date.now();
    const access = new RunnerAccess({
      origin: ORIGIN,
      machineId: 'm1',
      key: readDeviceKey(home) as NonNullable<ReturnType<typeof readDeviceKey>>,
      fetchImpl: server.fetch,
      now: () => clock,
    });
    expect(await access.renew()).toBe(true);
    const first = access.token();
    const client = new MachineClient({
      serverUrl: ORIGIN,
      getToken: () => access.bearerHint(),
      fetchImpl: access.fetch(server.fetch),
    });

    clock += 610_000;
    server.validTokens.delete(first);
    server.mintStatus = 503;
    const callsBefore = server.calls.length;

    await expect(client.me()).rejects.toThrow('credential token failed: 503');
    expect(server.calls.slice(callsBefore)).not.toContain('/api/machine/me');

    server.mintStatus = null;
    const me = await client.me();
    expect(me.id).toBe('m1');
    expect(access.token()).not.toBe(first);
    access.stop();
  });

  test('server-expired 401 replay whose renewal fails over network throws renewal error instead of returning 401', async () => {
    const server = fakeServer('p'.repeat(64));
    const home = newHome();
    const started = await start(home, server.fetch, 'p'.repeat(64));
    if (started.kind !== 'device-key') throw new Error('expected device key');
    const stale = started.access.token();
    const client = new MachineClient({
      serverUrl: ORIGIN,
      getToken: () => started.access.bearerHint(),
      fetchImpl: started.access.fetch(server.fetch),
    });

    server.validTokens.delete(stale);
    server.mintStatus = 503;

    await expect(client.me()).rejects.toThrow('credential token failed: 503');

    server.mintStatus = null;
    const me = await client.me();
    expect(me.id).toBe('m1');
    expect(started.access.token()).not.toBe(stale);
    started.access.stop();
  });
});
