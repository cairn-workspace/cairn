import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import * as projectsGit from '../src/services/projects/git.js';

const projectsDir = resolve(import.meta.dirname, '../src/services/projects');

function countLines(filePath: string): number {
  const text = readFileSync(filePath, 'utf8');
  if (text === '') return 0;
  const breaks = text.split('\n').length - 1;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

describe('projects git service split contract (#6262)', () => {
  test('keeps git.ts as a thin facade and bounds each domain sub-module', () => {
    expect(countLines(join(projectsDir, 'git.ts'))).toBeLessThanOrEqual(60);
    const subModules = ['git-repo-ref.ts', 'git-read-source.ts', 'git-read-ops.ts'];
    for (const file of subModules) {
      expect(countLines(join(projectsDir, file)), file).toBeLessThanOrEqual(500);
    }
  });

  test('preserves all public runtime exports on projects/git.ts', () => {
    const expectedExports = [
      'repoDirFor',
      'removeHostedRepoDir',
      'projectOfTodo',
      'hostedCloneUrl',
      'projectRepoRef',
      'githubRepoOfProject',
      'githubCloneUrl',
      'activeTeamGithubRepos',
      'expandHomePath',
      'validateLocalRepoPath',
      'validateRemoteLocalRepoPath',
      'readLocalCheckoutOriginUrl',
      'toProjectRecord',
      'isGithubRepoRef',
      'readFiles',
      'readFile',
      'readBranches',
      'parseUnifiedDiff',
    ] as const;
    for (const key of expectedExports) {
      expect(key in projectsGit, `missing export: ${key}`).toBe(true);
    }
  });
});
