import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BoundGitCredentials } from '@cairn/shared';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { gitPrim, runGit, withGitCredentialFallback } from '../src/workspace/git/index.js';
import { WorkspaceManager } from '../src/workspace/index.js';
import { fakeLogger } from './fake-logger.js';
import { testTempDir } from './test-temp-dir.js';

const disposables: string[] = [];
afterAll(() => {
  for (const dir of disposables) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('daemon GitHub connection token precedence and refresh on every machine', () => {
  test('withGitCredentialFallback refreshes an unattributed Cairn GitHub token before falling back to machine credentials', async () => {
    const stale: BoundGitCredentials = {
      username: 'x-access-token',
      password: 'ghu_stale_git',
      url: 'https://github.com/xiechimon/offer.git',
      kind: 'unattributed',
    };
    const seen: (string | null)[] = [];
    const refresh = vi.fn(async () => {
      Object.assign(stale, { password: 'ghu_rotated_git' });
      return stale;
    });
    const source = await withGitCredentialFallback(
      async (cred) => {
        seen.push(cred?.password ?? null);
        if (cred?.password === 'ghu_stale_git') {
          throw new Error(
            "fatal: Authentication failed for 'https://github.com/xiechimon/offer.git/'",
          );
        }
      },
      stale,
      { what: 'clone', allowMachineFallback: true, refresh },
    );
    expect(source).toBe('integration');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['ghu_stale_git', 'ghu_rotated_git']);
  });

  test('withGitCredentialFallback blocks mid-step unattributed to app upgrade and machine fallback', async () => {
    const stale: BoundGitCredentials = {
      username: 'x-access-token',
      password: 'ghu_stale_git',
      url: 'https://github.com/xiechimon/offer.git',
      kind: 'unattributed',
    };
    const seen: (string | null)[] = [];
    await expect(
      withGitCredentialFallback(
        async (cred) => {
          seen.push(cred?.password ?? null);
          throw new Error(
            "fatal: Authentication failed for 'https://github.com/xiechimon/offer.git/'",
          );
        },
        stale,
        {
          what: 'clone',
          allowMachineFallback: true,
          refresh: async () => ({
            ...stale,
            kind: 'app',
            password: 'ghs_upgraded_app_token',
          }),
        },
      ),
    ).rejects.toThrow(/Authentication failed/);
    expect(seen).toEqual(['ghu_stale_git']);
  });

  test('WorkspaceManager.prepare refreshes an expired Cairn GitHub connection token during clone without host git credentials', async () => {
    const root = testTempDir('cairn-ws-refresh-root-');
    const originDir = join(testTempDir('cairn-ws-refresh-origin-'), 'repo.git');
    const seedDir = join(testTempDir('cairn-ws-refresh-seed-'), 'seed');
    disposables.push(root, originDir, seedDir);

    await runGit(['init', '--bare', originDir]);
    await runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: originDir });
    await runGit(['clone', originDir, seedDir]);
    writeFileSync(join(seedDir, 'README.md'), '# Offer\n');
    await runGit(['checkout', '-B', 'main'], { cwd: seedDir });
    await runGit(['add', 'README.md'], { cwd: seedDir });
    await runGit(
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'seed'],
      { cwd: seedDir },
    );
    await runGit(['push', 'origin', 'main'], { cwd: seedDir });

    const cred: BoundGitCredentials = {
      username: 'x-access-token',
      password: 'ghu_stale_clone',
      url: originDir,
      kind: 'unattributed',
    };
    const seenPasswords: (string | null)[] = [];
    const realClone = gitPrim.clone;
    vi.spyOn(gitPrim, 'clone').mockImplementation(((
      url: string,
      dir: string,
      c: BoundGitCredentials | null,
    ) => {
      seenPasswords.push(c?.password ?? null);
      if (c === null) {
        return Promise.reject(new Error("fatal: could not read Username for 'https://github.com'"));
      }
      if (c.password === 'ghu_stale_clone') {
        return Promise.reject(new Error("fatal: Authentication failed for 'https://github.com/'"));
      }
      return realClone(url, dir, c);
    }) as typeof gitPrim.clone);

    const ws = new WorkspaceManager({ logger: fakeLogger() });
    const prepared = await ws.prepare({
      projectId: 'proj-offer',
      conversationId: '01a0b86f-04f9-72a8-bba4-75c5cfd6598f',
      cloneUrl: originDir,
      repoKind: 'github',
      workspacesRoot: root,
      credentials: cred,
      machineCredentialFallback: true,
      refresh: async () => {
        Object.assign(cred, { password: 'ghu_fresh_clone' });
        return cred;
      },
    });
    expect(prepared.credentialSource).toBe('integration');
    expect(seenPasswords).toEqual(['ghu_stale_clone', 'ghu_fresh_clone']);
  }, 30_000);
});
