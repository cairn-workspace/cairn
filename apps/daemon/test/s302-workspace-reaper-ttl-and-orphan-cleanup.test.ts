import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { commitEnv, gitPrim, runGit } from '../src/git.js';
import type { DaemonLogger } from '../src/log.js';
import { WorkspaceManager } from '../src/workspace.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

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
let logger: ReturnType<typeof fakeLogger>;
let ws: WorkspaceManager;

const PROJECT_ID = 'Pq7rS5tUvW1xYz2AbCdEf';
const CONV_A = '01a0b86f-04f9-72a8-bba4-75c5cfd6598f';
const CONV_B = '01a0b870-1111-7222-8888-75c5cfd6598f';
const SESSION_A = '8sQmfu2OHk7duEx3FgMIG';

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

function prepareInput(conversationId: string) {
  return {
    projectId: PROJECT_ID,
    conversationId,
    cloneUrl: originDir,
    workspacesRoot: root,
    credentials: null,
  };
}

beforeEach(async () => {
  stubOutInheritedGitConfig();
  root = testTempDir('cairn-s302-root-');
  originDir = join(testTempDir('cairn-s302-origin-'), 'repo.git');
  seedDir = join(testTempDir('cairn-s302-seed-'), 'repo');
  logger = fakeLogger();
  ws = new WorkspaceManager({ logger });
  await seedOrigin();
});

