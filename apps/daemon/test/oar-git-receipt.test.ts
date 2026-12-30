import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { MachineApiError } from '../src/machine/client.js';
import { createDaemonLogger } from '../src/machine/log.js';
import { commitEnv, runGit, runGitOk } from '../src/workspace/git/index.js';
import {
  appendAtNextOarSeq,
  listRemoteHeadRefs,
  workspaceGitReceipt,
} from '../src/workspace/git-receipt/index.js';
import { WorkspaceManager } from '../src/workspace/index.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };
const SESSION = '01a0b880-aaaa-7000-8000-00000000000a';
const BRANCH = `cairn/task-${SESSION}`;

let root: string;
let ownerRepo: string;
let manager: WorkspaceManager;

async function prepareWorktree(): Promise<string> {
  const prepared = await manager.prepare({
    projectId: 'proj-receipt',
    conversationId: SESSION,
    cloneUrl: ownerRepo,
    repoKind: 'local',
    workspacesRoot: join(root, 'workspaces'),
    credentials: null,
    baseBranch: 'main',
    branch: BRANCH,
    sharedDirectories: ['node_modules'],
  });
  return prepared.cwd;
}

function receiptInput(cwd: string, workspaces: Pick<WorkspaceManager, 'commitAll'>) {
  return {
    cwd,
    branch: BRANCH,
    baseBranch: 'main',
    sessionId: SESSION,
    prompt: 'Receipt task',
    commitIdentity: undefined,
    workspaces: workspaces as WorkspaceManager,
  };
}

beforeEach(async () => {
  stubOutInheritedGitConfig();
  root = testTempDir('oar-git-receipt-');
  ownerRepo = join(root, 'owner');
  manager = new WorkspaceManager({ logger: createDaemonLogger({ level: 'info' }) });
  mkdirSync(join(ownerRepo, 'node_modules'), { recursive: true });
  await runGit(['init', '-b', 'main'], { cwd: ownerRepo });
  writeFileSync(join(ownerRepo, 'README.md'), '# owner\n');
  // Neither .env nor node_modules is ignored: only Cairn's own bookkeeping may keep them out.
  writeFileSync(join(ownerRepo, '.worktreeinclude'), '.env\n');
  await runGit(['add', '-A'], { cwd: ownerRepo });
  await runGit(['commit', '-m', 'initial commit'], { cwd: ownerRepo, env: commitEnv(IDENTITY) });
  writeFileSync(join(ownerRepo, '.env'), 'SECRET=1\n');
  writeFileSync(join(ownerRepo, 'node_modules', 'pkg.js'), 'module.exports = 1;\n');
});

