import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { conversationBranch, RETRY_PARKED_MARK, type WorktreePrepareInput } from '@cairn/shared';
import { beforeEach, describe, expect, test } from 'vitest';
import { createDaemonLogger } from '../src/machine/log.js';
import { publishedBranchRef } from '../src/workspace/git/exec.js';
import { commitEnv, gitPrim, runGitOk } from '../src/workspace/git/index.js';
import { workspaceGitReceipt } from '../src/workspace/git-receipt/index.js';
import { WorkspaceManager } from '../src/workspace/index.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };
const NO_PUBLICATION = { base: null, identity: null };
const PROJECT_ID = 'proj-lease';

let root: string;
let originDir: string;
let seedDir: string;
let workspacesRoot: string;
let ws: WorkspaceManager;

function prepareInput(
  conversationId: string,
  extra: Partial<WorktreePrepareInput> = {},
): WorktreePrepareInput {
  return {
    projectId: PROJECT_ID,
    conversationId,
    cloneUrl: originDir,
    repoKind: 'github',
    workspacesRoot,
    credentials: null,
    baseBranch: 'main',
    ...extra,
  };
}

beforeEach(async () => {
  stubOutInheritedGitConfig();
  root = testTempDir('cairn-published-lease-');
  originDir = join(root, 'origin.git');
  seedDir = join(root, 'seed');
  workspacesRoot = join(root, 'workspaces');
  ws = new WorkspaceManager({ logger: createDaemonLogger({ level: 'info' }) });

  mkdirSync(originDir, { recursive: true });
  await runGitOk(['init', '--bare', '-b', 'main'], { cwd: originDir });
  await runGitOk(['clone', originDir, seedDir]);
  writeFileSync(join(seedDir, 'service.ts'), 'export const v = 0;\n');
  await runGitOk(['add', '-A'], { cwd: seedDir });
  await runGitOk(['commit', '-m', 'init'], { cwd: seedDir, env: commitEnv(IDENTITY) });
  await runGitOk(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: seedDir });
});