describe('s302: workspace reaper TTL, patch-equivalence, orphan cleanup, and log dedup', () => {
  test('sweeps unreferenced non-git orphan dirs (including legacy chief-*) older than 24h while preserving .archived, active sessions, fresh dirs, and project clone dirs', async () => {
    await ws.prepare(prepareInput(SESSION_A));
    const projectDir = join(root, PROJECT_ID);
    const archivedDir = join(root, '.archived');
    const oldNonGit = join(root, 'JLnRdAWhTSIe7k95vDMaM');
    const oldChief = join(root, 'chief-01a1f267-37e7-74a7-8428-1332471d15e7');
    const oldActive = join(root, 'active-non-git-session');
    const freshNonGit = join(root, 'fresh-orphan-dir');

    for (const d of [archivedDir, oldNonGit, oldChief, oldActive, freshNonGit]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(archivedDir, 'meta.json'), '{}');

    const now = Date.now();
    const expired = new Date(now - 26 * HOUR_MS);
    for (const d of [archivedDir, oldNonGit, oldChief, oldActive]) {
      utimesSync(d, expired, expired);
    }

    const removed = await ws.cleanupOrphans({
      workspacesRoot: root,
      ttlMs: DAY_MS,
      now,
      activeConversationIds: [SESSION_A, 'active-non-git-session'],
    });

    expect(removed).toContain('JLnRdAWhTSIe7k95vDMaM');
    expect(removed).toContain('chief-01a1f267-37e7-74a7-8428-1332471d15e7');
    expect(removed).not.toContain('.archived');
    expect(removed).not.toContain(PROJECT_ID);
    expect(removed).not.toContain('active-non-git-session');
    expect(removed).not.toContain('fresh-orphan-dir');

    expect(existsSync(oldNonGit)).toBe(false);
    expect(existsSync(oldChief)).toBe(false);
    expect(existsSync(archivedDir)).toBe(true);
    expect(existsSync(join(projectDir, 'repo'))).toBe(true);
    expect(existsSync(oldActive)).toBe(true);
    expect(existsSync(freshNonGit)).toBe(true);
  }, 30_000);

  test('sweeps an expired checkout whose worktree admin entry is gone instead of failing git status on it every pass', async () => {
    const prepared = await ws.prepare(prepareInput(SESSION_A));
    const legacyAdminDir = join(root, PROJECT_ID, 'repo', '.git', 'worktrees', SESSION_A);
    const adminDir = existsSync(legacyAdminDir)
      ? legacyAdminDir
      : join(root, PROJECT_ID, 'repo', 'worktrees', SESSION_A);
    expect(existsSync(adminDir)).toBe(true);
    rmSync(adminDir, { recursive: true, force: true });
    const now = Date.now();
    const expired = new Date(now - 26 * HOUR_MS);
    utimesSync(prepared.cwd, expired, expired);

    expect(ws.listConversationWorkspaces(root)).not.toContain(SESSION_A);
    const removed = await ws.cleanupOrphans({
      workspacesRoot: root,
      ttlMs: DAY_MS,
      now,
      activeConversationIds: [],
    });

    expect(removed).toContain(SESSION_A);
    expect(existsSync(prepared.cwd)).toBe(false);
    expect(logger.lines.filter((line) => line.includes('orphan cleanup failed'))).toEqual([]);
  }, 30_000);

  test('reclaims clean finished worktree immediately when its unpushed commit is patch-equivalent on origin/main (git cherry)', async () => {
    const wt = await ws.prepare(prepareInput(CONV_A));
    writeFileSync(join(wt.cwd, 'feature.txt'), 'same patch landed on main\n');
    const committed = await ws.commitAll(wt.cwd, 'feat: local commit', IDENTITY);
    expect(committed.committed).toBe(true);

    writeFileSync(join(seedDir, 'feature.txt'), 'same patch landed on main\n');
    await runGit(['add', '-A'], { cwd: seedDir });
    await runGit(['commit', '-m', 'feat: landed via rebase (#123)'], {
      cwd: seedDir,
      env: commitEnv(IDENTITY),
    });
    await runGit(['push', 'origin', 'main'], { cwd: seedDir });
    await runGit(['fetch', 'origin'], { cwd: wt.baseRepoDir });

    expect(await gitPrim.unpushedCommitCount(wt.cwd)).toBe(1);

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
    });

    expect(removed).toEqual([CONV_A]);
    expect(existsSync(wt.cwd)).toBe(false);
    expect(await gitPrim.hasLocalBranch(wt.baseRepoDir, wt.branch)).toBe(true);

    const archivedDir = join(root, '.archived');
    const [firstArchived] = readdirSync(archivedDir).filter((f) => f.includes(CONV_A));
    expect(firstArchived).toBeDefined();
    const meta = JSON.parse(readFileSync(join(archivedDir, firstArchived ?? ''), 'utf8'));
    expect(meta.metadata).toEqual({ patchEquivalentOnRemote: true, unpushedCommits: 1 });
  }, 30_000);

  test('reclaims clean finished worktree with unpushed commits once past grace TTL, preserving branch ref and archive metadata', async () => {
    const wt = await ws.prepare(prepareInput(CONV_A));
    writeFileSync(join(wt.cwd, 'local-only.txt'), 'unmerged local work\n');
    const committed = await ws.commitAll(wt.cwd, 'wip: local only', IDENTITY);
    expect(committed.committed).toBe(true);

    const now = Date.now();
    const kept = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
      now,
      unpushedGraceTtlMs: DAY_MS,
    });
    expect(kept).toEqual([]);
    expect(existsSync(wt.cwd)).toBe(true);

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
      now: now + DAY_MS + HOUR_MS,
      unpushedGraceTtlMs: DAY_MS,
    });
    expect(removed).toEqual([CONV_A]);
    expect(existsSync(wt.cwd)).toBe(false);
    expect(await gitPrim.hasLocalBranch(wt.baseRepoDir, wt.branch)).toBe(true);

    const archivedDir = join(root, '.archived');
    const [firstArchived] = readdirSync(archivedDir).filter((f) => f.includes(CONV_A));
    expect(firstArchived).toBeDefined();
    const meta = JSON.parse(readFileSync(join(archivedDir, firstArchived ?? ''), 'utf8'));
    expect(meta.branch).toBe(wt.branch);
    expect(meta.reason).toBe('reclaim');
    expect(meta.metadata).toEqual({ unpushedCommits: 1, reclaimedAfterGraceTtl: true });
  }, 30_000);

  test('deduplicates repeated keeping finished workspace warnings across frequent 30s reclaim ticks', async () => {
    const wt = await ws.prepare(prepareInput(CONV_B));
    writeFileSync(join(wt.cwd, 'local.txt'), 'still fresh unpushed\n');
    await ws.commitAll(wt.cwd, 'wip: fresh', IDENTITY);

    const t0 = Date.now();
    for (let i = 0; i < 5; i += 1) {
      await ws.reclaimFinished({
        workspacesRoot: root,
        conversationIds: [CONV_B],
        activeConversationIds: [],
        now: t0 + i * 30_000,
        unpushedGraceTtlMs: DAY_MS,
      });
    }

    const keepLogs = logger.lines.filter(
      (line) => line.includes(`keeping finished workspace ${CONV_B}`) && line.includes('unpushed'),
    );
    expect(keepLogs.length).toBe(1);
  }, 30_000);

  test('cleanupOrphans with reclaimUnpushedAfterGrace removes expired unreferenced worktree checkout while preserving branch ref', async () => {
    const wt = await ws.prepare(prepareInput(CONV_A));
    writeFileSync(join(wt.cwd, 'orphan-commit.txt'), 'unpushed orphan work\n');
    await ws.commitAll(wt.cwd, 'wip: orphan unpushed', IDENTITY);

    const removed = await ws.cleanupOrphans({
      workspacesRoot: root,
      ttlMs: DAY_MS,
      now: Date.now() + 2 * DAY_MS,
      activeConversationIds: [],
      reclaimUnpushedAfterGrace: true,
    });

    expect(removed).toContain(CONV_A);
    expect(existsSync(wt.cwd)).toBe(false);
    expect(await gitPrim.hasLocalBranch(wt.baseRepoDir, wt.branch)).toBe(true);
    expect(
      logger.lines.some((line) =>
        line.includes(`released orphan workspace ${CONV_A} (branch ${wt.branch} kept)`),
      ),
    ).toBe(true);

    const archivedDir = join(root, '.archived');
    const [firstArchived] = readdirSync(archivedDir).filter((f) => f.includes(CONV_A));
    expect(firstArchived).toBeDefined();
    const meta = JSON.parse(readFileSync(join(archivedDir, firstArchived ?? ''), 'utf8'));
    expect(meta.reason).toBe('orphan');
    expect(meta.metadata).toEqual({
      unpushedCommits: 1,
      reclaimedAfterGraceTtl: true,
      preservedBranchRef: true,
    });
  }, 30_000);

  test('unmergedPatchCount returns 0 on an unborn HEAD repository', async () => {
    const unbornDir = join(testTempDir('cairn-s302-unborn-'), 'repo');
    mkdirSync(unbornDir, { recursive: true });
    await runGit(['init'], { cwd: unbornDir });
    expect(await gitPrim.unmergedPatchCount(unbornDir)).toBe(0);
  }, 30_000);

  test('unmergedPatchCount resolves a custom origin/HEAD symbolic ref when main and master do not exist', async () => {
    const customOrigin = join(testTempDir('cairn-s302-trunk-origin-'), 'repo.git');
    const customSeed = join(testTempDir('cairn-s302-trunk-seed-'), 'repo');
    const customClone = join(testTempDir('cairn-s302-trunk-clone-'), 'repo');
    await runGit(['init', '--bare', customOrigin]);
    await runGit(['symbolic-ref', 'HEAD', 'refs/heads/trunk'], { cwd: customOrigin });
    await runGit(['clone', customOrigin, customSeed]);
    writeFileSync(join(customSeed, 'README.md'), '# trunk\n');
    await runGit(['checkout', '-B', 'trunk'], { cwd: customSeed });
    await runGit(['add', '-A'], { cwd: customSeed });
    await runGit(['commit', '-m', 'seed trunk'], { cwd: customSeed, env: commitEnv(IDENTITY) });
    await runGit(['push', 'origin', 'trunk'], { cwd: customSeed });
    await runGit(['clone', customOrigin, customClone]);

    expect(await gitPrim.unmergedPatchCount(customClone)).toBe(0);
  }, 30_000);

  test('unmergedPatchCount falls back to refs/remotes/origin/main when origin/HEAD is absent', async () => {
    const fallbackClone = join(testTempDir('cairn-s302-fallback-clone-'), 'repo');
    await runGit(['clone', originDir, fallbackClone]);
    await runGit(['symbolic-ref', '-d', 'refs/remotes/origin/HEAD'], { cwd: fallbackClone });

    expect(await gitPrim.unmergedPatchCount(fallbackClone)).toBe(0);
  }, 30_000);

  test('cleanupOrphans removes expired clean worktree branch via removeStale and omits archive metadata when none is needed', async () => {
    const wt = await ws.prepare(prepareInput(CONV_A));
    const removed = await ws.cleanupOrphans({
      workspacesRoot: root,
      ttlMs: DAY_MS,
      now: Date.now() + 2 * DAY_MS,
      activeConversationIds: [],
    });

    expect(removed).toContain(CONV_A);
    expect(existsSync(wt.cwd)).toBe(false);
    expect(await gitPrim.hasLocalBranch(wt.baseRepoDir, wt.branch)).toBe(false);

    const archivedDir = join(root, '.archived');
    const [firstArchived] = readdirSync(archivedDir).filter((f) => f.includes(CONV_A));
    expect(firstArchived).toBeDefined();
    const meta = JSON.parse(readFileSync(join(archivedDir, firstArchived ?? ''), 'utf8'));
    expect(meta.reason).toBe('orphan');
    expect(meta.metadata).toBeUndefined();
  }, 30_000);

  test('cleanupOrphans records patchEquivalentOnRemote metadata for expired worktree matching origin/main', async () => {
    const wt = await ws.prepare(prepareInput(CONV_B));
    writeFileSync(join(wt.cwd, 'orphan-patch.txt'), 'already landed on main\\n');
    await ws.commitAll(wt.cwd, 'feat: orphan patch', IDENTITY);

    writeFileSync(join(seedDir, 'orphan-patch.txt'), 'already landed on main\\n');
    await runGit(['add', '-A'], { cwd: seedDir });
    await runGit(['commit', '-m', 'feat: orphan patch landed'], {
      cwd: seedDir,
      env: commitEnv(IDENTITY),
    });
    await runGit(['push', 'origin', 'main'], { cwd: seedDir });
    await runGit(['fetch', 'origin'], { cwd: wt.baseRepoDir });

    const removed = await ws.cleanupOrphans({
      workspacesRoot: root,
      ttlMs: DAY_MS,
      now: Date.now() + 2 * DAY_MS,
      activeConversationIds: [],
    });

    expect(removed).toContain(CONV_B);
    const archivedDir = join(root, '.archived');
    const [firstArchived] = readdirSync(archivedDir).filter((f) => f.includes(CONV_B));
    expect(firstArchived).toBeDefined();
    const meta = JSON.parse(readFileSync(join(archivedDir, firstArchived ?? ''), 'utf8'));
    expect(meta.metadata).toEqual({ patchEquivalentOnRemote: true, unpushedCommits: 1 });
  }, 30_000);

  test('reclaimFinished reclaims unpushed worktree at exact grace TTL boundary and omits metadata for clean worktrees', async () => {
    const wtUnpushed = await ws.prepare(prepareInput(CONV_A));
    writeFileSync(join(wtUnpushed.cwd, 'boundary.txt'), 'boundary work\\n');
    await ws.commitAll(wtUnpushed.cwd, 'wip: boundary', IDENTITY);

    await ws.prepare(prepareInput(CONV_B));

    const head = await gitPrim.head(wtUnpushed.cwd);
    const commitTime = head === null ? 0 : ((await gitPrim.commitTime(wtUnpushed.cwd, head)) ?? 0);
    const activity = Math.max(statSync(wtUnpushed.cwd).mtimeMs, commitTime);
    const exactNow = activity + DAY_MS;

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A, CONV_B],
      activeConversationIds: [],
      now: exactNow,
      unpushedGraceTtlMs: DAY_MS,
    });

    expect(removed).toEqual(expect.arrayContaining([CONV_A, CONV_B]));

    const archivedDir = join(root, '.archived');
    const [cleanArchived] = readdirSync(archivedDir).filter((f) => f.includes(CONV_B));
    expect(cleanArchived).toBeDefined();
    const cleanMeta = JSON.parse(readFileSync(join(archivedDir, cleanArchived ?? ''), 'utf8'));
    expect(cleanMeta.metadata).toBeUndefined();
  }, 30_000);
});
