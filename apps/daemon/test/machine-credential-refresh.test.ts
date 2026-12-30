import { createPublicKey, verify } from 'node:crypto';
import { MACHINE_CREDENTIAL_SIGNATURE_PURPOSE } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MachineApiError, MachineClient } from '../src/machine/client.js';
import { RunnerCredential } from '../src/machine/credential.js';
import {
  loadMachineJson,
  rotatedPairingToken,
  saveMachineJson,
  statePaths,
} from '../src/machine/state.js';

const ORIGIN = 'http://server.test';
const OLD_TOKEN = 'a'.repeat(64);
const NEW_TOKEN = 'b'.repeat(64);
const homes: string[] = [];
const credentials: RunnerCredential[] = [];

afterEach(() => {
  for (const credential of credentials.splice(0)) credential.stop();
  for (const home of homes.splice(0)) releaseTestTempDir(home);
});

function newPaths() {
  const home = makeTestTempDir('cairn-cred-refresh-');
  homes.push(home);
  return statePaths(home);
}

const ME = {
  id: 'm1',
  name: 'tw-dev',
  teamId: 'team-1',
  online: true,
  latestCliVersion: null,
  kind: 'local',
  enabledRuntimes: [],
};

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface FakeServer {
  fetch: typeof fetch;
  pairingToken: string;
  deviceKeys: boolean;
  boundKey: string | null;
  validAccess: Set<string>;
  bearers: string[];
}

function fakeServer(pairingToken: string, deviceKeys: boolean): FakeServer {
  let minted = 0;
  const state: FakeServer = {
    pairingToken,
    deviceKeys,
    boundKey: null,
    validAccess: new Set(),
    bearers: [],
    fetch: (async () => json(500, {})) as typeof fetch,
  };
  state.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const bearer = new Headers(init?.headers).get('authorization')?.slice('Bearer '.length) ?? '';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (url.pathname === '/api/machine/credential/bind') {
      if (!state.deviceKeys) return json(404, {});
      if (bearer !== state.pairingToken || state.boundKey !== null) return json(401, {});
      state.boundKey = body.devicePublicKey;
      return json(200, { ok: true });
    }
    if (url.pathname === '/api/machine/credential/challenge') {
      return json(200, { challenge: `c${minted}` });
    }
    if (url.pathname === '/api/machine/credential/token') {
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
      minted += 1;
      const token = `cmt1.m1.${minted}.sig`;
      state.validAccess.add(token);
      return json(200, { token, expiresInMs: 600_000 });
    }
    state.bearers.push(bearer);
    const authorized =
      state.boundKey === null ? bearer === state.pairingToken : state.validAccess.has(bearer);
    if (!authorized) return json(401, { error: 'unauthorized' });
    if (url.pathname === '/api/machine/me') return json(200, ME);
    if (url.pathname.endsWith('/append')) {
      return json(200, {
        sessionId: 's1',
        runEpoch: 1,
        accepted: 0,
        duplicates: 0,
        lastGlobalSeq: 0,
      });
    }
    return json(200, { ok: true });
  }) as typeof fetch;
  return state;
}

function reenroll(server: FakeServer, paths: ReturnType<typeof statePaths>, token: string): void {
  server.pairingToken = token;
  server.boundKey = null;
  server.validAccess.clear();
  saveMachineJson(paths, {
    machineId: 'm1',
    teamId: 'team-1',
    serverUrl: ORIGIN,
    token,
  });
}

async function startCredential(server: FakeServer, paths: ReturnType<typeof statePaths>) {
  const credential = new RunnerCredential({ paths, fetchImpl: server.fetch });
  credentials.push(credential);
  const machine = {
    machineId: 'm1',
    teamId: 'team-1',
    serverUrl: ORIGIN,
    token: server.pairingToken,
  };
  saveMachineJson(paths, machine);
  await credential.start(machine);
  const client = new MachineClient({
    serverUrl: ORIGIN,
    getToken: () => credential.bearer(),
    fetchImpl: credential.fetch,
    onUnauthorized: () => credential.refresh(),
    unauthorizedRetryDelaysMs: [0, 0, 0],
  });
  return { credential, client };
}

