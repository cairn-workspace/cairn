import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { commitEnv, runGit } from '../src/git.js';
import { createDaemonLogger } from '../src/log.js';
import { MachineApiError } from '../src/machine-client.js';
import { appendAtNextOarSeq, workspaceGitReceipt } from '../src/oar-git-receipt.js';
import { WorkspaceManager } from '../src/workspace.js';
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
