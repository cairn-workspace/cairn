import { describe, expect, it } from 'vitest';
import { HttpError } from '../src/lib/errors.js';
import type { FetchLike } from '../src/lib/fetch-type.js';
import {
  githubAppUserRepos,
  githubRepoReachable,
  githubUserIdentity,
  githubUserRepos,
  isGithubAppUserToken,
} from '../src/lib/github/repos-and-lists.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('github/repos-and-lists', () => {
  it('detects GitHub App user tokens by ghu_ prefix', () => {
    expect(isGithubAppUserToken('ghu_abc123')).toBe(true);
    expect(isGithubAppUserToken('ghp_abc123')).toBe(false);
    expect(isGithubAppUserToken('')).toBe(false);
  });

  it('probes repo reachability, normalizes invalid ids, handles 404, and rethrows 500', async () => {
    const okFetch: FetchLike = async () => jsonResponse({ full_name: 'org/repo', id: 42 });
    expect(await githubRepoReachable(okFetch, 'tok', 'org', 'repo')).toEqual({
      reachable: true,
      fullName: 'org/repo',
      id: 42,
    });

    const badIdFetch: FetchLike = async () => jsonResponse({ full_name: 'org/repo', id: -5 });
    expect(await githubRepoReachable(badIdFetch, null, 'org', 'repo')).toEqual({
      reachable: true,
      fullName: 'org/repo',
      id: null,
    });

    const notFoundFetch: FetchLike = async () => jsonResponse({ message: 'Not Found' }, 404);
    expect(await githubRepoReachable(notFoundFetch, 'tok', 'org', 'missing')).toEqual({
      reachable: false,
      fullName: null,
      id: null,
    });

    const errFetch: FetchLike = async () => jsonResponse({ message: 'Server Error' }, 500);
    await expect(githubRepoReachable(errFetch, 'tok', 'org', 'err')).rejects.toBeInstanceOf(
      HttpError,
    );
  });

  it('lists authenticated user repos, skips malformed rows, and rejects non-array responses', async () => {
    const okFetch: FetchLike = async () =>
      jsonResponse([
        { id: 1, name: 'a', full_name: 'u/a', owner: { login: 'u' }, private: true },
        { id: 'bad', name: 'x', full_name: 'u/x', owner: { login: 'u' } },
        { id: 2, name: 'b', full_name: 'u/b', owner: { login: 'u' }, private: false },
      ]);
    expect(await githubUserRepos(okFetch, 'ghp_1')).toEqual([
      { id: 1, owner: 'u', name: 'a', fullName: 'u/a', isPrivate: true },
      { id: 2, owner: 'u', name: 'b', fullName: 'u/b', isPrivate: false },
    ]);

    const badFetch: FetchLike = async () => jsonResponse({ not: 'an-array' });
    await expect(githubUserRepos(badFetch, 'ghp_1')).rejects.toThrow(
      'github user repos response not an array',
    );
  });

  it('aggregates GitHub App installation repos sorted by pushed_at desc and flags selectionLimited', async () => {
    const appFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('/user/installations?')) {
        return jsonResponse({
          total_count: 1,
          installations: [{ id: 77, repository_selection: 'selected' }],
        });
      }
      if (url.includes('/user/installations/77/repositories')) {
        return jsonResponse({
          total_count: 2,
          repositories: [
            {
              id: 10,
              name: 'older',
              full_name: 'o/older',
              owner: { login: 'o' },
              private: false,
              pushed_at: '2026-01-01T00:00:00Z',
            },
            {
              id: 20,
              name: 'newer',
              full_name: 'o/newer',
              owner: { login: 'o' },
              private: true,
              pushed_at: '2027-01-01T00:00:00Z',
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const res = await githubAppUserRepos(appFetch, 'ghu_1');
    expect(res).toEqual({
      installations: 1,
      selectionLimited: true,
      repos: [
        { id: 20, owner: 'o', name: 'newer', fullName: 'o/newer', isPrivate: true },
        { id: 10, owner: 'o', name: 'older', fullName: 'o/older', isPrivate: false },
      ],
    });
  });

  it('validates authenticated user identity and rejects missing login or invalid id', async () => {
    const okFetch: FetchLike = async () => jsonResponse({ login: 'octocat', id: 7, name: 'Octo' });
    expect(await githubUserIdentity(okFetch, 'tok')).toEqual({
      login: 'octocat',
      id: 7,
      name: 'Octo',
    });

    const noNameFetch: FetchLike = async () => jsonResponse({ login: 'octocat', id: 7 });
    expect(await githubUserIdentity(noNameFetch, 'tok')).toEqual({
      login: 'octocat',
      id: 7,
      name: null,
    });

    const badFetch: FetchLike = async () => jsonResponse({ login: 'octocat', id: 0 });
    await expect(githubUserIdentity(badFetch, 'tok')).rejects.toThrow(
      'github user response missing identity',
    );
  });
});
