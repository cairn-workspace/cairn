import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';

const DAEMON_SRC_ROOT = new URL('../src/', import.meta.url).pathname;

interface BoundaryRule {
  readonly id: string;
  readonly pattern: RegExp;
  readonly allowlist: ReadonlySet<string>;
}

const BOUNDARY_RULES: readonly BoundaryRule[] = [
  {
    id: 'raw-git-worktree-command',
    pattern: /['"]worktree['"]\s*,/,
    allowlist: new Set([
      'git/inspect.ts',
      'git/worktree.ts',
      'runtime/oar/helper-crew/git-workspace.ts',
    ]),
  },
  {
    id: 'raw-git-dir-plumbing',
    pattern: /--(?:git-common-dir|absolute-git-dir|git-dir|git-path)\b/,
    allowlist: new Set(['git/inspect.ts', 'base-branch-guard.ts', 'machine-oar-runner.ts']),
  },
  {
    id: 'raw-dot-git-path-probe',
    pattern: /join\([^)]*['"]\.git['"]\)/,
    allowlist: new Set([
      'workspace/paths.ts',
      'backend/repo-cache-backfill.ts',
      'runtime/oar/helper-crew/git-workspace.ts',
    ]),
  },
  {
    id: 'raw-dot-git-literal',
    pattern: /['"]\.git['"]/,
    allowlist: new Set([
      'workspace/paths.ts',
      'backend/repo-cache-backfill.ts',
      'workspace-include.ts',
      'skills-mcp-sync/skills-directory.ts',
      'skills-mcp-sync/fs-and-hash.ts',
      'runtime/oar/helper-crew/git-workspace.ts',
    ]),
  },
  {
    id: 'raw-base-repo-dir',
    pattern: /\bbaseRepoDir\b/,
    allowlist: new Set([
      'workspace/paths.ts',
      'workspace/prepare.ts',
      'workspace/reclaim.ts',
      'workspace/worktree-catalog.ts',
      'workspace-include.ts',
    ]),
  },
  {
    id: 'raw-worktrees-dir-path',
    pattern: /join\([^)]*['"]worktrees['"]\)|['"]\/worktrees['"]/,
    allowlist: new Set([]),
  },
  {
    id: 'raw-git-diff-head',
    pattern: /\[\s*['"]diff['"]\s*,\s*['"]HEAD['"]\s*\]/,
    allowlist: new Set(['git/inspect.ts']),
  },
  {
    id: 'raw-git-checkout-reset-branch',
    pattern: /\[\s*['"]checkout['"]\s*,\s*['"]-B['"]/,
    allowlist: new Set(['git/worktree.ts']),
  },
  {
    id: 'raw-git-for-each-ref',
    pattern: /\[\s*['"]for-each-ref['"]/,
    allowlist: new Set(['git/inspect.ts', 'git/worktree.ts']),
  },
];

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if (entry.isFile() && /\.(?:ts|mts|cts)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

function scanViolations(): string[] {
  const violations: string[] = [];
  for (const file of collectTsFiles(DAEMON_SRC_ROOT)) {
    const rel = relative(DAEMON_SRC_ROOT, file).replace(/\\/g, '/');
    const lines = readFileSync(file, 'utf8').split('\n');
    for (const rule of BOUNDARY_RULES) {
      if (rule.allowlist.has(rel)) continue;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        if (!rule.pattern.test(line)) continue;
        violations.push(`${rule.id}: ${rel}:${i + 1}: ${line.trim()}`);
      }
    }
  }
  return violations;
}

describe('WorktreeOps / workspace / git boundary (#6203)', () => {
  test('keeps direct .git, baseRepoDir, and raw git worktree plumbing inside boundary modules', () => {
    expect(scanViolations()).toEqual([]);
  });

  test('keeps base-branch-guard TypeScript code off raw rev-parse --git-common-dir', () => {
    const source = readFileSync(join(DAEMON_SRC_ROOT, 'base-branch-guard.ts'), 'utf8');
    const hookEnd = source.indexOf('function shellQuote');
    const tsBody = hookEnd === -1 ? source : source.slice(hookEnd);
    expect(tsBody).not.toMatch(/--git-common-dir/);
    expect(tsBody).not.toMatch(/\brunGit\b/);
    expect(tsBody).toMatch(/gitPrim\.commonGitDir/);
  });

  test('keeps workspace/prepare.ts, workspace/reclaim.ts, and workspace/setup-env.ts free of raw .git joins', () => {
    for (const rel of ['workspace/prepare.ts', 'workspace/reclaim.ts', 'workspace/setup-env.ts']) {
      const source = readFileSync(join(DAEMON_SRC_ROOT, rel), 'utf8');
      expect(source, rel).not.toMatch(/join\([^)]*['"]\.git['"]\)/);
    }
  });
});
