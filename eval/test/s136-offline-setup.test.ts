import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProjectBodySchema } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { isolateDependencyDirs, linkDependencyDirs } from '../harness/snapshot.js';
import { prepareProjectRepo, scorerCommandEnv } from '../self-use/code-task.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WECHAT_FILE = resolve(THIS_DIR, '../self-use/wechat.ts');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('s136 offline setup hook & wechat local repo seeding', () => {
  it('prepareProjectRepo replaces online .agents/setup with an offline symlink hook and leaves worktrees clean', () => {
    const fakeRepoRoot = makeTempDir('s136-src-repo-');
    const preparedDest = join(makeTempDir('s136-dest-'), 'project');
    const worktreeDir = join(makeTempDir('s136-wt-'), 'task-1');

    mkdirSync(join(fakeRepoRoot, '.agents'), { recursive: true });
    mkdirSync(join(fakeRepoRoot, 'apps', 'server'), { recursive: true });
    mkdirSync(join(fakeRepoRoot, 'packages', 'core'), { recursive: true });
    mkdirSync(join(fakeRepoRoot, 'packages', 'no-deps'), { recursive: true });
    mkdirSync(join(fakeRepoRoot, 'eval'), { recursive: true });

    writeFileSync(join(fakeRepoRoot, '.gitignore'), 'node_modules/\n', 'utf8');
    writeFileSync(join(fakeRepoRoot, 'package.json'), '{"name":"fixture-root"}\n', 'utf8');
    writeFileSync(
      join(fakeRepoRoot, 'apps', 'server', 'package.json'),
      '{"name":"@fixture/server"}\n',
      'utf8',
    );
    writeFileSync(
      join(fakeRepoRoot, 'packages', 'core', 'package.json'),
      '{"name":"@fixture/core"}\n',
      'utf8',
    );
    writeFileSync(
      join(fakeRepoRoot, 'packages', 'no-deps', 'package.json'),
      '{"name":"@fixture/no-deps"}\n',
      'utf8',
    );
    writeFileSync(join(fakeRepoRoot, 'AGENTS.md'), '# internal instructions\n', 'utf8');
    writeFileSync(join(fakeRepoRoot, 'eval', 'leak.txt'), 'must be stripped\n', 'utf8');

    const onlineSetup = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'pnpm install --frozen-lockfile',
      'pnpm exec playwright install chromium',
      '',
    ].join('\n');
    const srcSetupPath = join(fakeRepoRoot, '.agents', 'setup');
    writeFileSync(srcSetupPath, onlineSetup, 'utf8');
    chmodSync(srcSetupPath, 0o755);

    runGit(fakeRepoRoot, ['init', '-q', '-b', 'main']);
    runGit(fakeRepoRoot, ['add', '-A']);
    runGit(fakeRepoRoot, [
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=test',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'parent',
    ]);
    const parentCommit = runGit(fakeRepoRoot, ['rev-parse', 'HEAD']);

    mkdirSync(join(fakeRepoRoot, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(fakeRepoRoot, 'node_modules', '.marker'), 'root-nm', 'utf8');
    mkdirSync(join(fakeRepoRoot, 'apps', 'server', 'node_modules'), { recursive: true });
    writeFileSync(
      join(fakeRepoRoot, 'apps', 'server', 'node_modules', '.marker'),
      'server-nm',
      'utf8',
    );
    mkdirSync(join(fakeRepoRoot, 'packages', 'core', 'node_modules'), { recursive: true });
    writeFileSync(
      join(fakeRepoRoot, 'packages', 'core', 'node_modules', '.marker'),
      'core-nm',
      'utf8',
    );
    mkdirSync(join(fakeRepoRoot, 'packages', 'future-only', 'node_modules'), { recursive: true });
    writeFileSync(
      join(fakeRepoRoot, 'packages', 'future-only', 'node_modules', '.marker'),
      'future-nm',
      'utf8',
    );

    const codeCase = { parentCommit } as unknown as Parameters<typeof prepareProjectRepo>[1];
    const baselineSha = prepareProjectRepo(fakeRepoRoot, codeCase, preparedDest);

    expect(existsSync(join(preparedDest, 'eval'))).toBe(false);
    expect(existsSync(join(preparedDest, 'AGENTS.md'))).toBe(false);

    const preparedSetupPath = join(preparedDest, '.agents', 'setup');
    expect(existsSync(preparedSetupPath)).toBe(true);
    expect(statSync(preparedSetupPath).mode & 0o111).not.toBe(0);

    const preparedSetupText = readFileSync(preparedSetupPath, 'utf8');
    expect(preparedSetupText).not.toContain('pnpm install');
    expect(preparedSetupText).not.toContain('playwright install');
    expect(runGit(preparedDest, ['status', '--porcelain'])).toBe('');

    runGit(preparedDest, [
      'worktree',
      'add',
      '-q',
      '-b',
      'cairn/task-test',
      worktreeDir,
      baselineSha,
    ]);

    const worktreeSetupPath = join(worktreeDir, '.agents', 'setup');
    execFileSync(worktreeSetupPath, [], {
      cwd: worktreeDir,
      env: { PATH: '/usr/bin:/bin', HOME: worktreeDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    execFileSync(worktreeSetupPath, [], {
      cwd: worktreeDir,
      env: { PATH: '/usr/bin:/bin', HOME: worktreeDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    expect(lstatSync(join(worktreeDir, 'node_modules')).isDirectory()).toBe(true);
    expect(lstatSync(join(worktreeDir, 'node_modules', '.marker')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(worktreeDir, 'node_modules', '.marker'), 'utf8')).toBe('root-nm');
    expect(lstatSync(join(worktreeDir, 'apps', 'server', 'node_modules')).isDirectory()).toBe(true);
    expect(
      lstatSync(join(worktreeDir, 'apps', 'server', 'node_modules', '.marker')).isSymbolicLink(),
    ).toBe(true);
    expect(
      readFileSync(join(worktreeDir, 'apps', 'server', 'node_modules', '.marker'), 'utf8'),
    ).toBe('server-nm');
    expect(lstatSync(join(worktreeDir, 'packages', 'core', 'node_modules')).isDirectory()).toBe(
      true,
    );
    expect(
      lstatSync(join(worktreeDir, 'packages', 'core', 'node_modules', '.marker')).isSymbolicLink(),
    ).toBe(true);
    expect(
      readFileSync(join(worktreeDir, 'packages', 'core', 'node_modules', '.marker'), 'utf8'),
    ).toBe('core-nm');
    expect(existsSync(join(worktreeDir, 'packages', 'no-deps', 'node_modules'))).toBe(false);
    expect(existsSync(join(worktreeDir, 'packages', 'future-only'))).toBe(false);

    expect(runGit(worktreeDir, ['status', '--porcelain'])).toBe('');
    expect(runGit(worktreeDir, ['diff', baselineSha])).toBe('');
  });

  it('wechat.ts seeds release-notes with repoKind === "local", localPath === projectDir, and db-scoped setImRuntime', () => {
    const wechatSrc = readFileSync(WECHAT_FILE, 'utf8');
    const sampleProjectDir = join(makeTempDir('s136-release-notes-'), 'release-notes');
    mkdirSync(sampleProjectDir, { recursive: true });

    expect(wechatSrc).toContain("repoKind: 'local'");
    expect(wechatSrc).not.toContain("kind: 'local'");

    const parsed = createProjectBodySchema.safeParse({
      name: 'release-notes',
      repoKind: 'local',
      localPath: sampleProjectDir,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.repoKind).toBe('local');
      expect(parsed.data.localPath).toBe(sampleProjectDir);
    }

    const runtimeCalls = [...wechatSrc.matchAll(/\bsetImRuntime\(([^)]*)\)/g)].map((m) =>
      (m[1] ?? '').trim(),
    );
    expect(runtimeCalls.length).toBeGreaterThanOrEqual(3);
    for (const args of runtimeCalls) {
      const parts = args.split(',').map((p) => p.trim());
      expect(parts).toHaveLength(2);
      expect(parts[1]).toBe('s.db');
    }
  });

  it('scorerCommandEnv disables pnpm v12 online verify-deps-before-run and corepack network fetches', () => {
    const env = scorerCommandEnv('/tmp/scorer-offline', {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/home/alice/cairn-eval/work/home',
    });
    expect(env.COREPACK_HOME).toBe('/home/alice/cairn-eval/work/home/.cache/node/corepack');
    expect(env.COREPACK_ENABLE_NETWORK).toBe('0');
    expect(env.pnpm_config_verify_deps_before_run).toBe('false');
    expect(env.TMPDIR).toBe('/tmp/scorer-offline');
  });

  it('linkDependencyDirs skips mutable Vite/Vitest cache dirs so read-only repoRoot never causes EROFS', () => {
    const srcRoot = makeTempDir('s136-ro-src-');
    const dstRoot = makeTempDir('s136-rw-dst-');
    mkdirSync(join(srcRoot, 'node_modules', '.vite-temp'), { recursive: true });
    mkdirSync(join(srcRoot, 'node_modules', '.vite'), { recursive: true });
    mkdirSync(join(srcRoot, 'node_modules', '.vitest-cache'), { recursive: true });
    mkdirSync(join(srcRoot, 'node_modules', 'vitest'), { recursive: true });
    linkDependencyDirs(srcRoot, dstRoot);
    expect(existsSync(join(dstRoot, 'node_modules', 'vitest'))).toBe(true);
    expect(existsSync(join(dstRoot, 'node_modules', '.vite-temp'))).toBe(false);
    expect(existsSync(join(dstRoot, 'node_modules', '.vite'))).toBe(false);
    expect(existsSync(join(dstRoot, 'node_modules', '.vitest-cache'))).toBe(false);
  });

  it('linkDependencyDirs backfills historical package.json deps from repoRoot node_modules/.pnpm', () => {
    const srcRoot = makeTempDir('s136-pnpm-src-');
    const dstRoot = makeTempDir('s136-pnpm-dst-');
    mkdirSync(join(srcRoot, 'apps', 'server', 'node_modules'), { recursive: true });
    mkdirSync(
      join(srcRoot, 'node_modules', '.pnpm', '@acme+moved@1.0.0', 'node_modules', '@acme', 'moved'),
      { recursive: true },
    );
    writeFileSync(
      join(
        srcRoot,
        'node_modules',
        '.pnpm',
        '@acme+moved@1.0.0',
        'node_modules',
        '@acme',
        'moved',
        'index.js',
      ),
      'export const ok = true;\n',
      'utf8',
    );
    mkdirSync(join(dstRoot, 'apps', 'server'), { recursive: true });
    writeFileSync(
      join(dstRoot, 'apps', 'server', 'package.json'),
      JSON.stringify({ name: '@fixture/server', dependencies: { '@acme/moved': '^1.0.0' } }),
      'utf8',
    );
    linkDependencyDirs(srcRoot, dstRoot);
    expect(
      existsSync(join(dstRoot, 'apps', 'server', 'node_modules', '@acme', 'moved', 'index.js')),
    ).toBe(true);
  });

  it('linkDependencyDirs and isolateDependencyDirs skip dangling symlinks and backfill from node_modules/.pnpm', () => {
    const srcRoot = makeTempDir('s136-dangling-src-');
    const dstRoot = makeTempDir('s136-dangling-dst-');
    const isoRoot = makeTempDir('s136-dangling-iso-');
    mkdirSync(join(srcRoot, 'apps', 'daemon', 'node_modules', '@acme'), { recursive: true });
    symlinkSync(
      '../../../../node_modules/.pnpm/@acme+pi-ai@1.5.0/node_modules/@acme/pi-ai',
      join(srcRoot, 'apps', 'daemon', 'node_modules', '@acme', 'pi-ai'),
    );
    mkdirSync(
      join(srcRoot, 'node_modules', '.pnpm', '@acme+pi-ai@1.9.1', 'node_modules', '@acme', 'pi-ai'),
      { recursive: true },
    );
    writeFileSync(
      join(
        srcRoot,
        'node_modules',
        '.pnpm',
        '@acme+pi-ai@1.9.1',
        'node_modules',
        '@acme',
        'pi-ai',
        'index.js',
      ),
      'export const ver = "1.9.1";\n',
      'utf8',
    );
    mkdirSync(join(dstRoot, 'apps', 'daemon'), { recursive: true });
    writeFileSync(
      join(dstRoot, 'apps', 'daemon', 'package.json'),
      JSON.stringify({ name: '@fixture/daemon', dependencies: { '@acme/pi-ai': '^1.9.1' } }),
      'utf8',
    );
    linkDependencyDirs(srcRoot, dstRoot);
    expect(
      existsSync(join(dstRoot, 'apps', 'daemon', 'node_modules', '@acme', 'pi-ai', 'index.js')),
    ).toBe(true);

    isolateDependencyDirs(srcRoot, isoRoot);
    let hasDangling = false;
    try {
      lstatSync(join(isoRoot, 'apps', 'daemon', 'node_modules', '@acme', 'pi-ai'));
      hasDangling = true;
    } catch {}
    expect(hasDangling).toBe(false);
  });
});
