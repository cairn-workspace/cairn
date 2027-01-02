import { mkdirSync, rmSync } from 'node:fs';
import { ensureDeviceKey } from '@cairn/shared/runner-credential';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { workerToolTransport } from '../src/engine/cli-worker-tools.js';
import type { DaemonConfig } from '../src/machine/config.js';
import { saveMachineJson, statePaths } from '../src/machine/state.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeConfig(home: string): DaemonConfig {
  return {
    serverUrl: 'http://127.0.0.1:4100',
    home,
  } as DaemonConfig;
}

describe('workerToolTransport device-key fallback (#9470)', () => {
  test('falls back to machine.token when local device key is unbound and upgrades to minted access token once bound', async () => {
    const home = makeTestTempDir('cairn-worker-transport-');
    mkdirSync(home, { recursive: true });
    dirs.push(home);
    const paths = statePaths(home);
    saveMachineJson(paths, {
      machineId: 'machine-1',
      token: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:4100',
    });
    ensureDeviceKey(home);

    let keyBound = false;
    const seenAuths: string[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (url.endsWith('/api/machine/credential/bind')) {
        if (!keyBound) return new Response('not supported', { status: 404 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/machine/credential/challenge')) {
        return new Response(JSON.stringify({ challenge: 'challenge-1' }), { status: 200 });
      }
      if (url.endsWith('/api/machine/credential/token')) {
        if (!keyBound) return new Response('unbound', { status: 401 });
        return new Response(JSON.stringify({ token: 'cmt1.minted_1', expiresInMs: 600_000 }), {
          status: 200,
        });
      }
      if (url.endsWith('/api/machine/oar/ask-user')) {
        seenAuths.push(auth);
        if (
          auth === 'Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' ||
          auth === 'Bearer cmt1.minted_1'
        ) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response('unauthorized', { status: 401 });
      }
      return new Response('not found', { status: 404 });
    };

    const transport = workerToolTransport(makeConfig(home), paths, fetchMock);
    const first = await transport.post<{ ok: boolean }>('/api/machine/oar/ask-user', { q: 'hi' });
    expect(first.ok).toBe(true);
    expect(seenAuths[0]).toBe(
      'Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    );

    keyBound = true;
    const second = await transport.post<{ ok: boolean }>('/api/machine/oar/ask-user', { q: 'hi2' });
    expect(second.ok).toBe(true);
    expect(seenAuths[1]).toBe('Bearer cmt1.minted_1');
  });
});
