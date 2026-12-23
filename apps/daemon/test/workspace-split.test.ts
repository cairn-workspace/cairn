import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import * as workspacePaths from '../src/workspace/paths.js';
import * as workspacePrepare from '../src/workspace/prepare.js';
import * as workspaceReclaim from '../src/workspace/reclaim.js';
import * as workspaceSetupEnv from '../src/workspace/setup-env.js';
import * as workspace from '../src/workspace.js';

const EXPECTED_MODULES = ['paths.ts', 'setup-env.ts', 'prepare.ts', 'reclaim.ts'] as const;

describe('workspace responsibility split (#6220)', () => {
  test('keeps workspace.ts concise and split into focused modules', () => {
    const source = readFileSync(new URL('../src/workspace.ts', import.meta.url), 'utf8');
    const lineCount = source.split('\n').length;
    expect(lineCount).toBeLessThanOrEqual(350);
    for (const mod of EXPECTED_MODULES) {
      const url = new URL(`../src/workspace/${mod}`, import.meta.url);
      expect(existsSync(url)).toBe(true);
    }
  });

  test('preserves all public exports from workspace.ts', () => {
    expect(typeof workspace.WorkspaceManager).toBe('function');
    expect(typeof workspace.localRepoUnreachableMessage).toBe('function');
    expect(typeof workspace.repoLabel).toBe('function');
    expect(workspacePaths.CONV_DIR_PATTERN).toBeInstanceOf(RegExp);
    expect(typeof workspacePaths.DEFAULT_UNPUSHED_RECLAIM_GRACE_MS).toBe('number');
    expect(typeof workspacePaths.DEFAULT_DIRTY_RECLAIM_GRACE_MS).toBe('number');
    expect(typeof workspace.DEFAULT_ORPHAN_SWEEP_TTL_MS).toBe('number');
    expect(typeof workspace.KEEP_LOG_DEDUP_MS).toBe('number');
  });

  test('exposes expected entrypoints across split modules', () => {
    expect(typeof workspacePaths.assertLocalRepoAccessible).toBe('function');
    expect(typeof workspacePaths.isWorktreeDir).toBe('function');
    expect(typeof workspacePaths.isReadonlyExportDir).toBe('function');
    expect(typeof workspacePaths.baseRepoDirFromCommonGitDir).toBe('function');
    expect(typeof workspaceSetupEnv.applyWorktreeEnvAndIncludes).toBe('function');
    expect(typeof workspaceSetupEnv.runWorkspaceHookStage).toBe('function');
    expect(typeof workspaceSetupEnv.commitWorktreeAll).toBe('function');
    expect(typeof workspaceSetupEnv.mergeWorktreeDefaultBranch).toBe('function');
    expect(typeof workspacePrepare.prepareWorktreeWorkspace).toBe('function');
    expect(typeof workspaceReclaim.cleanupOrphanWorkspaces).toBe('function');
    expect(typeof workspaceReclaim.reclaimFinishedWorkspaces).toBe('function');
    expect(typeof workspaceReclaim.reclaimArchivedProjectRepos).toBe('function');
    expect(typeof workspaceReclaim.removeStaleWorktree).toBe('function');
  });
});