describe('workspaceGitReceipt', () => {
  test('never commits .worktreeinclude copies or linked shared directories, even when the owner repo does not ignore them', async () => {
    const cwd = await prepareWorktree();
    writeFileSync(join(cwd, 'work.txt'), 'real work\n');

    const receipt = await workspaceGitReceipt(receiptInput(cwd, manager));

    expect(receipt).toMatchObject({ pushed: true, reason: null, files: ['work.txt'] });
    const tree = (await runGit(['ls-tree', '-r', '--name-only', BRANCH], { cwd: ownerRepo }))
      .stdout;
    expect(tree.split('\n')).not.toContain('.env');
    expect(tree).not.toContain('node_modules');
  });

  test('auto-commits a forwarded-owner brief under the task title and the product identity', async () => {
    const cwd = await prepareWorktree();
    writeFileSync(join(cwd, 'work.txt'), 'real work\n');
    const productIdentity = {
      name: 'Owner Name',
      email: '157263579+owner@users.noreply.github.com',
    };

    await workspaceGitReceipt({
      ...receiptInput(cwd, manager),
      prompt:
        '[Forwarded verbatim from the owner]\n![pasted-image-1.png](attachment:x/y.png)\n> fast scrolling leaves a ghost card\n[End of forwarded owner message]\n\n[Briefing from the Coordinator: clues]\nGhost card on fast scroll',
      taskTitle: '#173 fix ghost hover card on fast scroll',
      commitIdentity: productIdentity,
    });

    const log = (
      await runGit(['log', '-1', '--format=%s|%an|%ae|%cn|%ce', BRANCH], { cwd: ownerRepo })
    ).stdout.trim();
    expect(log).toBe(
      '#173 fix ghost hover card on fast scroll|Owner Name|157263579+owner@users.noreply.github.com|Owner Name|157263579+owner@users.noreply.github.com',
    );
  });

  test('pushes the commits that already exist when the auto-commit fails, and reports both outcomes', async () => {
    const cwd = await prepareWorktree();
    writeFileSync(join(cwd, 'committed.txt'), 'already committed\n');
    await runGit(['add', 'committed.txt'], { cwd });
    await runGit(['commit', '-m', 'worker commit'], { cwd, env: commitEnv(IDENTITY) });
    writeFileSync(join(cwd, 'leftover.txt'), 'uncommitted\n');

    const receipt = await workspaceGitReceipt(
      receiptInput(cwd, {
        commitAll: async () => {
          throw new Error('pre-commit hook rejected the commit');
        },
      }),
    );

    expect(receipt).toMatchObject({ ahead: 1, pushed: true, reason: 'commit_failed' });
    expect(receipt.detail).toContain('pre-commit hook rejected the commit');
    const log = (await runGit(['log', '-1', '--format=%s', BRANCH], { cwd: ownerRepo })).stdout;
    expect(log.trim()).toBe('worker commit');
  });

  test('a push that succeeded stays pushed when the change list exceeds the schema bound', async () => {
    const cwd = await prepareWorktree();
    const dir = join(cwd, 'many');
    mkdirSync(dir);
    for (let index = 0; index < 10_003; index += 1) {
      writeFileSync(join(dir, `f${index}.txt`), '');
    }

    const receipt = await workspaceGitReceipt(receiptInput(cwd, manager));

    expect(receipt).toMatchObject({ pushed: true, reason: null, ahead: 1 });
    expect(receipt.files).toHaveLength(10_000);
    expect(receipt.omittedFiles).toBe(3);
    expect(receipt.headSha).toMatch(/^[0-9a-f]{40}/);
  });

  test('landingMode=main merges cleanly into main when the owner repo is clean', async () => {
    const cleanRepo = join(root, 'clean-owner');
    mkdirSync(cleanRepo, { recursive: true });
    await runGit(['init', '-b', 'main'], { cwd: cleanRepo });
    writeFileSync(join(cleanRepo, 'README.md'), '# clean\n');
    await runGit(['add', '-A'], { cwd: cleanRepo });
    await runGit(['commit', '-m', 'init'], { cwd: cleanRepo, env: commitEnv(IDENTITY) });

    const prepared = await manager.prepare({
      projectId: 'proj-main-merge',
      conversationId: SESSION,
      cloneUrl: cleanRepo,
      repoKind: 'local',
      workspacesRoot: join(root, 'workspaces-clean'),
      credentials: null,
      baseBranch: 'main',
      branch: BRANCH,
    });
    writeFileSync(join(prepared.cwd, 'merged.txt'), 'hello main\n');

    const receipt = await workspaceGitReceipt({
      ...receiptInput(prepared.cwd, manager),
      localPath: cleanRepo,
      landingMode: 'main',
    } as Parameters<typeof workspaceGitReceipt>[0]);

    expect(receipt).toMatchObject({ branch: 'main', pushed: true, reason: null });
    expect(readFileSync(join(cleanRepo, 'merged.txt'), 'utf8')).toBe('hello main\n');
  });

  test('landingMode=main falls back to new branch with stated reason on uncommitted changes', async () => {
    const cwd = await prepareWorktree();
    writeFileSync(join(cwd, 'feature.txt'), 'new work\n');
    // ownerRepo already has untracked .env and node_modules/pkg.js -> dirty worktree
    const receipt = await workspaceGitReceipt({
      ...receiptInput(cwd, manager),
      localPath: ownerRepo,
      landingMode: 'main',
    } as Parameters<typeof workspaceGitReceipt>[0]);

    expect(receipt).toMatchObject({ branch: BRANCH, pushed: true, reason: null });
    expect(receipt.detail).toMatch(/fell back|dirty|uncommitted/i);
  });

  test('landingMode=main falls back to new branch with stated reason on merge conflict', async () => {
    const cleanRepo = join(root, 'conflict-owner');
    mkdirSync(cleanRepo, { recursive: true });
    await runGit(['init', '-b', 'main'], { cwd: cleanRepo });
    writeFileSync(join(cleanRepo, 'shared.txt'), 'base\n');
    await runGit(['add', '-A'], { cwd: cleanRepo });
    await runGit(['commit', '-m', 'init'], { cwd: cleanRepo, env: commitEnv(IDENTITY) });

    const prepared = await manager.prepare({
      projectId: 'proj-conflict',
      conversationId: SESSION,
      cloneUrl: cleanRepo,
      repoKind: 'local',
      workspacesRoot: join(root, 'workspaces-conflict'),
      credentials: null,
      baseBranch: 'main',
      branch: BRANCH,
    });
    writeFileSync(join(prepared.cwd, 'shared.txt'), 'worker-side\n');

    // Advance main with a conflicting edit before landing.
    writeFileSync(join(cleanRepo, 'shared.txt'), 'owner-side\n');
    await runGit(['add', 'shared.txt'], { cwd: cleanRepo });
    await runGit(['commit', '-m', 'owner edit'], { cwd: cleanRepo, env: commitEnv(IDENTITY) });

    const receipt = await workspaceGitReceipt({
      ...receiptInput(prepared.cwd, manager),
      localPath: cleanRepo,
      landingMode: 'main',
    } as Parameters<typeof workspaceGitReceipt>[0]);

    expect(receipt).toMatchObject({ branch: BRANCH, pushed: true, reason: null });
    expect(receipt.detail).toMatch(/fell back|冲突|conflict/i);
  });

  test('landingMode=main falls back to new branch with stated reason on protected main', async () => {
    const cleanRepo = join(root, 'protected-owner');
    mkdirSync(cleanRepo, { recursive: true });
    await runGit(['init', '-b', 'main'], { cwd: cleanRepo });
    writeFileSync(join(cleanRepo, 'README.md'), '# protected\n');
    await runGit(['add', '-A'], { cwd: cleanRepo });
    await runGit(['commit', '-m', 'init'], { cwd: cleanRepo, env: commitEnv(IDENTITY) });
    await runGit(['config', 'branch.main.protected', 'true'], { cwd: cleanRepo });

    const prepared = await manager.prepare({
      projectId: 'proj-protected',
      conversationId: SESSION,
      cloneUrl: cleanRepo,
      repoKind: 'local',
      workspacesRoot: join(root, 'workspaces-protected'),
      credentials: null,
      baseBranch: 'main',
      branch: BRANCH,
    });
    writeFileSync(join(prepared.cwd, 'safe.txt'), 'safe work\n');

    const receipt = await workspaceGitReceipt({
      ...receiptInput(prepared.cwd, manager),
      localPath: cleanRepo,
      landingMode: 'main',
    } as Parameters<typeof workspaceGitReceipt>[0]);

    expect(receipt).toMatchObject({ branch: BRANCH, pushed: true, reason: null });
    expect(receipt.detail).toMatch(/protected/i);
  });
});

