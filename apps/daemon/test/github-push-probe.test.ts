import { describe, expect, test, vi } from 'vitest';
import {
  type GhExecResult,
  GITHUB_PUSH_CACHE_TTL_MS,
  GITHUB_PUSH_UNKNOWN_TTL_MS,
  GithubPushProbe,
} from '../src/workspace/github-push-probe.js';

function okResult(stdout: string, stderr = ''): GhExecResult {
  return { ok: true, stdout, stderr, code: 0, killed: false, enoent: false };
}

function failResult(
  opts: {
    code?: number;
    stdout?: string;
    stderr?: string;
    killed?: boolean;
    enoent?: boolean;
  } = {},
): GhExecResult {
  return {
    ok: false,
    stdout: opts.stdout ?? '',
    stderr: opts.stderr ?? '',
    code: opts.code ?? 1,
    killed: opts.killed ?? false,
    enoent: opts.enoent ?? false,
  };
}

describe('GithubPushProbe', () => {
  test('unauthenticated or missing gh reports unauthenticated for all requested repos without calling graphql', async () => {
    const calls: string[][] = [];
    let now = 1_000_000;
    const probe = new GithubPushProbe({
      now: () => now,
      execGh: async (args) => {
        calls.push([...args]);
        return failResult({ code: 1, stderr: 'You are not logged into any GitHub hosts.' });
      },
    });
    probe.setRepos(['octo/app', 'octo/docs']);
    await probe.settled();

    expect(calls).toEqual([
      ['auth', 'token', '--hostname', 'github.com'],
      ['auth', 'status', '--hostname', 'github.com'],
    ]);
    expect(probe.current()).toEqual({
      login: 'unauthenticated',
      checkedAt: now,
      repos: [
        { repo: 'octo/app', state: 'unauthenticated', checkedAt: now },
        { repo: 'octo/docs', state: 'unauthenticated', checkedAt: now },
      ],
    });

    now += 10_000;
    const enoentProbe = new GithubPushProbe({
      now: () => now,
      execGh: async (args) => {
        calls.push([...args]);
        return failResult({ enoent: true });
      },
    });
    enoentProbe.setRepos(['octo/app']);
    await enoentProbe.settled();
    expect(enoentProbe.current()).toEqual({
      login: 'unauthenticated',
      checkedAt: now,
      repos: [{ repo: 'octo/app', state: 'unauthenticated', checkedAt: now }],
    });
  });

  test('a verified login costs one auth status per TTL, not one per refresh, and a changed token is re-verified at once', async () => {
    const calls: string[][] = [];
    let now = 1_000_000;
    let token = 'token-one';
    const probe = new GithubPushProbe({
      now: () => now,
      execGh: async (args) => {
        calls.push([...args]);
        if (args[1] === 'token') return okResult(`${token}\n`);
        if (args[0] === 'auth') return okResult('Logged in to github.com account octo (keyring)');
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });
    const statusCalls = () => calls.filter((call) => call[1] === 'status').length;
    probe.setRepos(['octo/app']);
    await probe.settled();
    for (let i = 0; i < 5; i += 1) {
      now += 30_000;
      await probe.refresh();
    }
    expect(statusCalls()).toBe(1);

    token = 'token-two';
    now += 30_000;
    await probe.refresh();
    expect(statusCalls()).toBe(2);

    now += GITHUB_PUSH_CACHE_TTL_MS;
    await probe.refresh();
    expect(statusCalls()).toBe(3);
  });

  const RATE_LIMIT_TEXT = ['API rate', 'limit exceeded'].join(' ');
  const RATE_LIMITED_AUTH_STATUS = [
    'github.com',
    '  X Failed to log in to github.com account octocat (/home/runner/.config/gh/hosts.yml)',
    '  - Active account: true',
    '  - The token in /home/runner/.config/gh/hosts.yml is invalid.',
    '  - To re-authenticate, run: gh auth refresh -h github.com',
    `  - Error: HTTP 403: ${RATE_LIMIT_TEXT} for user ID 1. If you reach out to GitHub Support for help, please include the request ID.`,
  ].join('\n');

  test('a rate-limited auth status is unknown, retried after the short TTL, and never blocks as unauthenticated', async () => {
    const calls: string[][] = [];
    let now = 1_000_000;
    let limited = true;
    const probe = new GithubPushProbe({
      now: () => now,
      execGh: async (args) => {
        calls.push([...args]);
        if (args[0] === 'auth') {
          return limited
            ? failResult({ code: 1, stderr: RATE_LIMITED_AUTH_STATUS })
            : okResult('Logged in');
        }
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });
    probe.setRepos(['octo/app']);
    await probe.settled();
    expect(probe.current()).toEqual({
      login: 'unknown',
      checkedAt: now,
      repos: [{ repo: 'octo/app', state: 'unknown', checkedAt: now }],
    });
    expect(calls).toEqual([
      ['auth', 'token', '--hostname', 'github.com'],
      ['auth', 'status', '--hostname', 'github.com'],
    ]);

    limited = false;
    now += GITHUB_PUSH_UNKNOWN_TTL_MS;
    await probe.refresh();
    expect(probe.current()?.login).toBe('ok');
    expect(probe.current()?.repos[0]?.state).toBe('write');
  });

  test.each([
    [
      'secondary rate limit',
      'gh: You have exceeded a secondary rate limit. Please wait a few minutes (HTTP 403)',
    ],
    ['abuse detection', 'HTTP 403: You have triggered an abuse detection mechanism'],
    ['graphql rate limit', `gh: ${RATE_LIMIT_TEXT} for user ID 1 (HTTP 403)`],
    ['bad gateway', 'HTTP 502: Bad Gateway'],
    ['network down', 'error connecting to api.github.com'],
    ['dns', 'dial tcp: lookup api.github.com: no such host'],
  ])(
    'a repo probe failing with %s is unknown, not no-write or unauthenticated',
    async (_name, stderr) => {
      const probe = new GithubPushProbe({
        execGh: async (args) =>
          args[0] === 'auth' ? okResult('Logged in') : failResult({ code: 1, stderr }),
      });
      probe.setRepos(['octo/app']);
      await probe.settled();
      expect(probe.current()?.login).toBe('ok');
      expect(probe.current()?.repos[0]?.state).toBe('unknown');
    },
  );

  test('a rate-limit error body with a FORBIDDEN graphql error is unknown, not no-write', async () => {
    const probe = new GithubPushProbe({
      execGh: async (args) =>
        args[0] === 'auth'
          ? okResult('Logged in')
          : failResult({
              code: 1,
              stdout: JSON.stringify({
                data: { repository: null },
                errors: [{ type: 'FORBIDDEN', message: `${RATE_LIMIT_TEXT} for user ID 1` }],
              }),
            }),
    });
    probe.setRepos(['octo/app']);
    await probe.settled();
    expect(probe.current()?.repos[0]?.state).toBe('unknown');
  });

  test('an invalid token reported with HTTP 401 is still unauthenticated', async () => {
    const probe = new GithubPushProbe({
      execGh: async () =>
        failResult({
          code: 1,
          stderr:
            'github.com\n  X Failed to log in to github.com account a\n  - The token in x is invalid.\n  - Error: HTTP 401: Bad credentials',
        }),
    });
    probe.setRepos(['octo/app']);
    await probe.settled();
    expect(probe.current()?.login).toBe('unauthenticated');
  });

  test('killed or timed-out auth check maps to unknown', async () => {
    const now = 2_000_000;
    const probe = new GithubPushProbe({
      now: () => now,
      execGh: async () => failResult({ killed: true }),
    });
    probe.setRepos(['octo/app']);
    await probe.settled();
    expect(probe.current()).toEqual({
      login: 'unknown',
      checkedAt: now,
      repos: [{ repo: 'octo/app', state: 'unknown', checkedAt: now }],
    });
  });

  test.each([
    ['ADMIN', 'write'],
    ['MAINTAIN', 'write'],
    ['WRITE', 'write'],
    ['READ', 'no-write'],
    ['TRIAGE', 'no-write'],
    ['MODERATE', 'no-write'],
    ['TRIAGE_PLUS', 'no-write'],
    [null, 'no-write'],
  ] as const)('maps viewerPermission=%s to %s', async (permission, expectedState) => {
    const now = 3_000_000;
    const probe = new GithubPushProbe({
      now: () => now,
      execGh: async (args) => {
        if (args[0] === 'auth') return okResult('Logged in to github.com account octo (keyring)');
        return okResult(
          JSON.stringify({
            data: { repository: permission === null ? null : { viewerPermission: permission } },
          }),
        );
      },
    });
    probe.setRepos(['octo/app']);
    await probe.settled();
    expect(probe.current()).toEqual({
      login: 'ok',
      checkedAt: now,
      repos: [{ repo: 'octo/app', state: expectedState, checkedAt: now }],
    });
  });

  test('maps GraphQL NOT_FOUND/FORBIDDEN to no-write, 401 to unauthenticated, and 5xx/invalid JSON to unknown', async () => {
    const now = 4_000_000;
    const probe = new GithubPushProbe({
      now: () => now,
      execGh: async (args) => {
        if (args[0] === 'auth') return okResult('Logged in to github.com account octo (keyring)');
        const ownerArg = args.find((a) => a.startsWith('owner='));
        if (ownerArg === 'owner=missing') {
          return failResult({
            code: 1,
            stdout: JSON.stringify({
              data: { repository: null },
              errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
            }),
          });
        }
        if (ownerArg === 'owner=badtoken') {
          return failResult({ code: 1, stderr: 'HTTP 401: Bad credentials' });
        }
        if (ownerArg === 'owner=badjson') {
          return okResult('not-json');
        }
        return failResult({ code: 1, stderr: 'HTTP 502: Bad Gateway' });
      },
    });
    probe.setRepos(['missing/repo', 'badtoken/repo', 'badjson/repo', 'upstream/repo']);
    await probe.settled();
    expect(probe.current()?.repos).toEqual([
      { repo: 'badjson/repo', state: 'unknown', checkedAt: now },
      { repo: 'badtoken/repo', state: 'unauthenticated', checkedAt: now },
      { repo: 'missing/repo', state: 'no-write', checkedAt: now },
      { repo: 'upstream/repo', state: 'unknown', checkedAt: now },
    ]);
  });

  test('caches fresh repo probes across TTL and retries unknown earlier than write', async () => {
    let now = 5_000_000;
    const graphqlCalls: string[] = [];
    let flaked = true;
    const probe = new GithubPushProbe({
      now: () => now,
      execGh: async (args) => {
        if (args[0] === 'auth') return okResult('Logged in to github.com account octo (keyring)');
        const owner = args.find((a) => a.startsWith('owner='))?.slice('owner='.length) ?? '';
        const name = args.find((a) => a.startsWith('name='))?.slice('name='.length) ?? '';
        graphqlCalls.push(`${owner}/${name}`);
        if (name === 'flaky' && flaked) return failResult({ code: 1, stderr: 'HTTP 503' });
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });
    probe.setRepos(['octo/stable', 'octo/flaky']);
    await probe.settled();
    expect(graphqlCalls).toEqual(['octo/flaky', 'octo/stable']);
    expect(probe.current()?.repos.find((r) => r.repo === 'octo/flaky')?.state).toBe('unknown');

    graphqlCalls.length = 0;
    now += 30_000;
    await probe.refresh();
    expect(graphqlCalls).toEqual([]);

    now += GITHUB_PUSH_UNKNOWN_TTL_MS;
    flaked = false;
    await probe.refresh();
    expect(graphqlCalls).toEqual(['octo/flaky']);
    expect(probe.current()?.repos.find((r) => r.repo === 'octo/flaky')?.state).toBe('write');

    graphqlCalls.length = 0;
    now += GITHUB_PUSH_CACHE_TTL_MS;
    await probe.refresh();
    expect(graphqlCalls).toEqual(['octo/flaky', 'octo/stable']);
  });

  test('invalidates repo cache immediately when auth fingerprint changes and emits onChange', async () => {
    let now = 6_000_000;
    let account = 'reader';
    const onChange = vi.fn();
    let graphqlCount = 0;
    const probe = new GithubPushProbe({
      now: () => now,
      onChange,
      execGh: async (args) => {
        if (args[0] === 'auth') {
          if (account === 'none') return failResult({ code: 1, stderr: 'not logged in' });
          return okResult(`Logged in to github.com account ${account} (keyring)`);
        }
        graphqlCount += 1;
        const perm = account === 'writer' ? 'WRITE' : 'READ';
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: perm } } }));
      },
    });
    probe.setRepos(['octo/app']);
    await probe.settled();
    expect(probe.current()?.repos).toEqual([
      { repo: 'octo/app', state: 'no-write', checkedAt: now },
    ]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(graphqlCount).toBe(1);

    now += 5_000;
    account = 'writer';
    await probe.refresh();
    expect(graphqlCount).toBe(2);
    expect(probe.current()?.repos).toEqual([{ repo: 'octo/app', state: 'write', checkedAt: now }]);
    expect(onChange).toHaveBeenCalledTimes(2);

    now += 5_000;
    account = 'none';
    await probe.refresh();
    expect(probe.current()).toEqual({
      login: 'unauthenticated',
      checkedAt: now,
      repos: [{ repo: 'octo/app', state: 'unauthenticated', checkedAt: now }],
    });
    expect(onChange).toHaveBeenCalledTimes(3);

    now += 5_000;
    account = 'writer';
    await probe.refresh();
    expect(graphqlCount).toBe(3);
    expect(probe.current()?.repos).toEqual([{ repo: 'octo/app', state: 'write', checkedAt: now }]);
    expect(onChange).toHaveBeenCalledTimes(4);
  });

  test('deduplicates, caps at 200, prunes removed repos, and omits raw auth text', async () => {
    const now = 7_000_000;
    const rawSecretText = 'Logged in as super-secret-handle token=ghp_123456';
    const probe = new GithubPushProbe({
      now: () => now,
      execGh: async (args) => {
        if (args[0] === 'auth') return okResult(rawSecretText);
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });
    const many = Array.from({ length: 220 }, (_, i) => `octo/repo-${String(i).padStart(3, '0')}`);
    probe.setRepos(['Octo/Repo-000', ...many]);
    await probe.settled();

    const report = probe.current();
    expect(report?.repos).toHaveLength(200);
    expect(JSON.stringify(report)).not.toContain('super-secret-handle');
    expect(JSON.stringify(report)).not.toContain('ghp_123456');

    probe.setRepos(['Octo/Repo-000']);
    await probe.settled();
    expect(probe.current()?.repos.map((r) => r.repo)).toEqual(['Octo/Repo-000']);
  });

  test('passes owner and repo as raw -f string fields so numeric or boolean names are not coerced', async () => {
    const seenArgs: string[][] = [];
    const probe = new GithubPushProbe({
      execGh: async (args) => {
        if (args[0] === 'auth') return okResult('Logged in to github.com account octo (keyring)');
        seenArgs.push([...args]);
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });
    probe.setRepos(['123/true']);
    await probe.settled();
    expect(seenArgs).toHaveLength(1);
    expect(seenArgs[0]).not.toContain('-F');
    expect(seenArgs[0]).toContain('-f');
    expect(seenArgs[0]).toContain('owner=123');
    expect(seenArgs[0]).toContain('name=true');
    expect(probe.current()?.repos[0]?.state).toBe('write');
  });

  test('distinguishes GraphQL repository=null error types between no-write and unknown', async () => {
    const probe = new GithubPushProbe({
      execGh: async (args) => {
        if (args[0] === 'auth') return okResult('Logged in to github.com account octo');
        const ownerArg = args.find((a) => a.startsWith('owner='));
        if (ownerArg === 'owner=notfound') {
          return failResult({
            code: 1,
            stdout: JSON.stringify({
              data: { repository: null },
              errors: [{ type: 'NOT_FOUND', message: 'gone' }],
            }),
          });
        }
        if (ownerArg === 'owner=forbidden') {
          return failResult({
            code: 1,
            stdout: JSON.stringify({
              data: { repository: null },
              errors: [{ type: 'FORBIDDEN', message: 'denied' }],
            }),
          });
        }
        if (ownerArg === 'owner=msgmatch') {
          return failResult({
            code: 1,
            stdout: JSON.stringify({
              data: { repository: null },
              errors: [{ type: 'OTHER', message: 'Could not resolve to a Repository' }],
            }),
          });
        }
        return failResult({
          code: 1,
          stdout: JSON.stringify({
            data: { repository: null },
            errors: [{ type: 'INTERNAL', message: 'backend unavailable' }],
          }),
        });
      },
    });
    probe.setRepos(['notfound/r', 'forbidden/r', 'msgmatch/r', 'internal/r']);
    await probe.settled();
    expect(probe.current()?.repos.map((r) => [r.repo, r.state])).toEqual([
      ['forbidden/r', 'no-write'],
      ['internal/r', 'unknown'],
      ['msgmatch/r', 'no-write'],
      ['notfound/r', 'no-write'],
    ]);
  });

  test('setRepos updates report on same-length swap, skips refresh on removal, and keeps report identity when empty list repeats', async () => {
    let calls = 0;
    const probe = new GithubPushProbe({
      execGh: async (args) => {
        calls += 1;
        if (args[0] === 'auth') return okResult('Logged in to github.com account octo');
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });

    probe.setRepos([]);
    await probe.settled();
    const emptyReport = probe.current();
    expect(emptyReport?.repos).toEqual([]);
    const callsAfterEmpty = calls;
    probe.setRepos([]);
    expect(probe.current()).toBe(emptyReport);
    expect(calls).toBe(callsAfterEmpty);

    probe.setRepos(['octo/a', 'octo/b']);
    await probe.settled();
    const callsAfterPair = calls;
    probe.setRepos(['octo/a']);
    await probe.settled();
    expect(calls).toBe(callsAfterPair);
    expect(probe.current()?.repos.map((r) => r.repo)).toEqual(['octo/a']);

    probe.setRepos(['octo/c']);
    expect(probe.current()?.repos.map((r) => r.repo)).toEqual(['octo/c']);
    await probe.settled();
    expect(probe.current()?.repos.map((r) => [r.repo, r.state])).toEqual([['octo/c', 'write']]);
  });

  test('refresh returns change status, emits heartbeat freshness bump at 4m only with repos, and handles login changes on empty repos', async () => {
    let now = 8_000_000;
    let loggedIn = true;
    const onChange = vi.fn();
    const probe = new GithubPushProbe({
      now: () => now,
      onChange,
      execGh: async (args) => {
        if (args[0] === 'auth') {
          return loggedIn
            ? okResult('Logged in')
            : failResult({ code: 1, stderr: 'not logged in' });
        }
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });

    probe.setRepos([]);
    await probe.settled();
    expect(onChange).toHaveBeenCalledTimes(1);

    now += 4 * 60_000;
    expect(await probe.refresh()).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);

    loggedIn = false;
    expect(await probe.refresh()).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(await probe.refresh()).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);

    loggedIn = true;
    probe.setRepos(['octo/app']);
    await probe.settled();
    const changesAfterRepo = onChange.mock.calls.length;

    now += 60_000;
    expect(await probe.refresh()).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(changesAfterRepo);

    now += 3 * 60_000;
    expect(await probe.refresh()).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(changesAfterRepo + 1);
  });

  test('coalesces concurrent refresh calls into a follow-up pass', async () => {
    let releaseAuth: (() => void) | undefined;
    let authCalls = 0;
    const authProbe = new GithubPushProbe({
      execGh: async (args) => {
        if (args[1] === 'status') {
          authCalls += 1;
          if (authCalls === 1) {
            await new Promise<void>((resolve) => {
              releaseAuth = resolve;
            });
            return failResult({ code: 1, stderr: 'not logged in' });
          }
          return okResult('Logged in');
        }
        if (args[1] === 'token') return okResult('');
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });
    const first = authProbe.refresh();
    await vi.waitFor(() => expect(releaseAuth).toBeDefined());
    const queued = authProbe.refresh();
    releaseAuth?.();
    expect(await first).toBe(true);
    expect(await queued).toBe(true);
    expect(authCalls).toBe(2);
    expect(authProbe.current()?.login).toBe('ok');
  });

  test('aborts cleanly before start, after auth, and during repo probing', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let preCalls = 0;
    const p1 = new GithubPushProbe({
      signal: preAborted.signal,
      execGh: async () => {
        preCalls += 1;
        return okResult('Logged in');
      },
    });
    expect(await p1.refresh()).toBe(false);
    expect(preCalls).toBe(0);

    const afterAuth = new AbortController();
    let afterAuthGraphql = 0;
    const p2 = new GithubPushProbe({
      signal: afterAuth.signal,
      execGh: async (args) => {
        if (args[1] === 'status') {
          afterAuth.abort();
          return okResult('Logged in');
        }
        if (args[0] === 'auth') return okResult('');
        afterAuthGraphql += 1;
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });
    p2.setRepos(['octo/a']);
    await p2.settled();
    expect(afterAuthGraphql).toBe(0);
    expect(p2.current()).toBeUndefined();

    const afterAuthDirect = new AbortController();
    const p2Direct = new GithubPushProbe({
      signal: afterAuthDirect.signal,
      execGh: async (args) => {
        if (args[1] === 'status') {
          afterAuthDirect.abort();
          return okResult('Logged in');
        }
        return okResult('');
      },
    });
    expect(await p2Direct.refresh()).toBe(false);

    const duringRepo = new AbortController();
    let repoProbes = 0;
    const p3 = new GithubPushProbe({
      signal: duringRepo.signal,
      execGh: async (args) => {
        if (args[0] === 'auth') return okResult('Logged in');
        repoProbes += 1;
        duringRepo.abort();
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });
    p3.setRepos(['octo/1', 'octo/2', 'octo/3', 'octo/4', 'octo/5', 'octo/6']);
    await p3.settled();
    expect(repoProbes).toBeLessThan(6);
    expect(p3.current()).toBeUndefined();

    const duringRepoDirect = new AbortController();
    const p3Direct = new GithubPushProbe({
      signal: duringRepoDirect.signal,
      execGh: async (args) => {
        if (args[0] === 'auth') return okResult('Logged in');
        duringRepoDirect.abort();
        return okResult(JSON.stringify({ data: { repository: { viewerPermission: 'WRITE' } } }));
      },
    });
    p3Direct.setRepos(['octo/only']);
    expect(await p3Direct.refresh()).toBe(false);
  });
});
