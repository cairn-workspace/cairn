import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDaemonLogger } from '../src/machine/log.js';
import {
  archiveWorktreeMetadata,
  copyWorktreeIncludes,
  linkSharedDirectories,
  matchesWorktreeIncludePattern,
  parseWorktreeInclude,
} from '../src/workspace/include.js';
import { WorkspaceManager } from '../src/workspace/index.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

describe('Area 1: .worktreeinclude, sharedDirectories, wait-for-setup & Safe Worktree GC', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('parses .worktreeinclude and copies matching untracked gitignored files without overwriting tracked files', () => {
    const sourceDir = makeTempDir('cairn-wt-src-');
    const targetDir = makeTempDir('cairn-wt-dst-');

    writeFileSync(
      join(sourceDir, '.worktreeinclude'),
      ['# local secrets', '.env', '.env.local', 'certs/*.pem', '!certs/skip.pem', ''].join('\n'),
    );
    writeFileSync(join(sourceDir, '.env'), 'SECRET=123\n');
    writeFileSync(join(sourceDir, '.env.local'), 'LOCAL=456\n');
    writeFileSync(join(sourceDir, 'tracked.txt'), 'from-source\n');
    mkdirSync(join(sourceDir, 'certs'), { recursive: true });
    writeFileSync(join(sourceDir, 'certs', 'dev.pem'), 'CERT-DATA\n');
    writeFileSync(join(sourceDir, 'certs', 'skip.pem'), 'SKIP-DATA\n');

    // Already tracked in targetDir -> must not be overwritten even if matched
    writeFileSync(join(targetDir, 'tracked.txt'), 'from-target\n');

    const patterns = parseWorktreeInclude(
      readFileSync(join(sourceDir, '.worktreeinclude'), 'utf8'),
    );
    expect(patterns).toEqual(['.env', '.env.local', 'certs/*.pem', '!certs/skip.pem']);
    expect(matchesWorktreeIncludePattern('certs/dev.pem', patterns)).toBe(true);
    expect(matchesWorktreeIncludePattern('certs/skip.pem', patterns)).toBe(false);
    expect(matchesWorktreeIncludePattern('', patterns)).toBe(false);
    expect(matchesWorktreeIncludePattern('./', patterns)).toBe(false);
    expect(matchesWorktreeIncludePattern('nested/deep/secret.json', ['**/secret.json'])).toBe(true);
    expect(matchesWorktreeIncludePattern('secret.json', ['**/secret.json'])).toBe(true);
    expect(matchesWorktreeIncludePattern('config/a/b.yaml', ['config/**'])).toBe(true);
    expect(matchesWorktreeIncludePattern('other/a/b.yaml', ['config/**'])).toBe(false);

    const copied = copyWorktreeIncludes({ sourceDir, targetDir });
    expect(copied.sort()).toEqual(['.env', '.env.local', 'certs/dev.pem']);
    expect(readFileSync(join(targetDir, '.env'), 'utf8')).toBe('SECRET=123\n');
    expect(readFileSync(join(targetDir, '.env.local'), 'utf8')).toBe('LOCAL=456\n');
    expect(readFileSync(join(targetDir, 'certs', 'dev.pem'), 'utf8')).toBe('CERT-DATA\n');
    expect(existsSync(join(targetDir, 'certs', 'skip.pem'))).toBe(false);
    expect(readFileSync(join(targetDir, 'tracked.txt'), 'utf8')).toBe('from-target\n');
  });

  it('symlinks valid sharedDirectories and rejects path traversal', () => {
    const sourceDir = makeTempDir('cairn-sd-src-');
    const targetDir = makeTempDir('cairn-sd-dst-');
    mkdirSync(join(sourceDir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(sourceDir, '.cache'), { recursive: true });

    mkdirSync(join(sourceDir, 'existing-dir'), { recursive: true });
    mkdirSync(join(targetDir, 'existing-dir'), { recursive: true });
    const linked = linkSharedDirectories({
      sourceDir,
      targetDir,
      directories: [
        'node_modules',
        '.cache',
        'existing-dir',
        'missing-dir',
        'bad\0dir',
        '../escape',
        '/abs/path',
        '.git',
      ],
    });
    expect(linked).toEqual(['node_modules', '.cache']);
    expect(lstatSync(join(targetDir, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(targetDir, 'node_modules'))).toBe(join(sourceDir, 'node_modules'));
    expect(lstatSync(join(targetDir, '.cache')).isSymbolicLink()).toBe(true);
  });

  it('rejects symlink escapes in sharedDirectories and path traversal in archiveWorktreeMetadata', () => {
    const parent = makeTempDir('cairn-sd-escape-');
    const sourceDir = join(parent, 'source');
    const targetDir = join(parent, 'target');
    const siblingSecretDir = join(parent, 'sibling-worktree');
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    mkdirSync(siblingSecretDir, { recursive: true });
    writeFileSync(join(siblingSecretDir, 'secret.txt'), 'TOP_SECRET\n');

    symlinkSync(siblingSecretDir, join(sourceDir, 'escaped-cache'), 'dir');
    mkdirSync(join(sourceDir, 'nested', 'real'), { recursive: true });
    symlinkSync(siblingSecretDir, join(targetDir, 'nested'), 'dir');

    const linked = linkSharedDirectories({
      sourceDir,
      targetDir,
      directories: ['escaped-cache', 'nested/real'],
    });
    expect(linked).toEqual([]);
    expect(existsSync(join(targetDir, 'escaped-cache'))).toBe(false);
    expect(existsSync(join(siblingSecretDir, 'real'))).toBe(false);

    for (const badId of ['', '.', '..', '../escaped-archive', 'sub/id', 'sub\\id', 'bad\0id']) {
      expect(() =>
        archiveWorktreeMetadata({
          workspacesRoot: parent,
          conversationId: badId,
          branch: null,
          baseRepoDir: null,
          lastActivityMs: Date.now(),
          reason: 'orphan',
        }),
      ).toThrow(/invalid conversationId/i);
    }
    expect(existsSync(join(parent, 'escaped-archive.json'))).toBe(false);
  });

  it('prepares a real git worktree with .worktreeinclude, sharedDirectories, and safe GC archiving', async () => {
    const root = makeTempDir('cairn-wt-e2e-');
    const remoteRepo = join(root, 'remote.git');
    const localRepo = join(root, 'local-repo');
    const workspacesRoot = join(root, 'workspaces');
    mkdirSync(remoteRepo, { recursive: true });
    mkdirSync(localRepo, { recursive: true });
    mkdirSync(workspacesRoot, { recursive: true });

    git(remoteRepo, ['init', '--bare', '-b', 'main']);
    git(localRepo, ['init', '-b', 'main']);
    writeFileSync(join(localRepo, 'README.md'), '# hello\n');
    writeFileSync(join(localRepo, '.gitignore'), '.env\nnode_modules\n');
    writeFileSync(join(localRepo, '.worktreeinclude'), '.env\n');
    git(localRepo, ['add', '.gitignore', 'README.md', '.worktreeinclude']);
    git(localRepo, ['commit', '-m', 'init']);
    git(localRepo, ['remote', 'add', 'origin', remoteRepo]);
    git(localRepo, ['push', '-u', 'origin', 'main']);

    // Local untracked gitignored .env and shared cache
    writeFileSync(join(localRepo, '.env'), 'API_MODE=local\n');
    mkdirSync(join(localRepo, 'node_modules'), { recursive: true });

    const manager = new WorkspaceManager({
      logger: createDaemonLogger({ level: 'info' }),
    });

    const convClean = '11111111-1111-4111-8111-111111111111';
    const convDirty = '22222222-2222-4222-8222-222222222222';
    const convUnpushed = '33333333-3333-4333-8333-333333333333';

    const prepClean = await manager.prepare({
      projectId: 'proj-1',
      conversationId: convClean,
      cloneUrl: localRepo,
      repoKind: 'local',
      workspacesRoot,
      credentials: null,
      sharedDirectories: ['node_modules'],
      waitForSetup: false,
    });
    await prepClean.setupPending;
    expect(prepClean.copiedIncludeFiles).toContain('.env');
    expect(prepClean.linkedSharedDirectories).toContain('node_modules');
    expect(readFileSync(join(prepClean.cwd, '.env'), 'utf8')).toBe('API_MODE=local\n');
    expect(lstatSync(join(prepClean.cwd, 'node_modules')).isSymbolicLink()).toBe(true);

    // Prepare dirty & unpushed worktrees
    const prepDirty = await manager.prepare({
      projectId: 'proj-1',
      conversationId: convDirty,
      cloneUrl: localRepo,
      repoKind: 'local',
      workspacesRoot,
      credentials: null,
    });
    writeFileSync(join(prepDirty.cwd, 'dirty.txt'), 'uncommitted\n');

    const prepUnpushed = await manager.prepare({
      projectId: 'proj-1',
      conversationId: convUnpushed,
      cloneUrl: localRepo,
      repoKind: 'local',
      workspacesRoot,
      credentials: null,
    });
    writeFileSync(join(prepUnpushed.cwd, 'committed.txt'), 'unpushed\n');
    git(prepUnpushed.cwd, ['add', 'committed.txt']);
    git(prepUnpushed.cwd, ['commit', '-m', 'unpushed commit']);

    // Run orphan GC far in the future -> only convClean should be removed, with metadata archived!
    const removed = await manager.cleanupOrphans({
      workspacesRoot,
      ttlMs: 1_000,
      now: Date.now() + 10_000_000,
      activeConversationIds: [],
      archiveMetadata: {
        [convClean]: { threadTitle: 'Clean feature', prNumber: 42 },
      },
    });
    expect(removed).toEqual([convClean]);
    expect(existsSync(prepClean.cwd)).toBe(false);
    expect(existsSync(prepDirty.cwd)).toBe(true);
    expect(existsSync(prepUnpushed.cwd)).toBe(true);

    const archiveFile = join(workspacesRoot, '.archived', `${convClean}.json`);
    expect(existsSync(archiveFile)).toBe(true);
    const archived = JSON.parse(readFileSync(archiveFile, 'utf8'));
    expect(archived.conversationId).toBe(convClean);
    expect(archived.reason).toBe('orphan');
    expect(archived.metadata).toEqual({ threadTitle: 'Clean feature', prNumber: 42 });

    // Direct archive helper smoke
    const directArchive = archiveWorktreeMetadata({
      workspacesRoot,
      conversationId: 'extra-id',
      branch: 'cairn/extra',
      baseRepoDir: localRepo,
      lastActivityMs: 1000,
      reason: 'reclaim',
    });
    expect(existsSync(directArchive)).toBe(true);
  });
});
