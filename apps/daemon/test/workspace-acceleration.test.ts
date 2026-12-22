import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { commitEnv, runGit } from '../src/git.js';
import type { DaemonLogger } from '../src/log.js';
import { WorkspaceManager } from '../src/workspace.js';
import {
  type DepExecResult,
  hydrateWorktreeDeps,
  selectDepHydrationStrategy,
} from '../src/workspace-deps-template.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };

function fakeLogger(): DaemonLogger & { lines: string[] } {
  const lines: string[] = [];
  const push = (msg: string) => lines.push(msg);
  const prefixed = (prefix: string, msg: string) => push(`[${prefix}] ${msg}`);
  return {
    lines,
    raw: push,
    prefixed,
    supervisor: (m) => prefixed('supervisor', m),
    machine: (m) => prefixed('machine', m),
    step: (m) => prefixed('step', m),
    workspace: (m) => prefixed('workspace', m),
    recover: (m) => prefixed('recover', m),
    wake: (m) => prefixed('wake', m),
    mcp: (m) => prefixed('mcp', m),
    skills: (m) => prefixed('skills', m),
    gate: (m) => prefixed('gate', m),
    trust: (m) => prefixed('trust', m),
  };
}

let root: string;
let originDir: string;
let seedDir: string;
let ws: WorkspaceManager;

const PROJECT_ID = 'proj-accel-1';
const CONV_A = '01a0b86f-04f9-72a8-bba4-75c5cfd6598f';

async function seedOrigin(): Promise<void> {
  await runGit(['init', '--bare', originDir]);
  await runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: originDir });
  await runGit(['clone', originDir, seedDir]);
  writeFileSync(join(seedDir, 'README.md'), '# seed\n');
  await runGit(['checkout', '-B', 'main'], { cwd: seedDir });
  await runGit(['add', '-A'], { cwd: seedDir });
  await runGit(['commit', '-m', 'seed'], { cwd: seedDir, env: commitEnv(IDENTITY) });
  await runGit(['push', 'origin', 'main'], { cwd: seedDir });
}

beforeEach(async () => {
  stubOutInheritedGitConfig();
  root = testTempDir('cairn-ws-accel-');
  originDir = join(testTempDir('cairn-ws-accel-origin-'), 'repo.git');
  seedDir = join(testTempDir('cairn-ws-accel-seed-'), 'repo');
  ws = new WorkspaceManager({ logger: fakeLogger() });
  await seedOrigin();
});

describe('bare base repository clone and cached project reporting', () => {
  test('clones base repository as bare without a duplicate working tree and supports worktree lifecycle', async () => {
    const prepared = await ws.prepare({
      projectId: PROJECT_ID,
      conversationId: CONV_A,
      cloneUrl: originDir,
      workspacesRoot: root,
      credentials: null,
    });

    expect(existsSync(join(prepared.baseRepoDir, 'HEAD'))).toBe(true);
    expect(existsSync(join(prepared.baseRepoDir, '.git'))).toBe(false);
    expect(existsSync(join(prepared.baseRepoDir, 'README.md'))).toBe(false);
    expect(existsSync(join(prepared.cwd, 'README.md'))).toBe(true);
    expect(ws.listCachedProjectIds(root)).toEqual([PROJECT_ID]);

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
    });
    expect(removed).toEqual([CONV_A]);
    expect(existsSync(prepared.cwd)).toBe(false);
  }, 30_000);
});