describe('appendAtNextOarSeq under typed rejections', () => {
  const record = { at: 1, kind: 'tool' as const, payload: { ok: true } };
  const typed = (code: string) => new MachineApiError(409, JSON.stringify({ error: code, code }));

  test.each(['session_closed', 'stale_run_epoch', 'future_run_epoch'])(
    'a %s rejection is final: one attempt, the typed error is rethrown',
    async (code) => {
      let calls = 0;
      const append = async () => {
        calls += 1;
        throw typed(code);
      };
      await expect(
        appendAtNextOarSeq(append, { sessionId: 's', runEpoch: 1, record }),
      ).rejects.toMatchObject({ code });
      expect(calls).toBe(1);
    },
  );

  test('a sequence gap still probes the next free seq', async () => {
    const seen: number[] = [];
    const append = async (input: { records: { oarSeq: number }[] }) => {
      const seq = input.records[0]?.oarSeq ?? -1;
      seen.push(seq);
      if (seq !== 3) {
        throw new MachineApiError(
          409,
          JSON.stringify({
            reason: 'stream_sequence_gap',
            code: 'stream_sequence_gap',
            expectedSeq: 3,
          }),
        );
      }
    };
    await appendAtNextOarSeq(append as never, { sessionId: 's', runEpoch: 1, record });
    expect(seen).toEqual([0, 3]);
  });
});

async function _writeShipOutcome(
  cwd: string,
  payload: { exitCode: number; at: number; tail: string },
): Promise<void> {
  const gitDir = (await runGitOk(['rev-parse', '--absolute-git-dir'], { cwd })).trim();
  writeFileSync(join(gitDir, 'cairn-ship-outcome.json'), JSON.stringify(payload));
}

