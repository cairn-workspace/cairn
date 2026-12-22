import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { commitEnv, gitPrim, runGit } from '../src/git.js';
import type { DaemonLogger } from '../src/log.js';
import { WorkspaceManager } from '../src/workspace.js';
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
let logger: ReturnType<typeof fakeLogger>;
let ws: WorkspaceManager;

const PROJECT_ID = 'proj-1';
const CONV_A = '01a0b86f-04f9-72a8-bba4-75c5cfd6598f';
const CONV_B = '01a0b870-1111-7222-8888-75c5cfd6598f';
const CONV_C = '01a0b871-2222-7333-9999-75c5cfd6598f';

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
  root = testTempDir('cairn-ws-reclaim-');
  originDir = join(testTempDir('cairn-ws-origin-'), 'repo.git');
  seedDir = join(testTempDir('cairn-ws-seed-'), 'repo');
  logger = fakeLogger();
  ws = new WorkspaceManager({ logger });
  await seedOrigin();
});

describe('a finished task gives its workspace back', () => {
  test('an ended conversation loses its worktree, keeps its branch, and can be prepared again', async () => {
    const finished = await ws.prepare(prepareInput(CONV_A));
    const running = await ws.prepare(prepareInput(CONV_B));
    const unapproved = await ws.prepare(prepareInput(CONV_C));

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A, CONV_B],
      activeConversationIds: [CONV_B],
    });

    expect(removed).toEqual([CONV_A]);
    expect(existsSync(finished.cwd)).toBe(false);
    expect(existsSync(running.cwd)).toBe(true);
    expect(existsSync(unapproved.cwd)).toBe(true);
    expect(await gitPrim.hasLocalBranch(finished.baseRepoDir, finished.branch)).toBe(true);

    const again = await ws.prepare(prepareInput(CONV_A));
    expect(again.reused).toBe(false);
    expect(existsSync(join(again.cwd, 'README.md'))).toBe(true);
  }, 30_000);

  test('a follow-up after release rebuilds the workspace with the pushed work, including files the agent created untracked', async () => {
    const first = await ws.prepare(prepareInput(CONV_A));
    mkdirSync(join(first.cwd, '.claude', 'prototypes'), { recursive: true });
    writeFileSync(join(first.cwd, '.claude', 'prototypes', 'a.html'), '<p>proto</p>\n');
    writeFileSync(join(first.cwd, 'feature.txt'), 'earlier work\n');
    const committed = await ws.commitAll(first.cwd, 'task work', IDENTITY);
    expect(committed.committed).toBe(true);
    await runGit(['push', 'origin', first.branch], { cwd: first.cwd });

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
    });
    expect(removed).toEqual([CONV_A]);
    expect(existsSync(first.cwd)).toBe(false);
    expect(logger.lines.some((l) => l.includes(`released finished workspace ${CONV_A}`))).toBe(
      true,
    );

    const again = await ws.prepare(prepareInput(CONV_A));
    expect(again.reused).toBe(false);
    expect(readFileSync(join(again.cwd, 'feature.txt'), 'utf8')).toBe('earlier work\n');
    expect(existsSync(join(again.cwd, '.claude', 'prototypes', 'a.html'))).toBe(true);
    const log = await runGit(['log', '--format=%s', '-1'], { cwd: again.cwd });
    expect(log.stdout.trim()).toBe('task work');
  }, 30_000);

  test('a follow-up never drops a commit that exists only on the local task branch', async () => {
    const first = await ws.prepare(prepareInput(CONV_A));
    writeFileSync(join(first.cwd, 'local-only.txt'), 'unpushed work\n');
    await ws.commitAll(first.cwd, 'local only', IDENTITY);
    const localTip = await gitPrim.resolveRef(first.cwd, 'HEAD');

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
      unpushedGraceTtlMs: 0,
    });
    expect(removed).toEqual([CONV_A]);

    const again = await ws.prepare(prepareInput(CONV_A));
    expect(await gitPrim.resolveRef(again.cwd, 'HEAD')).toBe(localTip);
    expect(readFileSync(join(again.cwd, 'local-only.txt'), 'utf8')).toBe('unpushed work\n');
  }, 30_000);

  test('a local branch ahead of the published one is rebuilt from the local tip', async () => {
    const first = await ws.prepare(prepareInput(CONV_A));
    writeFileSync(join(first.cwd, 'one.txt'), '1\n');
    await ws.commitAll(first.cwd, 'pushed', IDENTITY);
    await runGit(['push', 'origin', first.branch], { cwd: first.cwd });
    writeFileSync(join(first.cwd, 'two.txt'), '2\n');
    await ws.commitAll(first.cwd, 'local ahead', IDENTITY);
    const localTip = await gitPrim.resolveRef(first.cwd, 'HEAD');
    await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
      unpushedGraceTtlMs: 0,
    });

    const again = await ws.prepare(prepareInput(CONV_A));
    expect(await gitPrim.resolveRef(again.cwd, 'HEAD')).toBe(localTip);
  }, 30_000);

  test('a local branch that diverged from the published one parks the task and keeps both tips', async () => {
    const first = await ws.prepare(prepareInput(CONV_A));
    writeFileSync(join(first.cwd, 'base.txt'), 'b\n');
    await ws.commitAll(first.cwd, 'base', IDENTITY);
    await runGit(['push', 'origin', first.branch], { cwd: first.cwd });
    writeFileSync(join(first.cwd, 'local.txt'), 'l\n');
    await ws.commitAll(first.cwd, 'local side', IDENTITY);
    const localTip = await gitPrim.resolveRef(first.cwd, 'HEAD');
    await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
      unpushedGraceTtlMs: 0,
    });
    const other = join(testTempDir('cairn-ws-other-'), 'other');
    await runGit(['clone', '-b', first.branch, originDir, other]);
    writeFileSync(join(other, 'remote.txt'), 'r\n');
    await runGit(['add', '-A'], { cwd: other });
    await runGit(['commit', '-m', 'remote side'], { cwd: other, env: commitEnv(IDENTITY) });
    await runGit(['push', 'origin', first.branch], { cwd: other });
    const remoteTip = await gitPrim.resolveRef(other, 'HEAD');

    await expect(ws.prepare(prepareInput(CONV_A))).rejects.toThrow(
      new RegExp(`${localTip}[\\s\\S]*${remoteTip}|${remoteTip}[\\s\\S]*${localTip}`),
    );
    expect(await gitPrim.resolveRef(first.baseRepoDir, `refs/heads/${first.branch}`)).toBe(
      localTip,
    );
  }, 30_000);

  test('a task whose work already landed on main is rebuilt from the published branch on a follow-up, not parked', async () => {
    const first = await ws.prepare(prepareInput(CONV_A));
    writeFileSync(join(first.cwd, 'landed.txt'), 'shipped work\n');
    await ws.commitAll(first.cwd, 'task work', IDENTITY);
    await runGit(['push', 'origin', first.branch], { cwd: first.cwd });

    // ship lands the task's patch on main as a squash, so main holds the work
    // under a different commit than the local task branch.
    await runGit(['fetch', 'origin', first.branch], { cwd: seedDir });
    await runGit(['checkout', 'main'], { cwd: seedDir });
    await runGit(['merge', '--squash', 'FETCH_HEAD'], { cwd: seedDir });
    await runGit(['commit', '-m', 'ship: land task work'], {
      cwd: seedDir,
      env: commitEnv(IDENTITY),
    });
    await runGit(['push', 'origin', 'main'], { cwd: seedDir });

    // a follow-up run publishes a new commit on the task branch, so the local
    // task branch and origin/<branch> now hold commits the other lacks.
    const other = join(testTempDir('cairn-ws-landed-'), 'other');
    await runGit(['clone', originDir, other]);
    await runGit(['checkout', '-B', first.branch, 'origin/main'], { cwd: other });
    writeFileSync(join(other, 'followup.txt'), 'follow-up work\n');
    await runGit(['add', '-A'], { cwd: other });
    await runGit(['commit', '-m', 'follow-up on the task branch'], {
      cwd: other,
      env: commitEnv(IDENTITY),
    });
    await runGit(['push', '-f', 'origin', first.branch], { cwd: other });
    const publishedTip = await gitPrim.resolveRef(other, 'HEAD');

    await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
      unpushedGraceTtlMs: 0,
    });

    const again = await ws.prepare(prepareInput(CONV_A));
    expect(again.reused).toBe(false);
    expect(await gitPrim.resolveRef(again.cwd, 'HEAD')).toBe(publishedTip);
    expect(existsSync(join(again.cwd, 'followup.txt'))).toBe(true);
    expect(existsSync(join(again.cwd, 'landed.txt'))).toBe(true);
  }, 30_000);

  test('an uncommitted change keeps the workspace and says why', async () => {
    const dirty = await ws.prepare(prepareInput(CONV_A));
    mkdirSync(join(dirty.cwd, 'src'), { recursive: true });
    writeFileSync(join(dirty.cwd, 'src', 'wip.ts'), 'export const wip = true;\n');

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
    });

    expect(removed).toEqual([]);
    expect(existsSync(join(dirty.cwd, 'src', 'wip.ts'))).toBe(true);
    expect(logger.lines.some((line) => line.includes(CONV_A) && line.includes('uncommitted'))).toBe(
      true,
    );
  }, 30_000);

  test('an unpushed commit keeps the workspace and says how many commits are at risk', async () => {
    const unpushed = await ws.prepare(prepareInput(CONV_A));
    writeFileSync(join(unpushed.cwd, 'local-only.txt'), 'unpushed work\n');
    const committed = await ws.commitAll(unpushed.cwd, 'wip: local only', IDENTITY);
    expect(committed.committed).toBe(true);

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
    });

    expect(removed).toEqual([]);
    expect(existsSync(unpushed.cwd)).toBe(true);
    expect(logger.lines.some((line) => line.includes(CONV_A) && line.includes('unpushed'))).toBe(
      true,
    );
  }, 30_000);

  test('the quietest workspace is released first', async () => {
    const old = await ws.prepare(prepareInput(CONV_A));
    const fresh = await ws.prepare(prepareInput(CONV_B));
    const longAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    utimesSync(old.cwd, longAgo, longAgo);

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A, CONV_B],
      activeConversationIds: [],
    });

    expect(removed).toEqual([CONV_A, CONV_B]);
    expect(existsSync(old.cwd)).toBe(false);
    expect(existsSync(fresh.cwd)).toBe(false);
  }, 30_000);

  test('a workspace listed on disk but not approved by the server is left alone', async () => {
    await ws.prepare(prepareInput(CONV_A));
    expect(ws.listConversationWorkspaces(root)).toContain(CONV_A);

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [],
      activeConversationIds: [],
    });

    expect(removed).toEqual([]);
    expect(existsSync(join(root, CONV_A))).toBe(true);
  }, 30_000);
  const SESSION_A = '8sQmfu2OHk7duEx3FgMIG';
  const SESSION_B = 'Zk3-pQ9_wLmN0aBcDeFgH';
  const PROJECT_ID_21 = 'Pq7rS5tUvW1xYz2AbCdEf';

  test('OAR session ids (21-char record ids) name project worktrees the runner can list and reclaim', async () => {
    await ws.prepare({ ...prepareInput(SESSION_A), projectId: PROJECT_ID_21 });
    await ws.prepare({ ...prepareInput(SESSION_B), projectId: PROJECT_ID_21 });
    expect(ws.listConversationWorkspaces(root).sort()).toEqual([SESSION_A, SESSION_B].sort());

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [SESSION_A],
      activeConversationIds: [],
    });

    expect(removed).toEqual([SESSION_A]);
    expect(existsSync(join(root, SESSION_A))).toBe(false);
    expect(existsSync(join(root, SESSION_B))).toBe(true);
  }, 30_000);

  test('a finished no-project scratch folder is reclaimed only when the server lists it', async () => {
    const kept = ws.prepareScratch(root, SESSION_A);
    const gone = ws.prepareScratch(root, SESSION_B);
    writeFileSync(join(gone, 'notes.txt'), 'x');
    expect(ws.listConversationWorkspaces(root).sort()).toEqual([SESSION_A, SESSION_B].sort());

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [SESSION_B],
      activeConversationIds: [],
    });

    expect(removed).toEqual([SESSION_B]);
    expect(existsSync(gone)).toBe(false);
    expect(existsSync(kept)).toBe(true);
  });

  test('a project private clone dir is never listed, reclaimed or swept, even if its id is asked for', async () => {
    await ws.prepare({ ...prepareInput(SESSION_A), projectId: PROJECT_ID_21 });
    const projectDir = join(root, PROJECT_ID_21);
    expect(existsSync(join(projectDir, 'repo'))).toBe(true);
    expect(ws.listConversationWorkspaces(root)).not.toContain(PROJECT_ID_21);

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [PROJECT_ID_21, SESSION_A],
      activeConversationIds: [],
    });
    const swept = await ws.cleanupOrphans({
      workspacesRoot: root,
      activeConversationIds: [],
      ttlMs: 1,
      now: Date.now() + 10 * 24 * 3600_000,
    });

    expect(removed).toEqual([SESSION_A]);
    expect(swept).not.toContain(PROJECT_ID_21);
    expect(existsSync(join(projectDir, 'repo'))).toBe(true);
  }, 30_000);

  test('an unmarked folder with a record-id name is not a session workspace', async () => {
    mkdirSync(join(root, PROJECT_ID_21, 'repo'), { recursive: true });
    expect(ws.listConversationWorkspaces(root)).toEqual([]);
    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [PROJECT_ID_21],
      activeConversationIds: [],
    });
    expect(removed).toEqual([]);
    expect(existsSync(join(root, PROJECT_ID_21, 'repo'))).toBe(true);
  });

  test('a finished dirty worktree stays inside dirtyGraceTtlMs and is archived with a patch then removed once expired', async () => {
    const dirty = await ws.prepare(prepareInput(CONV_A));
    mkdirSync(join(dirty.cwd, 'src'), { recursive: true });
    writeFileSync(join(dirty.cwd, 'README.md'), '# seed\n# dirty edit\n');
    writeFileSync(join(dirty.cwd, 'src', 'wip.ts'), 'export const wip = true;\n');
    const now = Date.now() + 2 * 24 * 60 * 60 * 1000;

    const kept = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
      now: Date.now() + 60_000,
      dirtyGraceTtlMs: 24 * 60 * 60 * 1000,
    });
    expect(kept).toEqual([]);
    expect(existsSync(dirty.cwd)).toBe(true);

    const removed = await ws.reclaimFinished({
      workspacesRoot: root,
      conversationIds: [CONV_A],
      activeConversationIds: [],
      now,
      dirtyGraceTtlMs: 24 * 60 * 60 * 1000,
    });
    expect(removed).toEqual([CONV_A]);
    expect(existsSync(dirty.cwd)).toBe(false);
    expect(await gitPrim.hasLocalBranch(dirty.baseRepoDir, dirty.branch)).toBe(true);

    const patchPath = join(root, '.archived', `${CONV_A}.patch`);
    expect(existsSync(patchPath)).toBe(true);
    const patch = readFileSync(patchPath, 'utf8');
    expect(patch).toContain('dirty edit');
    expect(patch).toContain('src/wip.ts');

    const metaPath = join(root, '.archived', `${CONV_A}.json`);
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      metadata?: { savedDirtyPatch?: boolean; dirtyFileCount?: number };
    };
    expect(meta.metadata?.savedDirtyPatch).toBe(true);
    expect(meta.metadata?.dirtyFileCount).toBe(2);
  }, 30_000);
});
