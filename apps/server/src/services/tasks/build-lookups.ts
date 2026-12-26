import { type GithubRepoRef, type StepKind, uiText } from '@cairn/shared';
import { githubRepoOfProject, projectOfTodo } from '../projects/git.js';
import type { BuildDeps } from './build-core.js';

export const INFO_CARD_MERGE_REFUSAL = uiText('zh', 'gate.merge_refusal.info_card');

export function githubPrOf(
  deps: BuildDeps,
  todoRow: { projectId: string | null | undefined; teamId: string },
  prNumber: number | null,
): { repoRef: GithubRepoRef; prNumber: number } | null {
  if (prNumber === null) return null;
  const repoRef = githubRepoOfProject(projectOfTodo(deps.db, todoRow));
  return repoRef === null ? null : { repoRef, prNumber };
}

export const STEP_KIND_TEXT: Record<StepKind, string> = {
  plan: uiText('zh', 'step.kind.plan'),
  build: uiText('zh', 'step.kind.build'),
  session: uiText('zh', 'step.kind.session'),
  merge: uiText('zh', 'step.kind.merge'),
  chief: uiText('zh', 'step.kind.chief'),
  review: uiText('zh', 'step.kind.review'),
  verify: uiText('zh', 'step.kind.verify'),
};
