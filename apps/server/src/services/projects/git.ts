export { isGithubRepoRef } from '@cairn/shared';
export { parseUnifiedDiff, readBranches, readFile, readFiles } from './git-read-ops.js';
export {
  activeTeamGithubRepos,
  expandHomePath,
  githubCloneUrl,
  githubRepoOfProject,
  hostedCloneUrl,
  type ProjectRow,
  projectOfTodo,
  projectRepoRef,
  type RepoCtx,
  readLocalCheckoutOriginUrl,
  removeHostedRepoDir,
  repoDirFor,
  toProjectRecord,
  validateLocalRepoPath,
  validateRemoteLocalRepoPath,
} from './git-repo-ref.js';
