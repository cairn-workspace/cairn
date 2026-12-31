import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineOarWorkerCredentialRequest } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { openOarSessionGitCredential } from '../src/workspace/git-credential.js';
import { testTempDir } from './test-temp-dir.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  vi.useRealTimers();
});

const REPO_URL = 'https://github.com/cairn-workspace/cairn.git';
const MINUTE = 60_000;

function gitResponse(password: string, expiresAt?: number) {
  return {
    env: {},
    git: {
      username: 'x-access-token',
      password,
      url: REPO_URL,
      kind: 'unattributed' as const,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
  };
}

describe('#8966 OAR session git credential refresh lifecycle', () => {
  test('an expiring OAuth user token is refreshed by the timer with bounded backoff, and every failed attempt is logged with its cause', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    let now = 1_900_000_000_000;
    const home = testTempDir('cairn-git-cred-timer-');
    const requests: MachineOarWorkerCredentialRequest[] = [];
    let failuresLeft = 2;
    const logs: string[] = [];
    const opened = await openOarSessionGitCredential({
      home,
      sessionId: 'sess-timer',
      runEpoch: 3,
      now: () => now,
      log: (line) => logs.push(line),
      retryDelaysMs: [10, 20],
      machineGhSignedIn: async () => false,
      fetchCredential: async (req) => {
        requests.push(req);
        if (requests.length === 1) return gitResponse('ghu_initial_secret', now + 10 * MINUTE);
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error('HTTP 502 upstream unavailable');
        }
        return gitResponse('ghu_refreshed_secret', now + 8 * 60 * MINUTE);
      },
    });
    if (opened === null) throw new Error('expected a session credential');
    cleanups.push(() => opened.dispose());
    const tokenFile = opened.current().passwordFile ?? '';
    expect(opened.needsRefresh()).toBe(true);

    now += MINUTE;
    await vi.advanceTimersByTimeAsync(MINUTE);
    await vi.advanceTimersByTimeAsync(100);

    expect(requests).toHaveLength(4);
    expect(requests.slice(1).map((req) => req.forceGitRefresh === true)).toEqual([
      false,
      false,
      false,
    ]);
    expect(readFileSync(tokenFile, 'utf8')).toBe('ghu_refreshed_secret');
    expect(opened.current().password).toBe('ghu_refreshed_secret');
    expect(opened.needsRefresh()).toBe(false);
    const failures = logs.filter((line) => line.includes('HTTP 502 upstream unavailable'));
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain('sess-timer');
    expect(logs.join('\n')).not.toContain('ghu_');
  });

  test('a credential without expiry is never refreshed by the timer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const home = testTempDir('cairn-git-cred-noexpiry-');
    let calls = 0;
    const opened = await openOarSessionGitCredential({
      home,
      sessionId: 'sess-noexpiry',
      runEpoch: 1,
      machineGhSignedIn: async () => false,
      fetchCredential: async () => {
        calls += 1;
        return gitResponse('gho_classic_secret');
      },
    });
    if (opened === null) throw new Error('expected a session credential');
    cleanups.push(() => opened.dispose());
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(calls).toBe(1);
    expect(opened.needsRefresh()).toBe(false);
  });

  test('a forced refresh after workspace preparation is not cancelled by the preparation signal, shares one request, and dispose cancels an in-flight refresh', async () => {
    const home = testTempDir('cairn-git-cred-signal-');
    const prepare = new AbortController();
    const seenSignals: Array<AbortSignal | undefined> = [];
    let release: (() => void) | null = null;
    const opened = await openOarSessionGitCredential({
      home,
      sessionId: 'sess-signal',
      runEpoch: 1,
      prepareSignal: prepare.signal,
      lifetimeSignal: new AbortController().signal,
      retryDelaysMs: [],
      machineGhSignedIn: async () => false,
      fetchCredential: async (req, signal) => {
        seenSignals.push(signal);
        if (signal?.aborted) throw new Error('aborted');
        if (req.forceGitRefresh !== true) return gitResponse('ghu_initial_secret');
        if (release === null) return gitResponse('ghu_forced_secret');
        await new Promise<void>((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          release = resolve;
        });
        return gitResponse('ghu_never_secret');
      },
    });
    if (opened === null) throw new Error('expected a session credential');
    const dir = join(home, 'oar', 'git-creds', 'sess-signal-1');
    expect(seenSignals[0]).toBe(prepare.signal);
    prepare.abort(new Error('preparation finished'));

    const [first, second] = await Promise.all([opened.refresh(), opened.refresh()]);
    expect(first.password).toBe('ghu_forced_secret');
    expect(second).toBe(first);
    expect(seenSignals).toHaveLength(2);
    expect(seenSignals[1]?.aborted).toBe(false);

    release = () => undefined;
    const inFlight = opened.refresh();
    await vi.waitFor(() => expect(seenSignals).toHaveLength(3));
    opened.dispose();
    await expect(inFlight).rejects.toThrow(/disposed/);
    expect(seenSignals[2]?.aborted).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  test('gh keeps the machine identity when the runner is signed in to gh, and gets the session token only when it is not', async () => {
    const open = async (signedIn: boolean) => {
      const probed: string[] = [];
      const opened = await openOarSessionGitCredential({
        home: testTempDir('cairn-git-cred-gh-'),
        sessionId: `sess-gh-${signedIn}`,
        runEpoch: 1,
        machineGhSignedIn: async (hostname) => {
          probed.push(hostname);
          return signedIn;
        },
        fetchCredential: async () => gitResponse('ghs_single_repo_secret'),
      });
      if (opened === null) throw new Error('expected a session credential');
      cleanups.push(() => opened.dispose());
      return { env: opened.env(), probed };
    };

    const signedIn = await open(true);
    expect(signedIn.probed).toEqual(['github.com']);
    expect(signedIn.env.GH_CONFIG_DIR).toBeUndefined();
    expect(JSON.stringify(signedIn.env)).not.toContain('ghs_single_repo_secret');
    expect(signedIn.env.CAIRN_GIT_CRED_FILE).toBeDefined();

    const signedOut = await open(false);
    const configDir = signedOut.env.GH_CONFIG_DIR ?? '';
    expect(configDir).not.toBe('');
    const hosts = JSON.parse(readFileSync(join(configDir, 'hosts.yml'), 'utf8')) as Record<
      string,
      { oauth_token?: string }
    >;
    expect(hosts['github.com']?.oauth_token).toBe('ghs_single_repo_secret');
  });
});