describe('Runner 401 recovery', () => {
  test('a 401 refreshes the credential and replays the request with the new bearer', async () => {
    let token = 'old';
    const sent: string[] = [];
    const slept: number[] = [];
    let refreshes = 0;
    const client = new MachineClient({
      serverUrl: ORIGIN,
      getToken: () => token,
      fetchImpl: (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const bearer = new Headers(init?.headers).get('authorization') ?? '';
        sent.push(bearer);
        return bearer === 'Bearer new' ? json(200, ME) : json(401, { error: 'unauthorized' });
      }) as typeof fetch,
      onUnauthorized: async () => {
        refreshes += 1;
        token = 'new';
        return true;
      },
      unauthorizedRetryDelaysMs: [250, 1_000],
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    await expect(client.me()).resolves.toMatchObject({ id: 'm1' });
    expect(sent).toEqual(['Bearer old', 'Bearer new']);
    expect(refreshes).toBe(1);
    expect(slept).toEqual([250]);
  });

  test('a 401 that survives every refresh surfaces after the bounded retries', async () => {
    let sends = 0;
    const client = new MachineClient({
      serverUrl: ORIGIN,
      getToken: () => 'revoked',
      fetchImpl: (async () => {
        sends += 1;
        return json(401, { error: 'unauthorized' });
      }) as typeof fetch,
      onUnauthorized: async () => true,
      unauthorizedRetryDelaysMs: [0, 0, 0],
    });
    const error = await client.me().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MachineApiError);
    expect((error as MachineApiError).status).toBe(401);
    expect((error as MachineApiError).body).toContain('unauthorized');
    expect(sends).toBe(4);
  });

  test('no replay when the refresh declines or the request carries its own bearer', async () => {
    let sends = 0;
    let refreshes = 0;
    const client = new MachineClient({
      serverUrl: ORIGIN,
      getToken: () => 'token',
      fetchImpl: (async () => {
        sends += 1;
        return json(401, { error: 'unauthorized' });
      }) as typeof fetch,
      onUnauthorized: async () => {
        refreshes += 1;
        return false;
      },
      unauthorizedRetryDelaysMs: [0, 0, 0],
    });
    await expect(client.me()).rejects.toMatchObject({ status: 401 });
    expect(sends).toBe(1);
    expect(refreshes).toBe(1);
    await expect(
      client.enroll({ apiKey: 'cak_x', teamId: 'team-1', name: 'box' }),
    ).rejects.toMatchObject({ status: 401 });
    expect(sends).toBe(2);
    expect(refreshes).toBe(1);
  });

  test('an abort while waiting to replay stops with the original 401', async () => {
    const controller = new AbortController();
    let sends = 0;
    const client = new MachineClient({
      serverUrl: ORIGIN,
      getToken: () => 'token',
      fetchImpl: (async () => {
        sends += 1;
        return json(401, { error: 'unauthorized' });
      }) as typeof fetch,
      onUnauthorized: async () => true,
      unauthorizedRetryDelaysMs: [60_000],
      sleep: async () => {
        controller.abort();
      },
    });
    await expect(
      client.reportOarSessionStatus(
        's1',
        { sessionId: 's1', runEpoch: 1, status: 'active' },
        controller.signal,
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(sends).toBe(1);
  });

  test('legacy pairing token: a re-enroll written to machine.json is reloaded instead of failing workers', async () => {
    const server = fakeServer(OLD_TOKEN, false);
    const paths = newPaths();
    const { credential, client } = await startCredential(server, paths);
    expect(credential.bearer()).toBe(OLD_TOKEN);
    await expect(client.me()).resolves.toMatchObject({ id: 'm1' });

    reenroll(server, paths, NEW_TOKEN);
    await expect(
      client.appendOarSessionRecords('s1', { sessionId: 's1', runEpoch: 1, records: [] }),
    ).resolves.toMatchObject({ sessionId: 's1', accepted: 0 });
    expect(credential.bearer()).toBe(NEW_TOKEN);
    expect(server.bearers.slice(-2)).toEqual([OLD_TOKEN, NEW_TOKEN]);
  });

  test('device key: a re-enroll that unbound the key re-binds with the new pairing token from machine.json', async () => {
    const server = fakeServer(OLD_TOKEN, true);
    const paths = newPaths();
    const { credential, client } = await startCredential(server, paths);
    const firstAccess = credential.bearer();
    expect(firstAccess).toMatch(/^cmt1\./);
    expect(loadMachineJson(paths)?.token).toBeUndefined();

    reenroll(server, paths, NEW_TOKEN);
    await expect(client.me()).resolves.toMatchObject({ id: 'm1' });
    expect(credential.bearer()).toMatch(/^cmt1\./);
    expect(credential.bearer()).not.toBe(firstAccess);
    expect(server.boundKey).not.toBeNull();
    expect(loadMachineJson(paths)?.token).toBeUndefined();
  });

  test('device key: a 401 with machine.json unchanged renews the access token and replays', async () => {
    const server = fakeServer(OLD_TOKEN, true);
    const paths = newPaths();
    const { credential, client } = await startCredential(server, paths);
    const stale = credential.bearer();
    server.validAccess.delete(stale);
    await expect(client.me()).resolves.toMatchObject({ id: 'm1' });
    expect(credential.bearer()).not.toBe(stale);
  });

  test('rotatedPairingToken ignores another machine, an unchanged token and a spent token', () => {
    const paths = newPaths();
    expect(rotatedPairingToken(paths, 'm1', OLD_TOKEN)).toBeUndefined();
    saveMachineJson(paths, { machineId: 'm2', teamId: 't', serverUrl: ORIGIN, token: NEW_TOKEN });
    expect(rotatedPairingToken(paths, 'm1', OLD_TOKEN)).toBeUndefined();
    saveMachineJson(paths, { machineId: 'm1', teamId: 't', serverUrl: ORIGIN, token: OLD_TOKEN });
    expect(rotatedPairingToken(paths, 'm1', OLD_TOKEN)).toBeUndefined();
    saveMachineJson(paths, { machineId: 'm1', teamId: 't', serverUrl: ORIGIN });
    expect(rotatedPairingToken(paths, 'm1', OLD_TOKEN)).toBeUndefined();
    saveMachineJson(paths, { machineId: 'm1', teamId: 't', serverUrl: ORIGIN, token: NEW_TOKEN });
    expect(rotatedPairingToken(paths, 'm1', OLD_TOKEN)).toBe(NEW_TOKEN);
  });
});
