import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { RETRY_PARKED_MARK } from '@cairn/shared';
import { GitPushHookError, isGitAuthFailure, isGitTransientNetFailure } from '@cairn/shared/git';
import { describe, expect, test, vi } from 'vitest';
import {
  GIT_NET_RETRY_DELAYS_MS,
  type GitFallbackReason,
  gitCredentialEnv,
  gitPrim,
  machineGitEnv,
  runGit,
  runGitOk,
  withGitCredentialFallback,
  withGitNetRetries,
} from '../src/workspace/git/index.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const CRED_HOST = 'http://127.0.0.1:1';
const CRED = { username: 'git', password: 'cairn_fresh_token_123', url: `${CRED_HOST}/repo.git` };
const CRED_FILL = `url=${CRED.url}\n\n`;
const CRED_CONTEXTS = [
  'http://127.0.0.1:1/repo',
  'http://127.0.0.1:1/repo.git',
  'https://127.0.0.1:1/repo',
  'https://127.0.0.1:1/repo.git',
];

function credentialEntries(env: NodeJS.ProcessEnv, from = 0): Array<[string, string]> {
  const count = Number(env.GIT_CONFIG_COUNT ?? '0');
  const entries: Array<[string, string]> = [];
  for (let i = from; i < count; i++) {
    entries.push([env[`GIT_CONFIG_KEY_${i}`] ?? '', env[`GIT_CONFIG_VALUE_${i}`] ?? '']);
  }
  return entries;
}

function expectScopedHelpers(env: NodeJS.ProcessEnv, contexts: readonly string[], from = 0): void {
  const entries = credentialEntries(env, from);
  expect(entries).toHaveLength(contexts.length * 2);
  contexts.forEach((context, index) => {
    const key = context === '' ? 'credential.helper' : `credential.${context}.helper`;
    const [resetKey, resetValue] = entries[index * 2] ?? [];
    const [helperKey, helperValue] = entries[index * 2 + 1] ?? [];
    expect(resetKey).toBe(key);
    expect(resetValue).toBe('');
    expect(helperKey).toBe(key);
    expect(helperValue).toContain('CAIRN_GIT_CRED_');
  });
}

const MEA_AUTH_FAILURE =
  'remote: Invalid username or token. Password authentication is not supported.\n' +
  "fatal: Authentication failed for 'https://github.com/xiechimon/cairn.git/'";

describe('gitCredentialEnv — per-step credential env injection (02 §8, nothing on disk)', () => {
  test('precondition: an empty helper value scoped to the bound repository resets the system/global helpers for that repository only', () => {
    const env = gitCredentialEnv(CRED, {});
    expect(env.GIT_CONFIG_COUNT).toBe(String(CRED_CONTEXTS.length * 2));
    expectScopedHelpers(env, CRED_CONTEXTS);
    expect(env.GIT_CONFIG_VALUE_1).toContain('CAIRN_GIT_CRED_PASSWORD');
    expect(env.CAIRN_GIT_CRED_USERNAME).toBe(CRED.username);
    expect(env.CAIRN_GIT_CRED_PASSWORD).toBe(CRED.password);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
  });

  test('the empty-value reset makes the inline credential beat global helpers (real git credential fill)', () => {
    const home = testTempDir('cairn-git-cred-');
    const staleHelper = join(home, 'stale-helper.sh');
    writeFileSync(staleHelper, '#!/bin/sh\necho username=git\necho password=STALE_REVOKED\n');
    chmodSync(staleHelper, 0o755);
    writeFileSync(join(home, '.gitconfig'), `[credential]\n\thelper = ${staleHelper}\n`);

    const res = spawnSync('git', ['credential', 'fill'], {
      input: CRED_FILL,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: '1',
        ...gitCredentialEnv(CRED),
      },
    });
    const out = res.stdout ?? '';
    expect(out).toContain(`password=${CRED.password}`);
    expect(out).not.toContain('STALE_REVOKED');
  });
});

const envWithoutGitConfig = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_CONFIG_')));