describe('published task-branch lease (refs/cairn/published)', () => {
  test('Q-WWZj1V1qKtmojfEr-15 regression: turn-end auto-push then worker git commit --amend pushes with lease and prepares cleanly', async () => {
    const sessionId = 'Q-WWZj1V1qKtmojfEr-15';
    const branch = `cairn/task-${sessionId}`;
    const input = prepareInput(sessionId, { branch });
    const first = await ws.prepare(input);

    writeFileSync(join(first.cwd, 'service.ts'), 'export const v = 1;\n');
    writeFileSync(join(first.cwd, 'acceptance.html'), '<html>temp</html>\n');

    const receipt1 = await workspaceGitReceipt({
      cwd: first.cwd,
      branch,
      baseBranch: 'main',
      sessionId,
      prompt: 'Fix waiting_merge',
      commitIdentity: undefined,
      workspaces: ws,
    });
    expect(receipt1.pushed).toBe(true);
    const firstPublished = await gitPrim.resolveRef(originDir, `refs/heads/${branch}`);
    expect(firstPublished).toMatch(/^[0-9a-f]{40}$/);
    expect(await gitPrim.resolveRef(first.cwd, publishedBranchRef(branch))).toBe(firstPublished);

    rmSync(join(first.cwd, 'acceptance.html'));
    writeFileSync(join(first.cwd, 'service.ts'), 'export const v = 2;\n');
    await runGitOk(['add', '-A'], { cwd: first.cwd });
    await runGitOk(['commit', '--amend', '--no-edit'], {
      cwd: first.cwd,
      env: commitEnv(IDENTITY),
    });
    const amendedHead = await gitPrim.resolveRef(first.cwd, 'HEAD');
    expect(amendedHead).not.toBe(firstPublished);

    await gitPrim.fetch(first.baseRepoDir, null);
    const reusedBeforePush = await ws.prepare(input);
    expect(reusedBeforePush.reused).toBe(true);
    expect(await gitPrim.resolveRef(reusedBeforePush.cwd, 'HEAD')).toBe(amendedHead);
    expect(existsSync(join(reusedBeforePush.cwd, 'acceptance.html'))).toBe(false);

    const receipt2 = await workspaceGitReceipt({
      cwd: reusedBeforePush.cwd,
      branch,
      baseBranch: 'main',
      sessionId,
      prompt: 'Fix waiting_merge',
      commitIdentity: undefined,
      workspaces: ws,
    });
    expect(receipt2.pushed).toBe(true);
    expect(receipt2.reason).toBeNull();
    expect(await gitPrim.resolveRef(originDir, `refs/heads/${branch}`)).toBe(amendedHead);
    expect(await gitPrim.resolveRef(reusedBeforePush.cwd, publishedBranchRef(branch))).toBe(
      amendedHead,
    );
  }, 30_000);

  test('ws.push and reclaimFinished preserve an unpushed local amend when remote tip still matches the recorded lease', async () => {
    const convId = 'Q-WWZj1V1qKtmojfEr-16';
    const branch = conversationBranch(convId);
    const input = prepareInput(convId, { branch });
    const first = await ws.prepare(input);

    writeFileSync(join(first.cwd, 'service.ts'), 'export const v = 10;\n');
    await ws.commitAll(first.cwd, 'attempt one', IDENTITY);
    await ws.push(first.cwd, branch, null, NO_PUBLICATION);
    const firstTip = await gitPrim.resolveRef(first.cwd, 'HEAD');

    writeFileSync(join(first.cwd, 'service.ts'), 'export const v = 20;\n');
    await runGitOk(['add', '-A'], { cwd: first.cwd });
    await runGitOk(['commit', '--amend', '-m', 'attempt one amended'], {
      cwd: first.cwd,
      env: commitEnv(IDENTITY),
    });
    const amendedTip = await gitPrim.resolveRef(first.cwd, 'HEAD');
    expect(amendedTip).not.toBe(firstTip);

    await ws.reclaimFinished({
      workspacesRoot,
      conversationIds: [convId],
      activeConversationIds: [],
      now: Date.now() + 10_000,
      unpushedGraceTtlMs: 0,
    });

    const rebuilt = await ws.prepare(input);
    expect(rebuilt.reused).toBe(false);
    expect(await gitPrim.resolveRef(rebuilt.cwd, 'HEAD')).toBe(amendedTip);
    expect(readFileSync(join(rebuilt.cwd, 'service.ts'), 'utf8')).toBe('export const v = 20;\n');

    await ws.push(rebuilt.cwd, branch, null, NO_PUBLICATION);
    expect(await gitPrim.resolveRef(originDir, `refs/heads/${branch}`)).toBe(amendedTip);
  }, 30_000);

  test('negative control: external commit on origin/cairn/task-* invalidates the lease and refuses to overwrite', async () => {
    const sessionId = 'external-advance';
    const branch = `cairn/task-${sessionId}`;
    const input = prepareInput(sessionId, { branch });
    const first = await ws.prepare(input);

    writeFileSync(join(first.cwd, 'service.ts'), 'export const v = 1;\n');
    await ws.commitAll(first.cwd, 'worker attempt 1', IDENTITY);
    await ws.push(first.cwd, branch, null, NO_PUBLICATION);

    const externalDir = join(root, 'external');
    await runGitOk(['clone', originDir, externalDir]);
    await runGitOk(['checkout', branch], { cwd: externalDir });
    writeFileSync(join(externalDir, 'service.ts'), 'export const v = 99;\n');
    await runGitOk(['add', '-A'], { cwd: externalDir });
    await runGitOk(['commit', '-m', 'external edit'], {
      cwd: externalDir,
      env: commitEnv(IDENTITY),
    });
    await runGitOk(['push', 'origin', branch], { cwd: externalDir });
    const externalTip = await gitPrim.resolveRef(originDir, `refs/heads/${branch}`);

    writeFileSync(join(first.cwd, 'service.ts'), 'export const v = 2;\n');
    await runGitOk(['add', '-A'], { cwd: first.cwd });
    await runGitOk(['commit', '--amend', '-m', 'local conflict amend'], {
      cwd: first.cwd,
      env: commitEnv(IDENTITY),
    });

    await expect(ws.push(first.cwd, branch, null, NO_PUBLICATION)).rejects.toThrow(
      RETRY_PARKED_MARK,
    );
    await expect(ws.prepare(input)).rejects.toThrow(RETRY_PARKED_MARK);
    expect(await gitPrim.resolveRef(originDir, `refs/heads/${branch}`)).toBe(externalTip);
  }, 30_000);

  test('non-task branches never record refs/cairn/published or force-with-lease rewrite history', async () => {
    const localRepo = join(root, 'non-task-local');
    await runGitOk(['clone', originDir, localRepo]);
    await runGitOk(['checkout', '-b', 'feature/custom', 'origin/main'], { cwd: localRepo });
    writeFileSync(join(localRepo, 'service.ts'), 'export const v = 100;\n');
    await runGitOk(['add', '-A'], { cwd: localRepo });
    await runGitOk(['commit', '-m', 'custom commit'], {
      cwd: localRepo,
      env: commitEnv(IDENTITY),
    });
    await gitPrim.push(localRepo, 'feature/custom', null);
    expect(await gitPrim.resolveRef(localRepo, publishedBranchRef('feature/custom'))).toBeNull();

    writeFileSync(join(localRepo, 'service.ts'), 'export const v = 200;\n');
    await runGitOk(['add', '-A'], { cwd: localRepo });
    await runGitOk(['commit', '--amend', '-m', 'custom amend'], {
      cwd: localRepo,
      env: commitEnv(IDENTITY),
    });

    await expect(gitPrim.push(localRepo, 'feature/custom', null)).rejects.toThrow(
      RETRY_PARKED_MARK,
    );
  }, 30_000);
});
