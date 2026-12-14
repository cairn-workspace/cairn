import type { GithubRepoRef, ProjectBranchesResponse } from '@cairn/shared';
import { RequestError } from 'octokit';
import { z } from 'zod';
import { HttpError } from './errors.js';
import { createOctokit, type FetchLike, paginateOctokit, parseMaybeJson } from './github.js';
import { type GithubAccessTokenReason, githubAccessHint } from './github-access-hint.js';

const repositorySchema = z.object({ default_branch: z.string().min(1).nullable() });
const branchesSchema = z.array(z.object({ name: z.string().min(1) }));
const BRANCHES_PER_PAGE = 100;
const MAX_BRANCH_PAGES = 10_000;

export interface GithubBranchesAccess {
  tokenReason?: GithubAccessTokenReason | null | undefined;
  installUrl?: string | null | undefined;
}

export async function githubBranches(
  fetchImpl: FetchLike,
  token: string | null,
  ref: GithubRepoRef,
  access?: GithubBranchesAccess,
): Promise<ProjectBranchesResponse> {
  const octokit = createOctokit(fetchImpl, token);
  const read = async (fn: () => Promise<{ data: unknown }>): Promise<unknown> => {
    try {
      const response = await fn();
      const parsed = parseMaybeJson(response.data);
      if (!parsed.ok) throw new HttpError(502, 'Unable to read GitHub branches');
      return parsed.data;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof RequestError) {
        if (error.status === 401 || error.status === 403 || error.status === 404) {
          const hint = githubAccessHint(
            {
              owner: ref.owner,
              repo: ref.repo,
              token,
              tokenReason: access?.tokenReason,
              installUrl: access?.installUrl,
            },
            error.status,
          );
          throw new HttpError(
            error.status === 404 ? 404 : error.status,
            `Unable to read GitHub branches for ${ref.owner}/${ref.repo}; ${hint}`,
          );
        }
      }
      throw new HttpError(502, 'Unable to read GitHub branches');
    }
  };
  const repository = repositorySchema.safeParse(
    await read(() => octokit.rest.repos.get({ owner: ref.owner, repo: ref.repo })),
  );
  if (!repository.success) throw new HttpError(502, 'Invalid GitHub repository response');
  const defaultBranch = repository.data.default_branch;
  const paged = await paginateOctokit(
    MAX_BRANCH_PAGES,
    (page) =>
      read(() =>
        octokit.rest.repos.listBranches({
          owner: ref.owner,
          repo: ref.repo,
          per_page: BRANCHES_PER_PAGE,
          page,
        }),
      ),
    (raw) => {
      const result = branchesSchema.safeParse(raw);
      if (!result.success) throw new HttpError(502, 'Invalid GitHub branches response');
      return {
        items: result.data.map(({ name }) => ({ name, isDefault: name === defaultBranch })),
        hasMore: result.data.length >= BRANCHES_PER_PAGE,
      };
    },
  );
  const seen = new Set<string>();
  const branches = paged.filter((branch) => {
    if (seen.has(branch.name)) return false;
    seen.add(branch.name);
    return true;
  });
  return { defaultBranch, branches };
}