describe('OS-native CoW dependency template hydration', () => {
  test('selects macOS APFS cp -cR on darwin', async () => {
    const templateDir = join(root, PROJECT_ID, 'deps-template');
    const targetDir = join(root, CONV_A);
    mkdirSync(join(templateDir, 'node_modules'), { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const calls: Array<{ cmd: string; args: string[] }> = [];

    expect(selectDepHydrationStrategy('darwin')).toBe('apfs-clone');
    const result = await hydrateWorktreeDeps({
      workspacesRoot: root,
      projectId: PROJECT_ID,
      worktreeDir: targetDir,
      platform: 'darwin',
      execCommand: async (cmd, args): Promise<DepExecResult> => {
        calls.push({ cmd, args });
        mkdirSync(join(targetDir, 'node_modules'), { recursive: true });
        return { ok: true, code: 0, stderr: '' };
      },
    });

    expect(result.hydrated).toBe(true);
    expect(result.strategy).toBe('apfs-clone');
    expect(calls[0]?.cmd).toBe('cp');
    expect(calls[0]?.args.slice(0, 2)).toEqual(['-cR', join(templateDir, 'node_modules')]);
  });

  test('uses Linux reflink on XFS/Btrfs and falls back to pnpm hard links on ext4', async () => {
    const templateDir = join(root, PROJECT_ID, 'deps-template');
    const reflinkTarget = join(root, 'wt-reflink');
    const ext4Target = join(root, 'wt-ext4');
    mkdirSync(join(templateDir, 'node_modules'), { recursive: true });
    mkdirSync(reflinkTarget, { recursive: true });
    mkdirSync(ext4Target, { recursive: true });
    writeFileSync(join(reflinkTarget, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(ext4Target, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(ext4Target, 'package.json'), '{}\n');

    const reflinkCalls: Array<{ cmd: string; args: string[] }> = [];
    const reflinkRes = await hydrateWorktreeDeps({
      workspacesRoot: root,
      projectId: PROJECT_ID,
      worktreeDir: reflinkTarget,
      platform: 'linux',
      execCommand: async (cmd, args): Promise<DepExecResult> => {
        reflinkCalls.push({ cmd, args });
        return { ok: true, code: 0, stderr: '' };
      },
    });
    expect(reflinkRes.hydrated).toBe(true);
    expect(reflinkRes.strategy).toBe('linux-reflink');
    expect(reflinkCalls[0]?.cmd).toBe('cp');
    expect(reflinkCalls[0]?.args).toContain('--reflink=always');

    const ext4Calls: Array<{ cmd: string; args: string[] }> = [];
    const ext4Res = await hydrateWorktreeDeps({
      workspacesRoot: root,
      projectId: PROJECT_ID,
      worktreeDir: ext4Target,
      platform: 'linux',
      execCommand: async (cmd, args): Promise<DepExecResult> => {
        ext4Calls.push({ cmd, args });
        if (cmd === 'cp') {
          return { ok: false, code: 1, stderr: 'failed to clone: Operation not supported' };
        }
        return { ok: true, code: 0, stderr: '' };
      },
    });
    expect(ext4Res.hydrated).toBe(true);
    expect(ext4Res.strategy).toBe('pnpm-hardlink');
    expect(ext4Calls.map((c) => c.cmd)).toEqual(['cp', 'pnpm']);
    expect(ext4Calls[1]?.args).toEqual(['install', '--offline', '--prefer-offline']);
  });

  test('supports Windows ReFS Dev Drive cloning and NTFS pnpm hard link fallback', async () => {
    const templateDir = join(root, PROJECT_ID, 'deps-template');
    const refsTarget = join(root, 'wt-refs');
    const ntfsTarget = join(root, 'wt-ntfs');
    mkdirSync(join(templateDir, 'node_modules'), { recursive: true });
    mkdirSync(refsTarget, { recursive: true });
    mkdirSync(ntfsTarget, { recursive: true });
    writeFileSync(join(refsTarget, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(ntfsTarget, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(ntfsTarget, 'package.json'), '{}\n');

    expect(selectDepHydrationStrategy('win32', { devDriveRefs: true })).toBe('windows-refs-clone');
    expect(selectDepHydrationStrategy('win32', { devDriveRefs: false })).toBe('pnpm-hardlink');

    const refsCalls: Array<{ cmd: string; args: string[] }> = [];
    const refsRes = await hydrateWorktreeDeps({
      workspacesRoot: root,
      projectId: PROJECT_ID,
      worktreeDir: refsTarget,
      platform: 'win32',
      devDriveRefs: true,
      execCommand: async (cmd, args): Promise<DepExecResult> => {
        refsCalls.push({ cmd, args });
        return { ok: true, code: 0, stderr: '' };
      },
    });
    expect(refsRes.hydrated).toBe(true);
    expect(refsRes.strategy).toBe('windows-refs-clone');
    expect(refsCalls[0]?.cmd).toBe('robocopy');

    const ntfsCalls: Array<{ cmd: string; args: string[] }> = [];
    const ntfsRes = await hydrateWorktreeDeps({
      workspacesRoot: root,
      projectId: PROJECT_ID,
      worktreeDir: ntfsTarget,
      platform: 'win32',
      devDriveRefs: false,
      execCommand: async (cmd, args): Promise<DepExecResult> => {
        ntfsCalls.push({ cmd, args });
        return { ok: true, code: 0, stderr: '' };
      },
    });
    expect(ntfsRes.hydrated).toBe(true);
    expect(ntfsRes.strategy).toBe('pnpm-hardlink');
    expect(ntfsCalls[0]?.cmd).toBe('pnpm');
    expect(readFileSync(join(ntfsTarget, 'pnpm-lock.yaml'), 'utf8')).toContain('9.0');
  });
});

describe('archived project base repo reclamation', () => {
  test('reclaims archived project repo and deps-template only when zero worktrees reference it', async () => {
    const prepared = await ws.prepare({
      projectId: PROJECT_ID,
      conversationId: CONV_A,
      cloneUrl: originDir,
      workspacesRoot: root,
      credentials: null,
    });
    const depsTemplate = join(root, PROJECT_ID, 'deps-template');
    mkdirSync(depsTemplate, { recursive: true });

    const skippedWhileActive = await ws.reclaimArchivedProjectRepos({
      workspacesRoot: root,
      archivedProjectIds: [PROJECT_ID],
      activeConversationIds: [CONV_A],
    });
    expect(skippedWhileActive).toEqual([]);
    expect(existsSync(prepared.baseRepoDir)).toBe(true);

    await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
    });

    const reclaimed = await ws.reclaimArchivedProjectRepos({
      workspacesRoot: root,
      archivedProjectIds: [PROJECT_ID],
      activeConversationIds: [],
    });
    expect(reclaimed).toEqual([PROJECT_ID]);
    expect(existsSync(prepared.baseRepoDir)).toBe(false);
    expect(existsSync(depsTemplate)).toBe(false);
    expect(ws.listCachedProjectIds(root)).toEqual([]);
  }, 30_000);
});