describe("gitCredentialEnv — appended after the parent environment's GIT_CONFIG_* (#1460)", () => {
  const PARENT: NodeJS.ProcessEnv = {
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'http.proxy',
    GIT_CONFIG_VALUE_0: 'http://127.0.0.1:3128',
    GIT_CONFIG_KEY_1: 'http.sslCAInfo',
    GIT_CONFIG_VALUE_1: '/etc/ssl/proxy-ca.crt',
    GIT_CONFIG_KEY_2: 'credential.helper',
    GIT_CONFIG_VALUE_2: 'store',
  };

  test("failure mode 1: parent's 3 entries kept verbatim, scoped resets and helpers start at 3", () => {
    const env = { ...PARENT, ...gitCredentialEnv(CRED, PARENT) };
    expect(env.GIT_CONFIG_COUNT).toBe(String(3 + CRED_CONTEXTS.length * 2));
    for (const i of [0, 1, 2]) {
      expect(env[`GIT_CONFIG_KEY_${i}`]).toBe(PARENT[`GIT_CONFIG_KEY_${i}`]);
      expect(env[`GIT_CONFIG_VALUE_${i}`]).toBe(PARENT[`GIT_CONFIG_VALUE_${i}`]);
    }
    expectScopedHelpers(env, CRED_CONTEXTS, 3);
    expect(env.GIT_CONFIG_VALUE_4).toContain('CAIRN_GIT_CRED_PASSWORD');
    expect(env.CAIRN_GIT_CRED_PASSWORD).toBe(CRED.password);
  });

  test.each([' 2', '+2'])('失败方式 1：git 也认的 COUNT 写法 %j → 同样接在后面', (count) => {
    const parent: NodeJS.ProcessEnv = {
      GIT_CONFIG_COUNT: count,
      GIT_CONFIG_KEY_0: 'http.proxy',
      GIT_CONFIG_VALUE_0: 'http://127.0.0.1:3128',
      GIT_CONFIG_KEY_1: 'http.sslCAInfo',
      GIT_CONFIG_VALUE_1: '/etc/ssl/proxy-ca.crt',
    };
    const env = { ...parent, ...gitCredentialEnv(CRED, parent) };
    expect(env.GIT_CONFIG_COUNT).toBe(String(2 + CRED_CONTEXTS.length * 2));
    expect(env.GIT_CONFIG_KEY_0).toBe('http.proxy');
    expect(env.GIT_CONFIG_KEY_1).toBe('http.sslCAInfo');
    expectScopedHelpers(env, CRED_CONTEXTS, 2);
    expect(env.GIT_CONFIG_VALUE_3).toContain('CAIRN_GIT_CRED_PASSWORD');
    expect(env.CAIRN_GIT_CRED_PASSWORD).toBe(CRED.password);
  });

  test('failure mode 2: parent has no GIT_CONFIG_* → scoped resets and helpers start at 0', () => {
    const env = gitCredentialEnv(CRED, { PATH: '/usr/bin', HOME: '/home/x' });
    expect(env.GIT_CONFIG_COUNT).toBe(String(CRED_CONTEXTS.length * 2));
    expectScopedHelpers(env, CRED_CONTEXTS);
    expect(env.CAIRN_GIT_CRED_PASSWORD).toBe(CRED.password);
    expect(Object.keys(env).filter((k) => k.startsWith('GIT_CONFIG_'))).toHaveLength(
      1 + CRED_CONTEXTS.length * 4,
    );
  });

  test.each<[string, NodeJS.ProcessEnv]>([
    ['非数字', { GIT_CONFIG_COUNT: 'abc' }],
    ['负数', { GIT_CONFIG_COUNT: '-1' }],
    ['尾随字符', { GIT_CONFIG_COUNT: '1x', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' }],
    ['缺 KEY', { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' }],
    ['缺 VALUE', { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b' }],
  ])('失败方式 3：父环境 COUNT %s → 退回从 0 写', (_label, parent) => {
    const env = { ...parent, ...gitCredentialEnv(CRED, parent) };
    expect(env.GIT_CONFIG_COUNT).toBe(String(CRED_CONTEXTS.length * 2));
    expectScopedHelpers(env, CRED_CONTEXTS);
    expect(env.GIT_CONFIG_VALUE_1).toContain('CAIRN_GIT_CRED_PASSWORD');
    expect(env.CAIRN_GIT_CRED_PASSWORD).toBe(CRED.password);
  });

  test("failure modes 1/4: real git — parent's keys still apply, parent's credential.helper is reset", () => {
    const home = testTempDir('cairn-git-cred-parent-');
    const staleHelper = join(home, 'stale-helper.sh');
    writeFileSync(staleHelper, '#!/bin/sh\necho username=git\necho password=STALE_REVOKED\n');
    chmodSync(staleHelper, 0o755);
    const parent: NodeJS.ProcessEnv = {
      ...envWithoutGitConfig(),
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'cairn.probe',
      GIT_CONFIG_VALUE_0: 'kept',
      GIT_CONFIG_KEY_1: 'credential.helper',
      GIT_CONFIG_VALUE_1: staleHelper,
    };
    const env = { ...parent, ...gitCredentialEnv(CRED, parent) };

    const probe = spawnSync('git', ['config', '--get', 'cairn.probe'], { encoding: 'utf8', env });
    expect(probe.stdout.trim()).toBe('kept');

    const fill = spawnSync('git', ['credential', 'fill'], {
      input: CRED_FILL,
      encoding: 'utf8',
      env,
    });
    expect(fill.stdout).toContain(`password=${CRED.password}`);
    expect(fill.stdout).not.toContain('STALE_REVOKED');
  });

  test('failure mode 5: runGit composition — the daemon’s own GIT_CONFIG_* does not reach git children', async () => {
    stubOutInheritedGitConfig();
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'cairn.probe');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'kept');
    try {
      const env = gitCredentialEnv(CRED);
      expect(env.GIT_CONFIG_COUNT).toBe(String(CRED_CONTEXTS.length * 2));
      await expect(runGitOk(['config', '--get', 'cairn.probe'], { env })).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

async function basicAuthRemote(): Promise<{ base: string; seen: string[]; close: () => void }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth === undefined) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="probe"' });
    } else {
      seen.push(Buffer.from(auth.replace(/^Basic /, ''), 'base64').toString('utf8'));
      res.writeHead(403);
    }
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, seen, close: () => server.close() };
}

function seededWorktree(originUrl: string): string {
  const dir = testTempDir('cairn-git-scope-');
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'seed');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'tag', '-a', 'v1', '-m', 'v1');
  git('remote', 'add', 'origin', originUrl);
  return dir;
}

describe('gitCredentialEnv — the helper answers only for the repository the credential was issued to (#1484, #8966)', () => {
  test.each([
    [
      'https://github.com/o/r.git',
      'https',
      'github.com',
      ['https://github.com/o/r', 'https://github.com/o/r.git'],
    ],
    [
      'https://github.com:443/o/r',
      'https',
      'github.com:443',
      ['https://github.com:443/o/r', 'https://github.com:443/o/r.git'],
    ],
    [
      'http://127.0.0.1:8787/git/team/r',
      'http',
      '127.0.0.1:8787',
      [
        'http://127.0.0.1:8787/git/team/r',
        'http://127.0.0.1:8787/git/team/r.git',
        'https://127.0.0.1:8787/git/team/r',
        'https://127.0.0.1:8787/git/team/r.git',
      ],
    ],
    [
      'https://x-access-token@GitHub.com/o/r.git',
      'https',
      'GitHub.com',
      ['https://GitHub.com/o/r', 'https://GitHub.com/o/r.git'],
    ],
    [
      'https://github.com/o/r.git/',
      'https',
      'github.com',
      ['https://github.com/o/r', 'https://github.com/o/r.git'],
    ],
    ['http://cairn_server:8787/git/t/r.git', 'http', 'cairn_server:8787', ['']],
    ['https://github.com', 'https', 'github.com', ['https://github.com']],
  ])(
    '失败方式 1：绑定 %s → protocol %s、host %s，只重置并接管这个仓库的 URL',
    (url, protocol, host, contexts) => {
      const env = gitCredentialEnv({ ...CRED, url }, {});
      expectScopedHelpers(env, contexts);
      expect(env.CAIRN_GIT_CRED_PROTOCOL).toBe(protocol);
      expect(env.CAIRN_GIT_CRED_HOST).toBe(host);
    },
  );

  test.each([
    '',
    '/srv/repos/r.git',
    'git@github.com:o/r.git',
    'file:///srv/r.git',
    'ssh://git@github.com/o/r',
  ])('失败方式 2：绑定 %j（不是 http(s)）→ 不写任何 credential 配置', (url) => {
    const env = gitCredentialEnv({ ...CRED, url }, {});
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(Object.keys(env).filter((k) => k.startsWith('GIT_CONFIG_'))).toEqual([]);
    expect(Object.keys(env).filter((k) => k.startsWith('CAIRN_GIT_CRED_'))).toEqual([]);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(JSON.stringify(env)).not.toContain(CRED.password);
  });

  test('#8966: real git — a cairn-workspace/cairn credential never answers for xiechimon/cairn-evidence; the machine helper does', () => {
    const home = testTempDir('cairn-git-cross-repo-');
    const machineHelper = join(home, 'machine-helper.sh');
    writeFileSync(
      machineHelper,
      '#!/bin/sh\necho username=owner\necho password=MACHINE_OWN_TOKEN\n',
    );
    chmodSync(machineHelper, 0o755);
    writeFileSync(
      join(home, '.gitconfig'),
      `[credential "https://github.com"]\n\thelper =\n\thelper = ${machineHelper}\n`,
    );
    const base: NodeJS.ProcessEnv = {
      ...envWithoutGitConfig(),
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const session = {
      username: 'x-access-token',
      password: 'ghs_single_repo_session_token',
      url: 'https://github.com/cairn-workspace/cairn.git',
    };
    const env = { ...base, ...gitCredentialEnv(session, base) };
    const fill = (url: string) =>
      spawnSync('git', ['credential', 'fill'], { input: `url=${url}\n\n`, encoding: 'utf8', env })
        .stdout;
    for (const url of [
      'https://github.com/cairn-workspace/cairn.git',
      'https://github.com/cairn-workspace/cairn',
      'https://github.com/cairn-workspace/cairn.git/info/refs',
    ]) {
      const out = fill(url);
      expect(out).toContain(`password=${session.password}`);
      expect(out).not.toContain('MACHINE_OWN_TOKEN');
    }
    for (const url of [
      'https://github.com/xiechimon/cairn-evidence.git',
      'https://github.com/xiechimon/cairn-evidence',
      'https://github.com/cairn-workspace/cairn-evidence.git',
      'https://github.com/cairn-workspace',
    ]) {
      const out = fill(url);
      expect(out).toContain('password=MACHINE_OWN_TOKEN');
      expect(out).not.toContain(session.password);
    }
  });

  test('failure modes 3/4: real git — bound host gets the token, other hosts do not, global helper for the same host is reset', () => {
    const home = testTempDir('cairn-git-scope-home-');
    const staleHelper = join(home, 'stale-helper.sh');
    writeFileSync(staleHelper, '#!/bin/sh\necho username=git\necho password=STALE_REVOKED\n');
    chmodSync(staleHelper, 0o755);
    writeFileSync(
      join(home, '.gitconfig'),
      `[credential "${CRED_HOST}"]\n\thelper = ${staleHelper}\n`,
    );
    const base: NodeJS.ProcessEnv = {
      ...envWithoutGitConfig(),
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const env = { ...base, ...gitCredentialEnv(CRED, base) };
    const fill = (url: string) =>
      spawnSync('git', ['credential', 'fill'], {
        input: `url=${url}\n\n`,
        encoding: 'utf8',
        env,
      }).stdout;

    const bound = fill(CRED.url);
    expect(bound).toContain(`password=${CRED.password}`);
    expect(bound).not.toContain('STALE_REVOKED');
    for (const url of [
      'http://127.0.0.1:2/repo.git',
      'http://127.0.0.1/repo.git',
      'http://example.invalid/repo.git',
      'http://127.0.0.1:1/other.git',
    ]) {
      expect(fill(url)).not.toContain(CRED.password);
    }
  });

  test('failure modes 1/3: real git — hostnames with _, original letter case, and ports match as usual, git itself takes the host from the URL', () => {
    const home = testTempDir('cairn-git-scope-url-');
    const base: NodeJS.ProcessEnv = {
      ...envWithoutGitConfig(),
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const fillUrl = (bound: string, requested: string) =>
      spawnSync('git', ['credential', 'fill'], {
        input: `url=${requested}\n\n`,
        encoding: 'utf8',
        env: { ...base, ...gitCredentialEnv({ ...CRED, url: bound }, base) },
      }).stdout;
    for (const url of [
      'http://cairn_server:8787/git/t/r.git',
      'https://GitHub.com/o/r.git',
      'https://github.com:8443/o/r.git',
    ]) {
      expect(fillUrl(url, url)).toContain(`password=${CRED.password}`);
    }
    expect(
      fillUrl('http://cairn_server:8787/git/t/r.git', 'http://other_server:8787/git/t/r.git'),
    ).not.toContain(CRED.password);
    expect(fillUrl('https://github.com:8443/o/r.git', 'https://github.com/o/r.git')).not.toContain(
      CRED.password,
    );
  });

  test("failure mode 7: http binding redirected to the same host's https still answered; https does not downgrade to http", () => {
    const home = testTempDir('cairn-git-scope-upgrade-');
    const base: NodeJS.ProcessEnv = {
      ...envWithoutGitConfig(),
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const fill = (bound: string, protocol: string) =>
      spawnSync('git', ['credential', 'fill'], {
        input: `url=${protocol}://cairn.internal/git/t/r.git\n\n`,
        encoding: 'utf8',
        env: { ...base, ...gitCredentialEnv({ ...CRED, url: bound }, base) },
      }).stdout;
    expect(fill('http://cairn.internal/git/t/r.git', 'https')).toContain(
      `password=${CRED.password}`,
    );
    expect(fill('https://cairn.internal/git/t/r.git', 'http')).not.toContain(CRED.password);
  });

  test.each([
    ['密码带换行', { password: 'a\nb' }],
    ['密码带回车', { password: 'a\rb' }],
    ['用户名带换行', { username: 'u\nhost=evil.example' }],
  ])('失败方式 8：%s（git 的凭证协议装不下）→ 明确报错，不交给 git', (_label, patch) => {
    expect(() => gitCredentialEnv({ ...CRED, ...patch }, {})).toThrow(/line break/);
  });

  test("failure mode 6: credential values never enter the helper's sh -c command line (run_command recorded by GIT_TRACE)", () => {
    const home = testTempDir('cairn-git-argv-');
    const trace = join(home, 'trace.log');
    const base: NodeJS.ProcessEnv = {
      ...envWithoutGitConfig(),
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TRACE: trace,
    };
    const out = spawnSync('git', ['credential', 'fill'], {
      input: CRED_FILL,
      encoding: 'utf8',
      env: { ...base, ...gitCredentialEnv(CRED, base) },
    }).stdout;
    expect(out).toContain(`password=${CRED.password}`);
    const log = readFileSync(trace, 'utf8');
    expect(log).toContain('run_command');
    expect(log).not.toContain(CRED.password);
  });

  test('failure mode 5: origin repointed to another host via set-url → push / fetch send no credential; the bound host still authenticates', async () => {
    const bound = await basicAuthRemote();
    const other = await basicAuthRemote();
    stubOutInheritedGitConfig();
    try {
      const cred = { ...CRED, url: `${bound.base}/real.git` };
      const dir = seededWorktree(cred.url);
      await expect(gitPrim.push(dir, 'main', cred)).rejects.toThrow();
      expect(bound.seen).toEqual([`${cred.username}:${cred.password}`]);
      spawnSync('git', ['remote', 'set-url', 'origin', `${other.base}/elsewhere.git`], {
        cwd: dir,
      });
      await expect(gitPrim.push(dir, 'main', cred)).rejects.toThrow();
      await expect(gitPrim.fetch(dir, cred)).rejects.toThrow();
      expect(other.seen).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      bound.close();
      other.close();
    }
  }, 30_000);

  test('failure mode 5: insteadOf rewrites the bound host to another host → no credential sent', async () => {
    const bound = await basicAuthRemote();
    const other = await basicAuthRemote();
    stubOutInheritedGitConfig();
    try {
      const cred = { ...CRED, url: `${bound.base}/real.git` };
      const dir = seededWorktree(cred.url);
      spawnSync('git', ['config', `url.${other.base}/.insteadOf`, `${bound.base}/`], { cwd: dir });
      await expect(gitPrim.push(dir, 'main', cred)).rejects.toThrow();
      expect(other.seen).toEqual([]);
      expect(bound.seen).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      bound.close();
      other.close();
    }
  }, 30_000);
});

describe('gitCredentialEnv — username and password in the helper are handed to git verbatim (#1485)', () => {
  const fillPassword = (cred: typeof CRED): { username?: string; password?: string } => {
    const home = testTempDir('cairn-git-quote-');
    const base: NodeJS.ProcessEnv = {
      ...envWithoutGitConfig(),
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const out = spawnSync('git', ['credential', 'fill'], {
      input: `url=${cred.url}\n\n`,
      encoding: 'utf8',
      env: { ...base, ...gitCredentialEnv(cred, base) },
    }).stdout;
    const field = (name: string) =>
      out
        .split('\n')
        .find((line) => line.startsWith(`${name}=`))
        ?.slice(name.length + 1);
    return { username: field('username'), password: field('password') };
  };

  test.each([
    'abc$(echo INJECTED)',
    'a`echo INJECTED`b',
    '$HOME',
    'a;echo INJECTED',
    "it's",
    'two  words',
    'back\\slash',
    '*',
    'a\\nb',
    'x\\cy',
    '\\0101',
  ])('密码 %j 原样返回', (password) => {
    expect(fillPassword({ ...CRED, password }).password).toBe(password);
  });

  test('username likewise returned verbatim', () => {
    expect(fillPassword({ ...CRED, username: "o'$(echo X)" }).username).toBe("o'$(echo X)");
  });

  test('$(touch …) inside the password is not executed', () => {
    const marker = join(testTempDir('cairn-git-quote-marker-'), 'ran');
    fillPassword({ ...CRED, password: `x$(touch ${marker})` });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("machineGitEnv — execution machine's local credential env (#1225 fallback path)", () => {
  test('only the TTY guard is set: no credential.helper reset, proxy variables untouched (ticket failure modes 3/4)', () => {
    const env = machineGitEnv();
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(Object.keys(env).some((k) => k.startsWith('GIT_CONFIG_'))).toBe(false);
    const proxyKeys = Object.keys(env).filter((k) => /_proxy$/i.test(k) || /^no_proxy$/i.test(k));
    expect(proxyKeys).toEqual([]);
    const integrationKeys = Object.keys(gitCredentialEnv(CRED)).filter(
      (k) => /_proxy$/i.test(k) || /^no_proxy$/i.test(k),
    );
    expect(integrationKeys).toEqual([]);
  });

  test('on the machine path global helpers answer normally (real git credential fill, mirror image of the reset tests)', () => {
    const home = testTempDir('cairn-git-machine-');
    const machineHelper = join(home, 'machine-helper.sh');
    writeFileSync(machineHelper, '#!/bin/sh\necho username=git\necho password=MACHINE_OWN_TOKEN\n');
    chmodSync(machineHelper, 0o755);
    writeFileSync(join(home, '.gitconfig'), `[credential]\n\thelper = ${machineHelper}\n`);

    const res = spawnSync('git', ['credential', 'fill'], {
      input: 'protocol=http\nhost=127.0.0.1:1\n\n',
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key),
          ),
        ),
        HOME: home,
        GIT_CONFIG_NOSYSTEM: '1',
        ...machineGitEnv(),
      },
    });
    expect(res.stdout ?? '').toContain('password=MACHINE_OWN_TOKEN');
  });
});

describe('isGitAuthFailure — auth-failure detection (fallback trigger)', () => {
  test('auth-failure original text → true (mea-observed original text / no credentials / 401 family)', () => {
    expect(isGitAuthFailure(MEA_AUTH_FAILURE)).toBe(true);
    expect(
      isGitAuthFailure(
        "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      ),
    ).toBe(true);
    expect(
      isGitAuthFailure('error: RPC failed; HTTP 401 curl 22 The requested URL returned error: 401'),
    ).toBe(true);
    expect(
      isGitAuthFailure('remote: HTTP Basic: Access denied\nfatal: Authentication failed'),
    ).toBe(true);
  });

  test('non-auth failure → false (no fallback: network/5xx/404/403/conflict/timeout)', () => {
    expect(
      isGitAuthFailure(
        'fatal: unable to access: Failed to connect to github.com port 443: Connection refused',
      ),
    ).toBe(false);
    expect(
      isGitAuthFailure('error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502'),
    ).toBe(false);
    expect(isGitAuthFailure('remote: Permission to o/r.git denied to user')).toBe(false);
    expect(isGitAuthFailure('fatal: repository not found')).toBe(false);
    expect(isGitAuthFailure('merge conflict against origin/main (aborted)')).toBe(false);
    expect(isGitAuthFailure('git fetch timed out after 480000ms')).toBe(false);
  });
});

describe('isGitTransientNetFailure — permanent failures short-circuit (#1786)', () => {
  test('transient shapes that main retried stay transient', () => {
    expect(isGitTransientNetFailure('fatal: the remote end hung up unexpectedly')).toBe(true);
    expect(isGitTransientNetFailure('fatal: early EOF')).toBe(true);
    expect(
      isGitTransientNetFailure(
        'error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502',
      ),
    ).toBe(true);
    expect(isGitTransientNetFailure('error: transfer closed with 3 bytes remaining to read')).toBe(
      true,
    );
  });

  test('a permanent 403 or TLS failure is not transient', () => {
    expect(
      isGitTransientNetFailure(
        "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
      ),
    ).toBe(false);
    expect(
      isGitTransientNetFailure(
        "fatal: unable to access 'https://github.com/o/r.git/': SSL certificate problem: unable to get local issuer certificate",
      ),
    ).toBe(false);
    expect(
      isGitTransientNetFailure(
        "fatal: unable to access 'https://x/': The requested URL returned error: 404",
      ),
    ).toBe(false);
  });

  test('a remote-side policy rejection is not transient', () => {
    const workflowsRejection = [
      'git push failed (exit 1): remote: error: refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission',
      'To https://github.com/o/r.git',
      ' ! [remote rejected] cairn/b1 -> cairn/b1 (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)',
      "error: failed to push some refs to 'https://github.com/o/r.git'",
    ].join('\n');
    expect(isGitTransientNetFailure(workflowsRejection)).toBe(false);
    expect(
      isGitTransientNetFailure(
        'git push failed (exit 1): ! [remote rejected] main -> main (pre-receive hook declined)',
      ),
    ).toBe(false);
  });
});

describe('isGitTransientNetFailure — retry only connection loss and timeouts (#1786)', () => {
  test('transient git network errors', () => {
    expect(isGitTransientNetFailure('Recv failure: Connection reset by peer')).toBe(true);
    expect(
      isGitTransientNetFailure(
        'fatal: unable to access: Failed to connect to github.com port 443: Connection refused',
      ),
    ).toBe(true);
    expect(isGitTransientNetFailure('git fetch timed out after 480000ms')).toBe(true);
    expect(
      isGitTransientNetFailure('git push failed (signal SIGTERM): Enumerating objects: 12, done.'),
    ).toBe(true);
    expect(isGitTransientNetFailure('git clone failed (signal SIGKILL): ')).toBe(true);
  });

  test('non-transient git errors', () => {
    expect(
      isGitTransientNetFailure(
        "fatal: unable to access 'https://x/': The requested URL returned error: 403",
      ),
    ).toBe(false);
    expect(
      isGitTransientNetFailure('fatal: SSL certificate problem: self signed certificate'),
    ).toBe(false);
  });
});

describe('withGitNetRetries — deterministic auth-failure short circuit (#1225: 401 retries never flip red)', () => {
  test('auth failures do not burn the retry budget (throw on first occurrence)', async () => {
    const op = vi.fn(async () => {
      throw new Error(MEA_AUTH_FAILURE);
    });
    await expect(withGitNetRetries(op)).rejects.toThrow('Invalid username or token');
    expect(op).toHaveBeenCalledTimes(1);
  });

  test('network failures still retry (existing semantics unchanged)', {
    timeout: 15_000,
  }, async () => {
    let calls = 0;
    const op = vi.fn(async () => {
      calls += 1;
      if (calls < 3) throw new Error('Connection refused');
    });
    await expect(withGitNetRetries(op)).resolves.toBeUndefined();
    expect(op).toHaveBeenCalledTimes(3);
  });

  test('the remote end hung up unexpectedly retries with the full budget', {
    timeout: 15_000,
  }, async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const pending = withGitNetRetries(async () => {
        calls += 1;
        if (calls < 3) throw new Error('fatal: the remote end hung up unexpectedly');
      });
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toBeUndefined();
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
    "fatal: unable to access 'https://github.com/o/r.git/': SSL certificate problem: unable to get local issuer certificate",
    "fatal: repository '/tmp/definitely-not-here/repo' does not exist",
    "fatal: '/tmp/definitely-not-here/repo' does not appear to be a git repository",
  ])('a permanent failure (%s) is not retried', async (message) => {
    const op = vi.fn(async () => {
      throw new Error(message);
    });
    await expect(withGitNetRetries(op)).rejects.toThrow();
    expect(op).toHaveBeenCalledTimes(1);
  });

  test('a push that fails twice with connection reset and then succeeds does not throw', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const pending = withGitNetRetries(async () => {
        calls += 1;
        if (calls < 3) throw new Error('Recv failure: Connection reset by peer');
      });
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toBeUndefined();
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a connection reset retries through 2s, 4s, 8s and 16s, and the fifth attempt can succeed', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const pending = withGitNetRetries(async () => {
        calls += 1;
        if (calls < 5) throw new Error('Recv failure: Connection reset by peer');
      });
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toBeUndefined();
      expect(calls).toBe(5);
      expect([...GIT_NET_RETRY_DELAYS_MS]).toEqual([2_000, 4_000, 8_000, 16_000]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a non-transient git error is not retried', async () => {
    const op = vi.fn(async () => {
      throw new Error(
        "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403",
      );
    });
    await expect(withGitNetRetries(op)).rejects.toThrow('error: 403');
    expect(op).toHaveBeenCalledTimes(1);
  });
});

describe('withGitCredentialFallback — credential order: integration first, machine fallback (#1225)', () => {
  function opStub(script: (cred: typeof CRED | null, call: number) => Promise<void> | void): {
    op: (cred: typeof CRED | null) => Promise<void>;
    calls: (typeof CRED | null)[];
  } {
    const calls: (typeof CRED | null)[] = [];
    return {
      op: async (cred) => {
        calls.push(cred);
        await script(cred, calls.length);
      },
      calls,
    };
  }

  test('integration succeeds → single call, provenance integration (behavior unchanged while integration works)', async () => {
    const { op, calls } = opStub(() => {});
    const source = await withGitCredentialFallback(op, CRED, {
      what: 'push',
      allowMachineFallback: true,
    });
    expect(source).toBe('integration');
    expect(calls).toEqual([CRED]);
  });

  test('integration auth failure → machine fallback succeeds, provenance machine, onFallback receives the git original text', async () => {
    const { op, calls } = opStub((cred) => {
      if (cred !== null) throw new Error(MEA_AUTH_FAILURE);
    });
    const reasons: GitFallbackReason[] = [];
    const source = await withGitCredentialFallback(op, CRED, {
      what: 'push',
      allowMachineFallback: true,
      onFallback: (r) => reasons.push(r),
    });
    expect(source).toBe('machine');
    expect(calls).toEqual([CRED, null]);
    expect(reasons).toEqual([MEA_AUTH_FAILURE]);
    expect(String(reasons[0])).not.toContain(CRED.password);
  });

  test('auth failure on both paths → combined error naming both paths (ticket failure mode 1: no silence)', async () => {
    const { op, calls } = opStub((cred) => {
      if (cred !== null) throw new Error(MEA_AUTH_FAILURE);
      throw new Error("fatal: could not read Username for 'https://github.com'");
    });
    const err = await withGitCredentialFallback(op, CRED, {
      what: 'push',
      allowMachineFallback: true,
    }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain('push');
    expect(String(err)).toContain('per-step token');
    expect(String(err)).toContain('Invalid username or token');
    expect(String(err)).toContain('machine credentials');
    expect(String(err)).toContain('could not read Username');
    expect(calls).toEqual([CRED, null]);
  });

  test('non-auth failure → original error rethrown, no fallback (network blips do not consume the credential order)', async () => {
    const { op, calls } = opStub(() => {
      throw new Error('Connection refused');
    });
    await expect(
      withGitCredentialFallback(op, CRED, { what: 'push', allowMachineFallback: true }),
    ).rejects.toThrow('Connection refused');
    expect(calls).toEqual([CRED]);
  });

  test('allowMachineFallback=false (hosted) → no fallback even on auth failure, single call (ticket failure mode 3)', async () => {
    const { op, calls } = opStub((cred) => {
      if (cred !== null) throw new Error(MEA_AUTH_FAILURE);
    });
    await expect(
      withGitCredentialFallback(op, CRED, { what: 'push', allowMachineFallback: false }),
    ).rejects.toThrow('Invalid username or token');
    expect(calls).toEqual([CRED]);
  });

  test('cred null (no per-step token) → straight to the machine path, single call', async () => {
    const { op, calls } = opStub(() => {});
    const source = await withGitCredentialFallback(op, null, {
      what: 'push',
      allowMachineFallback: true,
    });
    expect(source).toBe('machine');
    expect(calls).toEqual([null]);
  });
});

describe('runGit — signal termination is not success (#1329)', () => {
  const STDIN_BLOCKED = { timeoutMs: 200 };

  test('runGit keeps the null exit code (signal termination), does not map it to 0', async () => {
    const r = await runGit(['hash-object', '--stdin'], STDIN_BLOCKED);
    expect(r.code).toBeNull();
  });

  test('runGitOk throws on signal termination, the error wording names the signal', async () => {
    await expect(runGitOk(['hash-object', '--stdin'], STDIN_BLOCKED)).rejects.toThrow(
      'failed (signal SIGTERM, timed out after 200 ms)',
    );
  });
});

function gitOk(dir: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(res.stderr || res.stdout || `git ${args[0]} failed`);
  }
  return (res.stdout ?? '').trim();
}

function dirtyRepo(objectFormat?: 'sha256'): { dir: string; sha: string } {
  const dir = testTempDir('cairn-reset-hard-');
  const init = ['init', '-b', 'main'];
  if (objectFormat) init.push('--object-format=sha256');
  gitOk(dir, init);
  gitOk(dir, ['config', 'user.email', 't@example.com']);
  gitOk(dir, ['config', 'user.name', 't']);
  writeFileSync(join(dir, 'README.md'), 'seed\n');
  gitOk(dir, ['add', 'README.md']);
  gitOk(dir, ['commit', '-m', 'seed']);
  const sha = gitOk(dir, ['rev-parse', 'HEAD']);
  writeFileSync(join(dir, 'README.md'), 'corrupted\n');
  return { dir, sha };
}

describe('resetHard — git 2.43 rejects reset --end-of-options (#1316)', () => {
  test('tracked files restored to the target commit', async () => {
    const { dir, sha } = dirtyRepo();
    await gitPrim.resetHard(dir, sha);
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('seed\n');
    expect(gitOk(dir, ['rev-parse', 'HEAD'])).toBe(sha);
  });

  test('sha256 object ids also restored', async () => {
    const { dir, sha } = dirtyRepo('sha256');
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    await gitPrim.resetHard(dir, sha);
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('seed\n');
    expect(gitOk(dir, ['rev-parse', 'HEAD'])).toBe(sha);
  });

  test('an option-shaped revision does not change the worktree', async () => {
    const { dir } = dirtyRepo();
    await expect(gitPrim.resetHard(dir, '--soft')).rejects.toThrow();
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('corrupted\n');
  });

  test('a nonexistent revision does not change the worktree', async () => {
    const { dir } = dirtyRepo();
    await expect(gitPrim.resetHard(dir, 'does-not-exist')).rejects.toThrow();
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('corrupted\n');
  });
});

describe('#1829 local pre-push rejection', () => {
  test('real hook rejection is identified and preserves both output streams without retrying', async () => {
    const remote = testTempDir('cairn-hook-remote-');
    gitOk(remote, ['init', '--bare']);
    const dir = seededWorktree(remote);
    gitOk(dir, ['config', 'core.hooksPath', join(dir, '.git', 'hooks')]);
    const hook = join(dir, '.git', 'hooks', 'pre-push');
    const marker = join(dir, 'hook-calls');
    writeFileSync(
      hook,
      `#!/bin/sh\necho called >> '${marker}'\necho 'lint stdout'\necho 'lint stderr' >&2\nexit 1\n`,
    );
    chmodSync(hook, 0o755);
    const err = await withGitNetRetries(() => gitPrim.push(dir, 'main', null)).catch(
      (error: unknown) => error,
    );
    expect(err).toMatchObject({ name: 'GitPushHookError' });
    expect(String(err)).toContain('lint stdout');
    expect(String(err)).toContain('lint stderr');
    expect(readFileSync(marker, 'utf8')).toBe('called\n');
    expect(gitOk(remote, ['for-each-ref', '--format=%(refname)'])).toBe('');
  });
});

test('#1829 a hook rejection on the machine credential fallback retains its recovery type', async () => {
  const hookError = new GitPushHookError('lint failed');
  await expect(
    withGitCredentialFallback(
      async (cred) => {
        if (cred !== null) throw new Error(MEA_AUTH_FAILURE);
        throw hookError;
      },
      CRED,
      { what: 'push', allowMachineFallback: true },
    ),
  ).rejects.toBe(hookError);
});

function commitFile(dir: string, name: string, body: string): string {
  writeFileSync(join(dir, name), body);
  gitOk(dir, ['add', name]);
  gitOk(dir, ['commit', '-m', `add ${name}`]);
  return gitOk(dir, ['rev-parse', 'HEAD']);
}

function pushFixture(): { remote: string; upstream: string; dir: string } {
  const remote = join(testTempDir('cairn-contained-remote-'), 'repo.git');
  gitOk(testTempDir('daemon-cwd-'), ['init', '--bare', remote]);
  gitOk(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const source = testTempDir('cairn-contained-source-');
  gitOk(source, ['init', '-q', '-b', 'main']);
  gitOk(source, ['config', 'user.email', 't@example.com']);
  gitOk(source, ['config', 'user.name', 't']);
  commitFile(source, 'seed.txt', 'seed\n');
  gitOk(source, ['remote', 'add', 'origin', remote]);
  gitOk(source, ['push', 'origin', 'main']);
  commitFile(source, 'main-only.txt', 'main advances after the branch was cut\n');
  gitOk(source, ['push', 'origin', 'main']);
  const upstream = testTempDir('cairn-contained-upstream-');
  gitOk(testTempDir('daemon-cwd-'), ['clone', remote, upstream]);
  gitOk(upstream, ['config', 'user.email', 't@example.com']);
  gitOk(upstream, ['config', 'user.name', 't']);
  const dir = testTempDir('cairn-contained-work-');
  gitOk(testTempDir('daemon-cwd-'), ['clone', remote, dir]);
  gitOk(dir, ['config', 'user.email', 't@example.com']);
  gitOk(dir, ['config', 'user.name', 't']);
  gitOk(dir, ['checkout', '-B', 'work', 'HEAD~1']);
  return { remote, upstream, dir };
}

describe('#2006 a work-branch push already contained in the remote branch is not a failure', () => {
  test('failure mode 1: remote branch is local HEAD plus a merge of main (Update branch) -> push succeeds, one log line names both short SHAs', async () => {
    const { upstream, dir } = pushFixture();
    const sha = commitFile(dir, 'work.txt', 'work\n');
    gitOk(dir, ['push', 'origin', 'HEAD:refs/heads/work']);
    gitOk(upstream, ['fetch', 'origin', 'refs/heads/work']);
    gitOk(upstream, ['checkout', '--detach', sha]);
    gitOk(upstream, ['merge', '--no-ff', '-m', "Merge branch 'main' into work", 'origin/main']);
    gitOk(upstream, ['push', 'origin', 'HEAD:refs/heads/work']);
    const merged = gitOk(upstream, ['rev-parse', 'HEAD']);
    expect(merged).not.toBe(sha);
    const lines: string[] = [];

    await expect(
      gitPrim.push(dir, 'work', null, (a, b) => lines.push(`${a} ${b}`)),
    ).resolves.toBeUndefined();

    expect(gitOk(dir, ['rev-parse', 'HEAD'])).toBe(sha);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(sha.slice(0, 7));
    expect(lines[0]).toContain(merged.slice(0, 7));
  }, 30_000);

  test('failure mode 2: remote branch advanced by a commit that does not contain local HEAD -> local work is replayed on top and pushed', async () => {
    const { remote, upstream, dir } = pushFixture();
    commitFile(dir, 'work.txt', 'work\n');
    gitOk(upstream, ['checkout', '-B', 'work', 'origin/main']);
    const foreign = commitFile(upstream, 'foreign.txt', 'foreign\n');
    gitOk(upstream, ['push', 'origin', 'work']);
    commitFile(dir, 'later.txt', 'later\n');
    const lines: string[] = [];

    await expect(
      gitPrim.push(dir, 'work', null, (a, b) => lines.push(`${a} ${b}`)),
    ).resolves.toBeUndefined();

    const remoteTip = gitOk(remote, ['rev-parse', 'refs/heads/work']);
    expect(remoteTip).toBe(gitOk(dir, ['rev-parse', 'work']));
    expect(gitOk(dir, ['merge-base', '--is-ancestor', foreign, remoteTip])).toBe('');
    expect(gitOk(remote, ['rev-parse', '--verify', 'refs/heads/work:work.txt'])).toMatch(
      /^[0-9a-f]+$/,
    );
    expect(gitOk(remote, ['rev-parse', '--verify', 'refs/heads/work:later.txt'])).toMatch(
      /^[0-9a-f]+$/,
    );
    expect(lines).toEqual([]);
  }, 30_000);

  test('failure mode 3: a rejected pre-push hook never triggers the containment retry', async () => {
    const { dir } = pushFixture();
    commitFile(dir, 'work.txt', 'work\n');
    gitOk(dir, ['config', 'core.hooksPath', join(dir, '.git', 'hooks')]);
    const hook = join(dir, '.git', 'hooks', 'pre-push');
    const marker = join(dir, 'hook-calls');
    writeFileSync(hook, `#!/bin/sh\necho called >> '${marker}'\necho 'lint failed' >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    const lines: string[] = [];

    const err = await gitPrim
      .push(dir, 'work', null, (a, b) => lines.push(`${a} ${b}`))
      .catch((error: unknown) => error);

    expect(err).toMatchObject({ name: 'GitPushHookError' });
    expect(String(err)).toContain('lint failed');
    expect(readFileSync(marker, 'utf8')).toBe('called\n');
    expect(lines).toEqual([]);
  }, 30_000);
});

describe('#5378 a retried step that rewrote its branch still pushes without force', () => {
  test('a rewrite that is patch-identical to the published tip settles back onto it', async () => {
    const { remote, dir } = pushFixture();
    const published = commitFile(dir, 'work.txt', 'work\n');
    gitOk(dir, ['push', 'origin', 'work']);
    gitOk(dir, ['fetch', 'origin']);
    gitOk(dir, ['rebase', 'origin/main']);
    expect(gitOk(dir, ['rev-parse', 'work'])).not.toBe(published);

    await expect(gitPrim.push(dir, 'work', null)).resolves.toBeUndefined();

    expect(gitOk(dir, ['rev-parse', 'work'])).toBe(published);
    expect(gitOk(remote, ['rev-parse', 'refs/heads/work'])).toBe(published);
  }, 30_000);

  test('new work on top of the rewrite lands on top of the published tip', async () => {
    const { remote, dir } = pushFixture();
    const published = commitFile(dir, 'work.txt', 'work\n');
    gitOk(dir, ['push', 'origin', 'work']);
    gitOk(dir, ['fetch', 'origin']);
    gitOk(dir, ['rebase', 'origin/main']);
    commitFile(dir, 'retry.txt', 'retry work\n');

    await expect(gitPrim.push(dir, 'work', null)).resolves.toBeUndefined();

    const remoteTip = gitOk(remote, ['rev-parse', 'refs/heads/work']);
    expect(remoteTip).toBe(gitOk(dir, ['rev-parse', 'work']));
    expect(gitOk(dir, ['merge-base', '--is-ancestor', published, remoteTip])).toBe('');
    expect(gitOk(remote, ['rev-parse', '--verify', 'refs/heads/work:work.txt'])).toMatch(
      /^[0-9a-f]+$/,
    );
    expect(gitOk(remote, ['rev-parse', '--verify', 'refs/heads/work:retry.txt'])).toMatch(
      /^[0-9a-f]+$/,
    );
  }, 30_000);

  test('work that collides with the published content stops retries with the parked reason and the worktree rewinds', async () => {
    const { remote, dir } = pushFixture();
    commitFile(dir, 'shared.txt', 'published version\n');
    const published = gitOk(dir, ['rev-parse', 'work']);
    gitOk(dir, ['push', 'origin', 'work']);
    gitOk(dir, ['fetch', 'origin']);
    gitOk(dir, ['reset', '--hard', 'origin/main']);
    commitFile(dir, 'shared.txt', 'conflicting retry version\n');
    const retryHead = gitOk(dir, ['rev-parse', 'work']);

    const err = await gitPrim.push(dir, 'work', null).catch((error: unknown) => error);

    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toContain(RETRY_PARKED_MARK);
    expect(String(err)).toMatch(/non-fast-forward/);
    expect(gitOk(dir, ['rev-parse', 'work'])).toBe(retryHead);
    expect(gitOk(dir, ['status', '--porcelain'])).toBe('');
    expect(gitOk(remote, ['rev-parse', 'refs/heads/work'])).toBe(published);
  }, 30_000);
});

describe('#2047 containment binds to the attempted branch and fetched destination', () => {
  for (const mapping of ['missing', 'main-only']) {
    test(`a ${mapping} fetch mapping reconciles against the fetched tip and pushes, never the stale tracking ref`, async () => {
      const { remote, dir } = pushFixture();
      const local = commitFile(dir, 'work.txt', 'work\n');
      gitOk(dir, ['push', 'origin', 'work']);
      const foreign = gitOk(remote, ['rev-parse', 'refs/heads/main']);
      gitOk(remote, ['update-ref', 'refs/heads/work', foreign, local]);
      if (mapping === 'missing') gitOk(dir, ['config', '--unset-all', 'remote.origin.fetch']);
      else
        gitOk(dir, ['config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main']);
      expect(gitOk(dir, ['rev-parse', 'refs/remotes/origin/work'])).toBe(local);
      const notices: string[] = [];

      await expect(
        gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
      ).resolves.toBeUndefined();

      expect(notices).toEqual([]);
      const remoteTip = gitOk(remote, ['rev-parse', 'refs/heads/work']);
      expect(gitOk(dir, ['merge-base', '--is-ancestor', foreign, remoteTip])).toBe('');
      expect(gitOk(remote, ['rev-parse', '--verify', 'refs/heads/work:work.txt'])).toMatch(
        /^[0-9a-f]+$/,
      );
      expect(gitOk(dir, ['for-each-ref', '--format=%(refname)', 'refs/cairn/push-check/'])).toBe(
        '',
      );
    }, 30_000);
  }

  test('the requested branch is checked even when the current HEAD is a contained ancestor', async () => {
    const { remote, dir } = pushFixture();
    const local = commitFile(dir, 'work.txt', 'work\n');
    gitOk(dir, ['push', 'origin', 'work']);
    const foreign = gitOk(remote, ['rev-parse', 'refs/heads/main']);
    gitOk(remote, ['update-ref', 'refs/heads/work', foreign, local]);
    gitOk(dir, ['checkout', '--detach', 'origin/main']);
    const notices: string[] = [];

    await expect(
      gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
    ).rejects.toThrow(/non-fast-forward|fetch first/);

    expect(notices).toEqual([]);
    expect(gitOk(dir, ['rev-parse', 'refs/heads/work'])).toBe(local);
  }, 30_000);

  test('a successful hook that rewinds the source ref cannot change the attempted commit being certified', async () => {
    const { remote, dir } = pushFixture();
    const seed = gitOk(dir, ['rev-parse', 'HEAD']);
    const local = commitFile(dir, 'work.txt', 'work\n');
    gitOk(dir, ['push', 'origin', 'work']);
    const foreign = gitOk(remote, ['rev-parse', 'refs/heads/main']);
    gitOk(remote, ['update-ref', 'refs/heads/work', foreign, local]);
    gitOk(dir, ['config', 'core.hooksPath', join(dir, '.git', 'hooks')]);
    const hook = join(dir, '.git', 'hooks', 'pre-push');
    writeFileSync(hook, `#!/bin/sh\ngit update-ref refs/heads/work ${seed} ${local}\n`);
    chmodSync(hook, 0o755);
    const notices: string[] = [];

    await expect(
      gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
    ).rejects.toThrow(/non-fast-forward|fetch first/);

    expect(notices).toEqual([]);
    expect(gitOk(dir, ['rev-parse', 'refs/heads/work'])).toBe(seed);
    expect(gitOk(remote, ['rev-parse', 'refs/heads/work'])).toBe(foreign);
  }, 30_000);

  for (const destinations of [1, 2]) {
    test(`${destinations} distinct push destination configuration cannot be certified from the fetch destination`, async () => {
      const { remote, dir } = pushFixture();
      const local = commitFile(dir, 'work.txt', 'work\n');
      gitOk(dir, ['push', 'origin', 'work']);
      const pushRemote = join(testTempDir('cairn-push-destination-'), 'repo.git');
      gitOk(testTempDir('daemon-cwd-'), ['clone', '--bare', remote, pushRemote]);
      const foreign = gitOk(pushRemote, ['rev-parse', 'refs/heads/main']);
      gitOk(pushRemote, ['update-ref', 'refs/heads/work', foreign, local]);
      gitOk(dir, ['config', 'remote.origin.pushurl', pushRemote]);
      if (destinations === 2) gitOk(dir, ['config', '--add', 'remote.origin.pushurl', remote]);
      const notices: string[] = [];

      await expect(
        gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
      ).rejects.toThrow(/non-fast-forward|fetch first/);

      expect(notices).toEqual([]);
      expect(gitOk(pushRemote, ['rev-parse', 'refs/heads/work'])).toBe(foreign);
    }, 30_000);
  }

  test('a missing fetch mapping still accepts a real containing merge and reports its actual tip', async () => {
    const { upstream, dir } = pushFixture();
    const local = commitFile(dir, 'work.txt', 'work\n');
    gitOk(dir, ['push', 'origin', 'work']);
    gitOk(upstream, ['fetch', 'origin', 'refs/heads/work']);
    gitOk(upstream, ['checkout', '--detach', local]);
    gitOk(upstream, ['merge', '--no-ff', '-m', 'merge main into work', 'origin/main']);
    gitOk(upstream, ['push', 'origin', 'HEAD:refs/heads/work']);
    const actualTip = gitOk(upstream, ['rev-parse', 'HEAD']);
    gitOk(dir, ['config', '--unset-all', 'remote.origin.fetch']);
    const notices: string[] = [];

    await expect(
      gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
    ).resolves.toBeUndefined();

    expect(notices).toEqual([`${local} ${actualTip}`]);
    expect(gitOk(dir, ['for-each-ref', '--format=%(refname)', 'refs/cairn/push-check/'])).toBe('');
  }, 30_000);
});

test('#2047 a hook that repoints origin cannot redirect the containment proof', async () => {
  const { remote, dir } = pushFixture();
  const local = commitFile(dir, 'work.txt', 'work\n');
  gitOk(dir, ['push', 'origin', 'work']);
  const decoy = join(testTempDir('cairn-push-decoy-'), 'repo.git');
  gitOk(testTempDir('daemon-cwd-'), ['clone', '--bare', remote, decoy]);
  const foreign = gitOk(remote, ['rev-parse', 'refs/heads/main']);
  gitOk(remote, ['update-ref', 'refs/heads/work', foreign, local]);
  gitOk(dir, ['config', 'core.hooksPath', join(dir, '.git', 'hooks')]);
  const hook = join(dir, '.git', 'hooks', 'pre-push');
  writeFileSync(hook, `#!/bin/sh\ngit remote set-url origin '${decoy}'\n`);
  chmodSync(hook, 0o755);
  const notices: string[] = [];

  await expect(
    gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
  ).rejects.toThrow(/non-fast-forward|fetch first/);

  expect(notices).toEqual([]);
  expect(gitOk(remote, ['rev-parse', 'refs/heads/work'])).toBe(foreign);
}, 30_000);

test('#2047 branch-gated pre-push checks still receive the named branch ref', async () => {
  const { dir } = pushFixture();
  commitFile(dir, 'work.txt', 'work\n');
  gitOk(dir, ['config', 'core.hooksPath', join(dir, '.git', 'hooks')]);
  const hook = join(dir, '.git', 'hooks', 'pre-push');
  writeFileSync(
    hook,
    '#!/bin/sh\nwhile read local_ref local_oid remote_ref remote_oid; do\n  case "$local_ref" in refs/heads/work) echo branch-check-rejected >&2; exit 1;; esac\ndone\n',
  );
  chmodSync(hook, 0o755);

  await expect(gitPrim.push(dir, 'work', null)).rejects.toMatchObject({ name: 'GitPushHookError' });
}, 30_000);

test('#2047 a chained URL rewrite neither redirects the push to a decoy nor fakes containment', async () => {
  const { remote, dir } = pushFixture();
  const local = commitFile(dir, 'work.txt', 'work\n');
  gitOk(dir, ['push', 'origin', 'work']);
  const decoy = join(testTempDir('cairn-push-url-decoy-'), 'repo.git');
  gitOk(testTempDir('daemon-cwd-'), ['clone', '--bare', remote, decoy]);
  const foreign = gitOk(remote, ['rev-parse', 'refs/heads/main']);
  gitOk(remote, ['update-ref', 'refs/heads/work', foreign, local]);
  gitOk(dir, ['config', `url.${remote}.insteadOf`, 'cairn-proof-alias:']);
  gitOk(dir, ['config', `url.${decoy}.insteadOf`, remote]);
  gitOk(dir, ['remote', 'set-url', 'origin', 'cairn-proof-alias:']);
  expect(gitOk(dir, ['remote', 'get-url', 'origin'])).toBe(remote);
  const notices: string[] = [];

  await expect(
    gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
  ).resolves.toBeUndefined();

  const landed = gitOk(remote, ['rev-parse', 'refs/heads/work']);
  expect(landed).not.toBe(foreign);
  gitOk(remote, ['merge-base', '--is-ancestor', foreign, landed]);
  expect(gitOk(remote, ['show', 'refs/heads/work:work.txt'])).toBe('work');
  expect(gitOk(decoy, ['rev-parse', 'refs/heads/work'])).toBe(local);
  expect(notices).toEqual([]);
}, 30_000);

test('#2047 an ordinary URL alias still certifies the actual containing tip', async () => {
  const { upstream, remote, dir } = pushFixture();
  const local = commitFile(dir, 'work.txt', 'work\n');
  gitOk(dir, ['push', 'origin', 'work']);
  gitOk(upstream, ['fetch', 'origin', 'refs/heads/work']);
  gitOk(upstream, ['checkout', '--detach', local]);
  gitOk(upstream, ['merge', '--no-ff', '-m', 'merge main into work', 'origin/main']);
  gitOk(upstream, ['push', 'origin', 'HEAD:refs/heads/work']);
  const actualTip = gitOk(upstream, ['rev-parse', 'HEAD']);
  gitOk(dir, ['config', `url.${remote}.insteadOf`, 'cairn-proof-alias:']);
  gitOk(dir, ['remote', 'set-url', 'origin', 'cairn-proof-alias:']);
  const notices: string[] = [];

  await expect(
    gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
  ).resolves.toBeUndefined();

  expect(notices).toEqual([`${local} ${actualTip}`]);
}, 30_000);

test('#2047 multiple fetch URLs cannot select an unrelated last-configured proof destination', async () => {
  const { remote, dir } = pushFixture();
  const local = commitFile(dir, 'work.txt', 'work\n');
  gitOk(dir, ['push', 'origin', 'work']);
  const decoy = join(testTempDir('cairn-fetch-url-decoy-'), 'repo.git');
  gitOk(testTempDir('daemon-cwd-'), ['clone', '--bare', remote, decoy]);
  const foreign = gitOk(remote, ['rev-parse', 'refs/heads/main']);
  gitOk(remote, ['update-ref', 'refs/heads/work', foreign, local]);
  gitOk(dir, ['config', '--add', 'remote.origin.url', decoy]);
  gitOk(dir, ['config', 'remote.origin.pushurl', remote]);
  const notices: string[] = [];

  await expect(
    gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
  ).rejects.toThrow(/non-fast-forward|fetch first/);

  expect(notices).toEqual([]);
}, 30_000);

describe('#2047 configured push mappings cannot change the requested destination branch', () => {
  test('a divergent mapped branch cannot turn an unchanged requested branch into a containment notice', async () => {
    const { remote, dir } = pushFixture();
    const local = commitFile(dir, 'work.txt', 'work\n');
    gitOk(dir, ['push', 'origin', 'work']);
    const foreign = gitOk(remote, ['rev-parse', 'refs/heads/main']);
    gitOk(remote, ['update-ref', 'refs/heads/release', foreign]);
    gitOk(dir, ['config', 'remote.origin.push', 'refs/heads/work:refs/heads/release']);
    const notices: string[] = [];

    await expect(
      gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
    ).resolves.toBeUndefined();

    expect(notices).toEqual([]);
    expect(gitOk(remote, ['rev-parse', 'refs/heads/work'])).toBe(local);
    expect(gitOk(remote, ['rev-parse', 'refs/heads/release'])).toBe(foreign);
  }, 30_000);

  test('a writable mapped branch cannot hide the reconcile or take the push', async () => {
    const { remote, dir } = pushFixture();
    const seed = gitOk(dir, ['rev-parse', 'HEAD']);
    const local = commitFile(dir, 'work.txt', 'work\n');
    gitOk(dir, ['push', 'origin', 'work']);
    const foreign = gitOk(remote, ['rev-parse', 'refs/heads/main']);
    gitOk(remote, ['update-ref', 'refs/heads/work', foreign, local]);
    gitOk(remote, ['update-ref', 'refs/heads/release', seed]);
    gitOk(dir, ['config', 'remote.origin.push', 'refs/heads/work:refs/heads/release']);
    const notices: string[] = [];

    await expect(
      gitPrim.push(dir, 'work', null, (a, b) => notices.push(`${a} ${b}`)),
    ).resolves.toBeUndefined();

    expect(notices).toEqual([]);
    const remoteTip = gitOk(remote, ['rev-parse', 'refs/heads/work']);
    expect(gitOk(dir, ['merge-base', '--is-ancestor', foreign, remoteTip])).toBe('');
    expect(gitOk(remote, ['rev-parse', 'refs/heads/release'])).toBe(seed);
  }, 30_000);
});

function hookedRepo(hookBody: string): string {
  const dir = testTempDir('cairn-commit-hook-');
  gitOk(dir, ['init', '-q', '-b', 'main']);
  gitOk(dir, ['config', 'user.email', 't@example.com']);
  gitOk(dir, ['config', 'user.name', 't']);
  commitFile(dir, 'seed.txt', 'seed\n');
  const hook = join(dir, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, hookBody);
  chmodSync(hook, 0o755);
  writeFileSync(join(dir, 'work.txt'), 'agent work\n');
  gitOk(dir, ['add', 'work.txt']);
  return dir;
}

describe('commit failures carry the real signal, timeout and hook output (task stall S6)', () => {
  test('a commit whose hook outlives the budget reports the signal and the timeout, not (null)', async () => {
    const dir = hookedRepo('#!/bin/sh\necho checks passed\nexec sleep 30\n');
    const failure = await gitPrim.commit(dir, 'work', IDENTITY_FOR_HOOKS, 500).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    expect(failure).not.toBeNull();
    expect(failure).not.toContain('(null)');
    expect(failure).toContain('signal SIGTERM');
    expect(failure).toContain('timed out after 500 ms');
    expect(failure).toContain('checks passed');
  }, 20_000);

  test('a hook rejection reports the exit code and the hook stderr tail', async () => {
    const dir = hookedRepo(
      `#!/bin/sh\n${Array.from({ length: 80 }, (_, i) => `echo noise-${i} >&2`).join('\n')}\necho lint/style/useTemplate at fixtures.ts:12 >&2\nexit 1\n`,
    );
    const failure = await gitPrim.commit(dir, 'work', IDENTITY_FOR_HOOKS, 10_000).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    expect(failure).toMatch(/^git commit failed \(exit 1\): /);
    expect(failure).toContain('lint/style/useTemplate at fixtures.ts:12');
    expect(failure).not.toContain('noise-0\n');
    expect(failure).not.toContain('timed out');
  }, 20_000);

  test('runGitOk reports a timeout kill the same way', async () => {
    const dir = hookedRepo('#!/bin/sh\nexec sleep 30\n');
    await expect(runGitOk(['commit', '-m', 'work'], { cwd: dir, timeoutMs: 400 })).rejects.toThrow(
      /git commit failed \(signal SIGTERM, timed out after 400 ms\)/,
    );
  }, 20_000);
});

const IDENTITY_FOR_HOOKS = { name: 't', email: 't@example.com' };

describe('a timed-out git resolves even when a descendant escapes the kill and holds its pipes', () => {
  test.skipIf(process.platform !== 'linux')(
    'a hook child in its own session keeps stdout open, runGit still settles after the grace',
    async () => {
      const dir = hookedRepo('#!/bin/sh\necho checks passed\nsetsid sleep 12 &\nexec sleep 30\n');
      const started = Date.now();
      const result = await runGit(['commit', '-m', 'work'], { cwd: dir, timeoutMs: 400 });
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(result.timedOut).toBe(true);
      expect(result.code).toBeNull();
      expect(result.stdout + result.stderr).toContain('checks passed');
    },
    20_000,
  );
});
