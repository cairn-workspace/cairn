import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { oarWorkerSessionOptions } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { createDaemonLogger } from '../src/machine/log.js';
import {
  baseBranchGuardEnv,
  installBaseBranchGuardHooks,
} from '../src/workspace/base-branch-guard.js';
import { commitEnv, runGitOk } from '../src/workspace/git/index.js';
import {
  OarSessionGitCredential,
  openOarSessionGitCredential,
} from '../src/workspace/git-credential.js';
import { workspaceGitReceipt } from '../src/workspace/git-receipt/index.js';
import { WorkspaceManager } from '../src/workspace/index.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const execFileAsync = promisify(execFile);
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function pktLine(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const len = (payload.length + 4).toString(16).padStart(4, '0');
  return Buffer.concat([Buffer.from(len, 'utf8'), payload]);
}

function collectBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function runStatelessGitService(
  service: string,
  repoDir: string,
  args: readonly string[],
  input?: Buffer,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cmd = service.replace(/^git-/, '');
    const child = spawn('git', [cmd, ...args, repoDir]);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout));
      } else {
        reject(new Error(`${service} exited ${code}: ${Buffer.concat(stderr).toString('utf8')}`));
      }
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

async function startAuthGitHttpServer(bareRepoDir: string, validToken: () => string) {
  const seenPasswords: string[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const auth = req.headers.authorization;
    const expected = validToken();
    const unauthorized = () => {
      res.statusCode = 401;
      res.setHeader('www-authenticate', 'Basic realm="cairn-test"');
      res.end('Authentication required');
    };
    if (typeof auth !== 'string' || !auth.startsWith('Basic ')) {
      unauthorized();
      return;
    }
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    const user = sep >= 0 ? decoded.slice(0, sep) : '';
    const pass = sep >= 0 ? decoded.slice(sep + 1) : '';
    seenPasswords.push(pass);
    if (user !== 'x-access-token' || pass !== expected) {
      unauthorized();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/repo.git/info/refs') {
      const service = url.searchParams.get('service');
      if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
        res.statusCode = 400;
        res.end('unsupported service');
        return;
      }
      const advertised = await runStatelessGitService(service, bareRepoDir, [
        '--stateless-rpc',
        '--advertise-refs',
      ]);
      res.statusCode = 200;
      res.setHeader('content-type', `application/x-${service}-advertisement`);
      res.end(Buffer.concat([pktLine(`# service=${service}\n`), Buffer.from('0000'), advertised]));
      return;
    }

    if (
      req.method === 'POST' &&
      (url.pathname === '/repo.git/git-upload-pack' ||
        url.pathname === '/repo.git/git-receive-pack')
    ) {
      const service = url.pathname.endsWith('git-upload-pack')
        ? 'git-upload-pack'
        : 'git-receive-pack';
      const body = await collectBody(req);
      const output = await runStatelessGitService(service, bareRepoDir, ['--stateless-rpc'], body);
      res.statusCode = 200;
      res.setHeader('content-type', `application/x-${service}-result`);
      res.end(output);
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const addr = server.address() as AddressInfo;
  return {
    repoUrl: `http://127.0.0.1:${addr.port}/repo.git`,
    seenPasswords,
  };
}

describe('execution-plane OAR session git credential invariants and transport', () => {
  test('invariant: runner never resets workspace prepare to credentials:null and threads gitCredentialEnv through oar-git-receipt', () => {
    const runnerSrc = readFileSync(
      new URL('../src/engine/machine-oar-runner.ts', import.meta.url),
      'utf8',
    );
    const receiptSrc = readFileSync(
      new URL('../src/workspace/git-receipt/remote-git.ts', import.meta.url),
      'utf8',
    );
    expect(runnerSrc).toContain('openOarSessionGitCredential');
    expect(runnerSrc).toContain('credentials: openedGitCred?.current() ?? null');
    expect(runnerSrc).toContain('lifetimeSignal: options.signal');
    expect(runnerSrc).not.toMatch(/fetchOarWorkerCredential\(req, prepareSignal\)/);
    expect(runnerSrc).not.toMatch(/workspaces\.prepare\(\{[^}]*credentials:\s*null/);
    expect(receiptSrc).toContain('gitCredentialEnv');
    expect(receiptSrc).toContain('withGitCredentialFallback');
  });

  test('OarSessionGitCredential overrides poisoned host helpers while chaining baseBranchGuardEnv, refreshes 401 on HTTP push, and cleans up on dispose', async () => {
    stubOutInheritedGitConfig();
    const root = testTempDir('cairn-oar-git-cred-');
    const home = join(root, 'daemon-home');
    const bareOrigin = join(root, 'origin.git');
    const seed = join(root, 'seed');
    const workspacesRoot = join(root, 'workspaces');
    mkdirSync(home, { recursive: true });
    mkdirSync(bareOrigin, { recursive: true });

    await runGitOk(['init', '--bare', '-b', 'main'], { cwd: bareOrigin });
    await runGitOk(['clone', bareOrigin, seed]);
    writeFileSync(join(seed, 'README.md'), 'init\n');
    await runGitOk(['add', '-A'], { cwd: seed });
    await runGitOk(['commit', '-m', 'init'], {
      cwd: seed,
      env: commitEnv({ name: 'Seed', email: 'seed@cairn.local' }),
    });
    await runGitOk(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: seed });

    let serverExpected = 'token-initial-secret';
    const { repoUrl, seenPasswords } = await startAuthGitHttpServer(
      bareOrigin,
      () => serverExpected,
    );
    const repoHostUrl = new URL(repoUrl);
    const ghTargetUrl = `https://github.com/xiechimon/cairn.git`;

    const fetchedCalls: boolean[] = [];
    const opened = await openOarSessionGitCredential({
      home,
      sessionId: 'sess-git-cred-1',
      runEpoch: 2,
      fetchCredential: async (req) => {
        fetchedCalls.push(req.forceGitRefresh === true);
        if (req.forceGitRefresh) {
          return {
            env: {},
            git: {
              username: 'x-access-token',
              password: 'token-refreshed-secret',
              url: repoUrl,
              kind: 'unattributed',
            },
          };
        }
        return {
          env: {},
          git: {
            username: 'x-access-token',
            password: 'token-initial-secret',
            url: repoUrl,
            kind: 'unattributed',
          },
        };
      },
    });
    if (opened === null) throw new Error('expected opened credential');
    cleanups.push(() => opened.dispose());

    const wsManager = new WorkspaceManager({ logger: createDaemonLogger({ level: 'error' }) });
    const prepared = await wsManager.prepare({
      projectId: 'proj-http-1',
      conversationId: 'sess-git-cred-1',
      cloneUrl: repoUrl,
      repoKind: 'github',
      workspacesRoot,
      credentials: opened.current(),
      refresh: () => opened.refresh(),
      machineCredentialFallback: false,
      baseBranch: 'main',
      branch: 'cairn/task-sess-git-cred-1',
    });

    mkdirSync(join(prepared.cwd, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(prepared.cwd, '.github', 'workflows', 'ci.yml'), 'name: ci\n');

    serverExpected = 'token-refreshed-secret';

    const receipt = await workspaceGitReceipt({
      cwd: prepared.cwd,
      branch: prepared.branch,
      baseBranch: 'main',
      projectId: 'proj-http-1',
      sessionId: 'sess-git-cred-1',
      prompt: 'Update workflow via control-plane credential',
      commitIdentity: { name: 'Worker', email: 'worker@cairn.local' },
      workspaces: wsManager,
      credentials: opened.current(),
      refreshCredentials: () => opened.refresh(),
    });

    expect(receipt.pushed).toBe(true);
    expect(fetchedCalls).toEqual([false, true]);
    expect(seenPasswords).toContain('token-initial-secret');
    expect(seenPasswords).toContain('token-refreshed-secret');

    const remoteFiles = execFileSync(
      'git',
      ['ls-tree', '-r', '--name-only', `refs/heads/${prepared.branch}`],
      { cwd: bareOrigin, encoding: 'utf8' },
    );
    expect(remoteFiles).toContain('.github/workflows/ci.yml');

    installBaseBranchGuardHooks(home);
    const parentWithPoisonHelper: NodeJS.ProcessEnv = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '!f() { echo username=poison; echo password=poison; }; f',
    };
    const guardEnv = baseBranchGuardEnv({
      home,
      sessionId: 'sess-git-cred-1',
      parentEnv: parentWithPoisonHelper,
    });
    const combinedEnv = {
      ...parentWithPoisonHelper,
      ...guardEnv,
      ...opened.env({ ...parentWithPoisonHelper, ...guardEnv }),
    };

    expect(combinedEnv.CAIRN_GIT_CRED_PASSWORD).toBeUndefined();
    expect(combinedEnv.CAIRN_GIT_CRED_FILE).toBeDefined();
    expect(combinedEnv['cairn.baseGuardSession'] ?? combinedEnv.GIT_CONFIG_VALUE_3).toBe(
      'sess-git-cred-1',
    );

    const filled = execFileSync('git', ['credential', 'fill'], {
      cwd: prepared.cwd,
      env: { ...process.env, ...combinedEnv },
      input: `url=${repoHostUrl.href}\n\n`,
      encoding: 'utf8',
    });
    expect(filled).toContain('username=x-access-token');
    expect(filled).toContain('password=token-refreshed-secret');
    expect(filled).not.toContain('password=poison');

    const prevToken = process.env.CAIRN_TOKEN;
    const prevHome = process.env.CAIRN_HOME;
    process.env.CAIRN_TOKEN = 'daemon-secret';
    process.env.CAIRN_HOME = home;
    try {
      const runnerGuardEnv = baseBranchGuardEnv({
        home,
        sessionId: 'sess-git-cred-1',
        parentEnv: process.env,
      });
      const runnerGitEnv = opened.env({ ...process.env, ...runnerGuardEnv });
      const workerSessionOpts = oarWorkerSessionOptions(
        {
          cwd: prepared.cwd,
          runtime: 'claude',
          env: {
            ...commitEnv({ name: 'Worker', email: 'worker@cairn.local' }),
            ...runnerGuardEnv,
            ...runnerGitEnv,
            CAIRN_TASK_TITLE: 'Ship workflow fix',
          },
        },
        undefined,
      );
      const sanitizedChildEnv: Record<string, string | undefined> = { ...process.env };
      for (const [key, value] of Object.entries(workerSessionOpts.env ?? {})) {
        if (value === null) delete sanitizedChildEnv[key];
        else sanitizedChildEnv[key] = value;
      }
      expect(sanitizedChildEnv.CAIRN_TOKEN).toBeUndefined();
      expect(sanitizedChildEnv.CAIRN_HOME).toBeUndefined();
      expect(sanitizedChildEnv.CAIRN_TASK_TITLE).toBe('Ship workflow fix');
      expect(sanitizedChildEnv.CAIRN_GIT_CRED_FILE).toBeDefined();

      writeFileSync(join(prepared.cwd, '.github', 'workflows', 'release.yml'), 'name: release\n');
      await execFileAsync('git', ['add', '-A'], { cwd: prepared.cwd, env: sanitizedChildEnv });
      await execFileAsync('git', ['commit', '-m', 'ci: add release workflow'], {
        cwd: prepared.cwd,
        env: sanitizedChildEnv,
      });
      await execFileAsync('git', ['push', 'origin', `HEAD:refs/heads/${prepared.branch}`], {
        cwd: prepared.cwd,
        env: sanitizedChildEnv,
      });
      const updatedFiles = execFileSync(
        'git',
        ['ls-tree', '-r', '--name-only', `refs/heads/${prepared.branch}`],
        { cwd: bareOrigin, encoding: 'utf8' },
      );
      expect(updatedFiles).toContain('.github/workflows/release.yml');
    } finally {
      if (prevToken === undefined) delete process.env.CAIRN_TOKEN;
      else process.env.CAIRN_TOKEN = prevToken;
      if (prevHome === undefined) delete process.env.CAIRN_HOME;
      else process.env.CAIRN_HOME = prevHome;
    }

    const ghCred = new OarSessionGitCredential({
      dir: join(root, 'gh-session-dir'),
      credential: {
        username: 'x-access-token',
        password: 'ghu_https_token_secret',
        url: ghTargetUrl,
        kind: 'app',
        expiresAt: Date.now() + 3600_000,
      },
      fetchFresh: async () => ({
        username: 'x-access-token',
        password: 'ghu_https_token_secret',
        url: ghTargetUrl,
      }),
      machineGhSignedIn: false,
    });
    const ghEnv = ghCred.env();
    expect(ghEnv.GH_CONFIG_DIR).toBeDefined();
    const hostsPath = join(ghEnv.GH_CONFIG_DIR ?? '', 'hosts.yml');
    expect(existsSync(hostsPath)).toBe(true);
    expect(statSync(hostsPath).mode & 0o777).toBe(0o600);
    const hostsJson = JSON.parse(readFileSync(hostsPath, 'utf8')) as Record<
      string,
      { oauth_token?: string; users?: Record<string, { oauth_token?: string }> }
    >;
    expect(hostsJson['github.com']?.oauth_token).toBe('ghu_https_token_secret');
    expect(hostsJson['github.com']?.users?.['x-access-token']?.oauth_token).toBe(
      'ghu_https_token_secret',
    );

    const credDir = join(root, 'gh-session-dir');
    ghCred.dispose();
    expect(existsSync(credDir)).toBe(false);
    opened.dispose();
    expect(existsSync(join(home, 'oar', 'git-creds', 'sess-git-cred-1-2'))).toBe(false);
  });
});
