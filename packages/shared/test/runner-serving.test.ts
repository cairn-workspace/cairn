import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { findServingRunner, runnerServingHomes } from '../src/node/runner-serving.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) releaseTestTempDir(root);
});

function scratch(): string {
  const root = makeTestTempDir('runner-serving-');
  roots.push(root);
  return root;
}

function enroll(home: string, token: string, serverUrl = 'http://127.0.0.1:8787'): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, 'machine.json'),
    `${JSON.stringify({
      machineId: `machine-${token.slice(0, 4)}`,
      token,
      teamId: 'team-1',
      serverUrl,
    })}\n`,
    { mode: 0o600 },
  );
}

function record(token: string, extra: { online?: boolean; starting?: boolean } = {}): unknown {
  return {
    id: `machine-${token.slice(0, 4)}`,
    name: 'runner-box',
    teamId: 'team-1',
    online: extra.online ?? true,
    ...(extra.starting !== undefined ? { starting: extra.starting } : {}),
    latestCliVersion: '0.1.0',
    kind: 'remote',
    enabledRuntimes: [],
  };
}

function fetchByToken(answers: Record<string, unknown | number>): {
  fetchImpl: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const header = new Headers(init?.headers).get('authorization') ?? '';
    const token = header.replace(/^Bearer\s+/, '');
    const answer = answers[token];
    if (answer === undefined) return new Response('unauthorized', { status: 401 });
    if (typeof answer === 'number') return new Response('error', { status: answer });
    return Response.json(answer);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('a runner that already serves this computer', () => {
  test('is found through the home whose token still authenticates and whose row is online', async () => {
    const root = scratch();
    const dead = join(root, 'dead-home');
    const live = join(root, 'live-home');
    enroll(dead, 'a'.repeat(64));
    enroll(live, 'b'.repeat(64));
    const { fetchImpl, calls } = fetchByToken({
      ['a'.repeat(64)]: 401,
      ['b'.repeat(64)]: record('b'.repeat(64)),
    });
    expect(
      await findServingRunner({
        homes: [dead, live],
        origin: 'http://127.0.0.1:8787',
        fetchImpl,
      }),
    ).toEqual({ home: live, machineId: `machine-${'b'.repeat(4)}`, name: 'runner-box' });
    expect(calls).toHaveLength(2);
  });

  test('accepts an origin with a trailing slash and a row that is still starting as offline', async () => {
    const root = scratch();
    enroll(root, 'c'.repeat(64));
    const { fetchImpl, calls } = fetchByToken({
      ['c'.repeat(64)]: record('c'.repeat(64), { online: false, starting: true }),
    });
    expect(
      await findServingRunner({ homes: [root], origin: 'http://127.0.0.1:8787/', fetchImpl }),
    ).toBeNull();
    expect(calls).toEqual(['http://127.0.0.1:8787/api/machine/me']);
  });

  test('probes each distinct token once even when homes share it', async () => {
    const root = scratch();
    const first = join(root, 'first');
    const second = join(root, 'second');
    enroll(first, 'd'.repeat(64));
    enroll(second, 'd'.repeat(64));
    const { fetchImpl, calls } = fetchByToken({ ['d'.repeat(64)]: 401 });
    expect(
      await findServingRunner({ homes: [first, second], origin: 'http://server', fetchImpl }),
    ).toBeNull();
    expect(calls).toHaveLength(1);
  });

  test('is absent when rows are offline, files are missing or invalid, or the probe fails', async () => {
    const root = scratch();
    const offline = join(root, 'offline');
    const broken = join(root, 'broken');
    const missing = join(root, 'missing');
    enroll(offline, 'e'.repeat(64));
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'machine.json'), '{not json', { mode: 0o600 });
    const { fetchImpl } = fetchByToken({
      ['e'.repeat(64)]: record('e'.repeat(64), { online: false }),
    });
    expect(
      await findServingRunner({
        homes: [offline, broken, missing],
        origin: 'http://127.0.0.1:8787',
        fetchImpl,
      }),
    ).toBeNull();

    const throwing = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    expect(
      await findServingRunner({
        homes: [offline],
        origin: 'http://127.0.0.1:8787',
        fetchImpl: throwing,
      }),
    ).toBeNull();
  });

  test('lists the CLI home and the app runner homes for one probe', () => {
    expect(
      runnerServingHomes({
        home: '/Users/owner/.cairn',
        platform: 'darwin',
        userHome: '/Users/owner',
        extraHomes: ['/Users/owner/Library/Application Support/@cairn/desktop/runner-home'],
      }),
    ).toEqual([
      '/Users/owner/.cairn',
      '/Users/owner/Library/Application Support/Cairn/runner',
      '/Users/owner/Library/Application Support/Cairn/runner-home',
      '/Users/owner/Library/Application Support/@cairn/desktop/runner-home',
    ]);
  });
});