async function prepareRemoteShipFixture(): Promise<{
  remoteBare: string;
  seedDir: string;
  cwd: string;
  beforeRefs: Map<string, string>;
}> {
  const remoteBare = join(root, 'remote-ship.git');
  const seedDir = join(root, 'remote-seed');
  mkdirSync(remoteBare, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  await runGitOk(['init', '--bare', '-b', 'main'], { cwd: remoteBare });
  await runGitOk(['init', '-b', 'main'], { cwd: seedDir });
  writeFileSync(join(seedDir, 'README.md'), '# remote\n');
  await runGitOk(['add', '-A'], { cwd: seedDir });
  await runGitOk(['commit', '-m', 'seed main'], { cwd: seedDir, env: commitEnv(IDENTITY) });
  await runGitOk(['remote', 'add', 'origin', remoteBare], { cwd: seedDir });
  await runGitOk(['push', 'origin', 'main:refs/heads/main'], { cwd: seedDir });

  const prepared = await manager.prepare({
    projectId: 'proj-remote-ship',
    conversationId: SESSION,
    cloneUrl: remoteBare,
    repoKind: 'github',
    workspacesRoot: join(root, 'workspaces-remote'),
    credentials: null,
    baseBranch: 'main',
    branch: BRANCH,
  });
  const beforeRefs = await listRemoteHeadRefs(prepared.cwd);
  return { remoteBare, seedDir, cwd: prepared.cwd, beforeRefs };
}

async function commitFile(cwd: string, filename: string, content: string): Promise<string> {
  writeFileSync(join(cwd, filename), content);
  await runGitOk(['add', filename], { cwd });
  await runGitOk(['commit', '-m', `commit ${filename}`], { cwd, env: commitEnv(IDENTITY) });
  return (await runGitOk(['rev-parse', 'HEAD'], { cwd })).trim();
}

describe('remote ship receipts via workspaceGitReceipt', () => {
  test('reports shipped when headSha matches targetBranch exactly', async () => {
    const { cwd, beforeRefs } = await prepareRemoteShipFixture();
    const headSha = await commitFile(cwd, 'exact.txt', 'exact\n');
    await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/main'], { cwd });

    const receipt = await workspaceGitReceipt({
      ...receiptInput(cwd, manager),
      ship: {
        spec: { shipId: 's-exact', targetBranch: 'main', customInstruction: true },
        beforeRefs,
        startedAt: Date.now(),
      },
    });

    expect(receipt).toMatchObject({
      branch: 'main',
      pushed: true,
      ship: { state: 'shipped', target: 'main', headSha },
    });
  });

  test('reports shipped when descendant C2 is pushed to targetBranch without local fetch', async () => {
    const { remoteBare, cwd, beforeRefs } = await prepareRemoteShipFixture();
    await commitFile(cwd, 'base-work.txt', 'base\n');
    await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/main'], { cwd });

    const otherClone = join(root, 'other-clone');
    await runGitOk(['clone', remoteBare, otherClone], { cwd: root });
    await runGitOk(['checkout', 'main'], { cwd: otherClone });
    const c2Sha = await commitFile(otherClone, 'later-c2.txt', 'later c2\n');
    await runGitOk(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: otherClone });

    const receipt = await workspaceGitReceipt({
      ...receiptInput(cwd, manager),
      ship: {
        spec: { shipId: 's-c2', targetBranch: 'main', customInstruction: true },
        beforeRefs,
        startedAt: Date.now(),
      },
    });

    expect(receipt).toMatchObject({
      branch: 'main',
      pushed: true,
      ship: { state: 'shipped', target: 'main', headSha: c2Sha },
    });
  });

  test('reports failed when targetBranch moves with unrelated commit and HEAD is already on beforeRefs', async () => {
    const { seedDir, cwd, beforeRefs } = await prepareRemoteShipFixture();
    await commitFile(seedDir, 'unrelated.txt', 'unrelated\n');
    await runGitOk(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: seedDir });

    const receipt = await workspaceGitReceipt({
      ...receiptInput(cwd, manager),
      ship: {
        spec: { shipId: 's-unrel', targetBranch: 'main', customInstruction: false },
        beforeRefs,
        startedAt: Date.now(),
      },
    });

    expect(receipt.ship?.state).toBe('failed');
  });

  test('reports shipped when targetBranch absorbs the task via squash merge', async () => {
    const { remoteBare, cwd, beforeRefs } = await prepareRemoteShipFixture();
    await commitFile(cwd, 'squash-work.txt', 'squash change\n');

    const merger = join(root, 'squash-merger');
    await runGitOk(['clone', remoteBare, merger], { cwd: root });
    await runGitOk(['checkout', 'main'], { cwd: merger });
    await runGitOk(['fetch', cwd, 'HEAD'], { cwd: merger });
    await runGitOk(['merge', '--squash', 'FETCH_HEAD'], { cwd: merger });
    await runGitOk(['commit', '-m', 'squash: squash-work'], {
      cwd: merger,
      env: commitEnv(IDENTITY),
    });
    const squashSha = (await runGitOk(['rev-parse', 'HEAD'], { cwd: merger })).trim();
    await runGitOk(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: merger });

    const receipt = await workspaceGitReceipt({
      ...receiptInput(cwd, manager),
      ship: {
        spec: { shipId: 's-squash', targetBranch: 'main', customInstruction: false },
        beforeRefs,
        startedAt: Date.now(),
      },
    });

    expect(receipt).toMatchObject({
      branch: 'main',
      pushed: true,
      ship: { state: 'shipped', target: 'main', headSha: squashSha },
    });
  });

  test('reports failed when only an empty commit exists on task branch and main moves with unrelated commit', async () => {
    const { seedDir, cwd, beforeRefs } = await prepareRemoteShipFixture();
    await runGitOk(['commit', '--allow-empty', '-m', 'empty noop'], {
      cwd,
      env: commitEnv(IDENTITY),
    });
    await commitFile(seedDir, 'other.txt', 'other\n');
    await runGitOk(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: seedDir });

    const receipt = await workspaceGitReceipt({
      ...receiptInput(cwd, manager),
      ship: {
        spec: { shipId: 's-empty-move', targetBranch: 'main', customInstruction: false },
        beforeRefs,
        startedAt: Date.now(),
      },
    });

    expect(receipt.ship?.state).toBe('failed');
  });

  test('reports shipped when custom instruction lands on non-target branch shipped/custom', async () => {
    const { cwd, beforeRefs } = await prepareRemoteShipFixture();
    const headSha = await commitFile(cwd, 'custom.txt', 'custom\n');
    await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/shipped/custom'], { cwd });

    const receipt = await workspaceGitReceipt({
      ...receiptInput(cwd, manager),
      ship: {
        spec: { shipId: 's-custom', targetBranch: 'main', customInstruction: true },
        beforeRefs,
        startedAt: Date.now(),
      },
    });

    expect(receipt).toMatchObject({
      branch: 'shipped/custom',
      pushed: true,
      ship: { state: 'shipped', target: 'shipped/custom', headSha },
    });
  });

  test('rejects staging branches preflight/* and cairn/task-* as remote ship targets', async () => {
    const { cwd, beforeRefs } = await prepareRemoteShipFixture();
    await commitFile(cwd, 'staging.txt', 'staging\n');
    await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/preflight/m-test/lane-1'], {
      cwd,
    });
    await runGitOk(['push', '--no-force', 'origin', 'HEAD:refs/heads/cairn/task-other-session'], {
      cwd,
    });

    const receipt = await workspaceGitReceipt({
      ...receiptInput(cwd, manager),
      ship: {
        spec: { shipId: 's-staging', targetBranch: 'main', customInstruction: true },
        beforeRefs,
        startedAt: Date.now(),
      },
    });

    expect(receipt.ship?.state).toBe('failed');
    expect(receipt.ship?.target).toBe(BRANCH);
  });

  test('emits reason no_changes for zero-file commits ahead of base while keeping real-change sibling untouched', async () => {
    const emptyCwd = await prepareWorktree();
    await runGitOk(['commit', '--allow-empty', '-m', 'empty checkpoint'], {
      cwd: emptyCwd,
      env: commitEnv(IDENTITY),
    });
    const emptyReceipt = await workspaceGitReceipt(receiptInput(emptyCwd, manager));
    expect(emptyReceipt.ahead).toBeGreaterThan(0);
    expect(emptyReceipt.files).toEqual([]);
    expect(emptyReceipt.reason).toBe('no_changes');
    expect(emptyReceipt.pushed).toBe(false);
    writeFileSync(join(emptyCwd, 'real.txt'), 'real change\n');
    const changedReceipt = await workspaceGitReceipt(receiptInput(emptyCwd, manager));
    expect(changedReceipt.files).toEqual(['real.txt']);
    expect(changedReceipt.reason).toBeNull();
    expect(changedReceipt.pushed).toBe(true);
  });
});
