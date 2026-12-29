import {
  TEST_MERGE_MAX_COMMITS,
  TEST_MERGE_MAX_FILES,
  type WorkspaceTestMergeResult,
  type WorkspaceTestMergeSource,
} from '@cairn/shared';
import { gitFailureMessage, machineGitEnv, runGit } from './git.js';

const FETCH_TIMEOUT_MS = 120_000;
const READ_TIMEOUT_MS = 30_000;

function lines(text: string, limit: number): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(0, limit);
}

async function treeShaOf(root: string, ref: string): Promise<string | null> {
  const result = await runGit(['rev-parse', '--verify', `${ref}^{tree}`], {
    cwd: root,
    timeoutMs: READ_TIMEOUT_MS,
  });
  const sha = result.stdout.trim();
  return result.code === 0 && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

async function isTreeContained(
  root: string,
  baseSha: string,
  mergedTreeSha: string,
): Promise<boolean> {
  if (!/^[0-9a-f]{40}$/.test(mergedTreeSha)) return false;
  const baseTree = await treeShaOf(root, baseSha);
  if (baseTree === null || mergedTreeSha !== baseTree) return false;
  const mergeBase = (
    await runGit(['merge-base', baseSha, 'HEAD'], { cwd: root, timeoutMs: READ_TIMEOUT_MS })
  ).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(mergeBase)) return false;
  const [headTree, mergeBaseTree] = await Promise.all([
    treeShaOf(root, 'HEAD'),
    treeShaOf(root, mergeBase),
  ]);
  return headTree !== null && mergeBaseTree !== null && headTree !== mergeBaseTree;
}

export async function testMergeWorkspace(
  root: string,
  baseBranch: string,
  source: WorkspaceTestMergeSource,
): Promise<WorkspaceTestMergeResult> {
  const remote = source.kind === 'origin' ? 'origin' : source.path;
  const fetched = await runGit(
    ['fetch', '--no-tags', '--end-of-options', remote, `refs/heads/${baseBranch}`],
    { cwd: root, env: machineGitEnv(), timeoutMs: FETCH_TIMEOUT_MS },
  );
  if (fetched.code !== 0) {
    return {
      status: 'unavailable',
      detail: gitFailureMessage('fetch', fetched, FETCH_TIMEOUT_MS).slice(0, 500),
    };
  }
  const base = await runGit(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], {
    cwd: root,
    timeoutMs: READ_TIMEOUT_MS,
  });
  const baseSha = base.stdout.trim();
  if (base.code !== 0 || !/^[0-9a-f]{40}$/.test(baseSha)) {
    return { status: 'unavailable', detail: 'base branch did not resolve' };
  }
  const contained = await runGit(['merge-base', '--is-ancestor', 'HEAD', baseSha], {
    cwd: root,
    timeoutMs: READ_TIMEOUT_MS,
  });
  if (contained.code === 0) return { status: 'contained', baseSha };
  const merged = await runGit(
    ['merge-tree', '--write-tree', '--name-only', '--no-messages', baseSha, 'HEAD'],
    { cwd: root, timeoutMs: READ_TIMEOUT_MS },
  );
  if (merged.code === 0) {
    const mergedTree = merged.stdout.split('\n')[0]?.trim() ?? '';
    if (await isTreeContained(root, baseSha, mergedTree)) {
      return { status: 'contained', baseSha };
    }
    return { status: 'clean', baseSha };
  }
  if (merged.code !== 1) {
    return {
      status: 'unavailable',
      detail: gitFailureMessage('merge-tree', merged, READ_TIMEOUT_MS).slice(0, 500),
    };
  }
  const files = lines(merged.stdout, TEST_MERGE_MAX_FILES + 1).slice(1);
  if (files.length === 0) return { status: 'unavailable', detail: 'conflict without files' };
  const mergeBase = (
    await runGit(['merge-base', baseSha, 'HEAD'], { cwd: root, timeoutMs: READ_TIMEOUT_MS })
  ).stdout.trim();
  const since = /^[0-9a-f]{40}$/.test(mergeBase) ? `${mergeBase}..${baseSha}` : baseSha;
  const [commits, changed] = await Promise.all([
    runGit(['log', '--no-merges', '--format=%s', `-n${TEST_MERGE_MAX_COMMITS}`, since], {
      cwd: root,
      timeoutMs: READ_TIMEOUT_MS,
    }),
    /^[0-9a-f]{40}$/.test(mergeBase)
      ? runGit(['diff', '--name-only', mergeBase, baseSha], {
          cwd: root,
          timeoutMs: READ_TIMEOUT_MS,
        })
      : Promise.resolve(null),
  ]);
  return {
    status: 'conflict',
    baseSha,
    files,
    mainFiles: lines(changed?.stdout ?? '', TEST_MERGE_MAX_FILES),
    mainCommits: lines(commits.stdout, TEST_MERGE_MAX_COMMITS).map((subject) =>
      subject.slice(0, 300),
    ),
  };
}
