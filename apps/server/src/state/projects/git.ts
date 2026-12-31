export { isGithubRepoRef } from '@cairn/shared';
export { readBranches } from './git-read-ops.js';
export {
  activeTeamGithubRepos,
  expandHomePath,
  githubCloneUrl,
  githubRepoOfProject,
  hostedCloneUrl,
  projectOfTodo,
  projectRepoRef,
  type RepoCtx,
  readLocalCheckoutOriginUrl,
  removeHostedRepoDir,
  repoDirFor,
  repositoriesOfProjectRow,
  toProjectRecord,
  validateLocalRepoPath,
  validateRemoteLocalRepoPath,
} from './git-repo-ref.js';
