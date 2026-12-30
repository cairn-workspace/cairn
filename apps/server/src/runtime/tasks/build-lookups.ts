import type { GithubRepoRef } from '@cairn/shared';
import { githubRepoOfProject, projectOfTodo } from '../../state/projects/git.js';
import type { BuildDeps } from './build-core.js';

export function githubPrOf(
  deps: BuildDeps,
  todoRow: { projectId: string | null | undefined; teamId: string },
  prNumber: number | null,
): { repoRef: GithubRepoRef; prNumber: number } | null {
  if (prNumber === null) return null;
  const repoRef = githubRepoOfProject(projectOfTodo(deps.db, todoRow));
  return repoRef === null ? null : { repoRef, prNumber };
}
