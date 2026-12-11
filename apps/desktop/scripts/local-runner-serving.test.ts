import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { runnerEnv, startLocalRunner } from '../src/runner.js';

const ORIGIN = 'http://127.0.0.1:8787';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function home(): string {
  const root = mkdtempSync(join(tmpdir(), 'cairn-desktop-runner-'));
  roots.push(root);
  return join(root, '.cairn');
}

function enroll(home: string, token: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, 'machine.json'),
    `${JSON.stringify({ machineId: 'machine-1', token, teamId: 'team-1', serverUrl: ORIGIN })}\n`,
    { mode: 0o600 },
  );
}

function machine(online: boolean): unknown {
  return {
    id: 'machine-1',
    name: 'this-mac',
    teamId: 'team-1',
    online,
    latestCliVersion: '0.1.0',
    kind: 'local',
    enabledRuntimes: [],
  };
}

interface Call {
  url: string;
  token: string;
}

function fakeFetch(
  answers: Record<string, unknown | number>,
  extra: Record<string, Response> = {},
): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const path = new URL(url).pathname;
    const token = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer\s+/, '');
    calls.push({ url, token });
    const canned = extra[path];
    if (canned !== undefined) return canned.clone();
    const answer = answers[token];
    if (answer === undefined) return new Response('unauthorized', { status: 401 });
    if (typeof answer === 'number') return new Response('error', { status: answer });
    return Response.json(answer);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function options(homeDir: string, fetchImpl: typeof fetch): Parameters<typeof startLocalRunner>[0] {
  return {
    root: join(homeDir, 'runner-dist'),
    home: homeDir,
    origin: ORIGIN,
    ownerToken: 'owner-token',
    ownerChannelKey: 'owner-channel',
    fetchImpl,
    otelFile: null,
    serveHomes: [homeDir],
    isQuitting: () => true,
  };
}

describe('the runner environment', () => {
  test('carries no desktop driver path', () => {
    const env = runnerEnv(options(home(), fakeFetch({}).fetchImpl));
    expect(Object.keys(env).filter((key) => key.endsWith('AGENT_DESKTOP'))).toEqual([]);
  });
});

describe('the bundled runner next to a runner this computer already runs', () => {
  test('does not enroll or start when a stored token reports this computer online', async () => {
    const homeDir = home();
    enroll(homeDir, 'a'.repeat(64));
    const before = readFileSync(join(homeDir, 'machine.json'), 'utf8');
    const { fetchImpl, calls } = fakeFetch({ ['a'.repeat(64)]: machine(true) });

    await expect(startLocalRunner(options(homeDir, fetchImpl))).rejects.toThrow(
      /already serving this computer/,
    );
    expect(calls.some((call) => call.url.includes('/api/machine/enroll/start'))).toBe(false);
    expect(readFileSync(join(homeDir, 'machine.json'), 'utf8')).toBe(before);
  });

  test('reuses an accepted token for an offline row instead of enrolling again', async () => {
    const homeDir = home();
    enroll(homeDir, 'b'.repeat(64));
    const before = readFileSync(join(homeDir, 'machine.json'), 'utf8');
    const { fetchImpl, calls } = fakeFetch({ ['b'.repeat(64)]: machine(false) });

    const runner = await startLocalRunner(options(homeDir, fetchImpl));
    expect(calls.some((call) => call.url.includes('/api/machine/enroll'))).toBe(false);
    expect(readFileSync(join(homeDir, 'machine.json'), 'utf8')).toBe(before);
    expect(runner.isRunning()).toBe(false);
  });

  test('treats a runner-already-serving refusal during enrollment as served', async () => {
    const homeDir = home();
    const { fetchImpl, calls } = fakeFetch(
      {},
      {
        '/api/machine/enroll/start': Response.json({
          enrollId: 'e1',
          url: 'http://127.0.0.1:8787/app/machines/authorize?enroll=e1',
        }),
        '/api/machine/enroll/confirm': Response.json(
          {
            error: 'this computer is already served by a running Cairn runner',
            code: 'runner-already-serving',
          },
          { status: 409 },
        ),
      },
    );

    await expect(startLocalRunner(options(homeDir, fetchImpl))).rejects.toThrow(
      /already serving this computer/,
    );
    expect(calls.some((call) => call.url.includes('/api/machine/enroll/confirm'))).toBe(true);
    expect(() => readFileSync(join(homeDir, 'machine.json'), 'utf8')).toThrow();
  });

  test('keeps other enrollment refusals as startup errors', async () => {
    const homeDir = home();
    const { fetchImpl } = fakeFetch(
      {},
      {
        '/api/machine/enroll/start': Response.json({
          enrollId: 'e1',
          url: 'http://127.0.0.1:8787/app/machines/authorize?enroll=e1',
        }),
        '/api/machine/enroll/confirm': Response.json(
          { error: 'enrollment already authorized' },
          { status: 409 },
        ),
      },
    );

    const error = await startLocalRunner(options(homeDir, fetchImpl)).then(
      () => null,
      (thrown: unknown) => thrown as Error,
    );
    expect(error?.message).toMatch(/enroll\/confirm answered HTTP 409/);
    expect(error?.message).not.toMatch(/already serving/);
  });
});
