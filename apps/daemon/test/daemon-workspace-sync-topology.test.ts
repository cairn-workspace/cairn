import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const daemonSrcDir = join(repoRoot, 'apps/daemon/src');

describe('daemon workspace/ and sync/ bucket topology (#8186)', () => {
  it('places workspace, git, git-receipt, and sync modules in their frozen buckets and burns down ratchets/daemon.json', () => {
    const expectedFiles = [
      'workspace/index.ts',
      'workspace/deps-template.ts',
      'workspace/disk.ts',
      'workspace/file-read.ts',
      'workspace/hooks.ts',
      'workspace/include.ts',
      'workspace/port-allocator.ts',
      'workspace/test-merge.ts',
      'workspace/base-branch-guard.ts',
      'workspace/local-merge.ts',
      'workspace/merge-decision.ts',
      'workspace/git-credential.ts',
      'workspace/github-probe.ts',
      'workspace/github-push-probe.ts',
      'workspace/git/index.ts',
      'workspace/git/exec.ts',
      'workspace/git/inspect.ts',
      'workspace/git/publish.ts',
      'workspace/git/worktree.ts',
      'workspace/git-receipt/index.ts',
      'workspace/git-receipt/build-receipt.ts',
      'workspace/git-receipt/custom-ship.ts',
      'workspace/git-receipt/remote-git.ts',
      'workspace/git-receipt/remote-landing.ts',
      'sync/index.ts',
      'sync/fs-and-hash.ts',
      'sync/instructions-and-cleanup.ts',
      'sync/mcp-and-converge.ts',
      'sync/skills-directory.ts',
      'sync/mcp-checks.ts',
      'sync/mcp-programs.ts',
      'sync/mcp-proxy-cli.ts',
    ];
    for (const rel of expectedFiles) {
      expect(existsSync(join(daemonSrcDir, rel)), `missing ${rel}`).toBe(true);
    }

    const retiredPaths = [
      'workspace.ts',
      'workspace-deps-template.ts',
      'workspace-disk.ts',
      'workspace-file-read.ts',
      'workspace-hooks.ts',
      'workspace-include.ts',
      'workspace-port-allocator.ts',
      'workspace-test-merge.ts',
      'base-branch-guard.ts',
      'local-merge.ts',
      'merge-decision.ts',
      'oar-git-credential.ts',
      'github-probe.ts',
      'github-push-probe.ts',
      'git',
      'git.ts',
      'oar-git-receipt',
      'oar-git-receipt.ts',
      'skills-mcp-sync',
      'skills-mcp-sync.ts',
      'mcp-checks.ts',
      'mcp-programs.ts',
      'mcp-proxy-cli.ts',
    ];
    for (const rel of retiredPaths) {
      expect(existsSync(join(daemonSrcDir, rel)), `retired path still exists: ${rel}`).toBe(false);
    }

    const ratchet = JSON.parse(
      readFileSync(join(repoRoot, 'scripts/gates/architecture/ratchets/daemon.json'), 'utf8'),
    ) as { unplacedRootFiles: string[]; legacyDirs: string[] };
    for (const dir of ['git', 'oar-git-receipt', 'self-update', 'skills-mcp-sync']) {
      expect(ratchet.legacyDirs).not.toContain(dir);
    }
    for (const file of ['workspace.ts', 'git.ts', 'oar-git-receipt.ts', 'skills-mcp-sync.ts']) {
      expect(ratchet.unplacedRootFiles).not.toContain(file);
    }
  });
});
