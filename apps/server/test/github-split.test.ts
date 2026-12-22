import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import * as clientMod from '../src/lib/github/client.js';
import * as gateRawMod from '../src/lib/github/gate-raw.js';
import * as oauthMod from '../src/lib/github/oauth.js';
import * as pullsMod from '../src/lib/github/pulls.js';
import * as reposMod from '../src/lib/github/repos-and-lists.js';
import * as github from '../src/lib/github.js';

const EXPECTED_SUBMODULES = [
  'client.ts',
  'pulls.ts',
  'repos-and-lists.ts',
  'gate-raw.ts',
  'oauth.ts',
];

describe('github.ts domain split', () => {
  test('splits github.ts into focused domain submodules with a slim barrel facade', () => {
    const facadePath = resolve(import.meta.dirname, '../src/lib/github.ts');
    const facadeLines = readFileSync(facadePath, 'utf8').split('\n').length;
    expect(facadeLines).toBeLessThanOrEqual(120);

    for (const name of EXPECTED_SUBMODULES) {
      const filePath = resolve(import.meta.dirname, `../src/lib/github/${name}`);
      expect(existsSync(filePath)).toBe(true);
      const lines = readFileSync(filePath, 'utf8').split('\n').length;
      expect(lines).toBeGreaterThan(50);
      expect(lines).toBeLessThanOrEqual(600);
    }
  });

  test('re-exports exact same public runtime references from domain submodules', () => {
    expect(github.parseMaybeJson).toBe(clientMod.parseMaybeJson);
    expect(github.createOctokit).toBe(clientMod.createOctokit);
    expect(github.GithubRateLimitedError).toBe(clientMod.GithubRateLimitedError);
    expect(github.paginateOctokit).toBe(clientMod.paginateOctokit);

    expect(github.githubPullState).toBe(pullsMod.githubPullState);
    expect(github.isFullSha).toBe(pullsMod.isFullSha);
    expect(github.hasPullFields).toBe(pullsMod.hasPullFields);
    expect(github.isOwnPull).toBe(pullsMod.isOwnPull);
    expect(github.githubPull).toBe(pullsMod.githubPull);
    expect(github.WRITE_AUTHOR_ASSOCIATIONS).toBe(pullsMod.WRITE_AUTHOR_ASSOCIATIONS);
    expect(github.githubBranchPulls).toBe(pullsMod.githubBranchPulls);
    expect(github.githubMergePull).toBe(pullsMod.githubMergePull);
    expect(github.githubPullPanel).toBe(pullsMod.githubPullPanel);
    expect(github.githubCommitCheckRuns).toBe(pullsMod.githubCommitCheckRuns);

    expect(github.githubRepoReachable).toBe(reposMod.githubRepoReachable);
    expect(github.isGithubAppUserToken).toBe(reposMod.isGithubAppUserToken);
    expect(github.githubUserRepos).toBe(reposMod.githubUserRepos);
    expect(github.githubAppUserRepos).toBe(reposMod.githubAppUserRepos);
    expect(github.githubUserIdentity).toBe(reposMod.githubUserIdentity);
    expect(github.githubUserHasInstallation).toBe(reposMod.githubUserHasInstallation);
    expect(github.githubListIssues).toBe(reposMod.githubListIssues);
    expect(github.githubListPulls).toBe(reposMod.githubListPulls);
    expect(github.githubListWorkflowRuns).toBe(reposMod.githubListWorkflowRuns);

    expect(github.githubBranchRaw).toBe(gateRawMod.githubBranchRaw);
    expect(github.githubBranchRulesRaw).toBe(gateRawMod.githubBranchRulesRaw);
    expect(github.githubCheckRunsRaw).toBe(gateRawMod.githubCheckRunsRaw);
    expect(github.githubCombinedStatusRaw).toBe(gateRawMod.githubCombinedStatusRaw);

    expect(github.refreshOAuthAccessToken).toBe(oauthMod.refreshOAuthAccessToken);
    expect(github.exchangeOAuthCode).toBe(oauthMod.exchangeOAuthCode);
  });

  test('preserves pure helper behavior', () => {
    expect(github.parseMaybeJson('{"a":1}')).toEqual({ ok: true, data: { a: 1 } });
    expect(github.parseMaybeJson('{bad')).toEqual({ ok: false });
    expect(github.isFullSha('a'.repeat(40))).toBe(true);
    expect(github.isFullSha('abc')).toBe(false);
    expect(github.isGithubAppUserToken('ghu_abc')).toBe(true);
    expect(github.isGithubAppUserToken('gho_abc')).toBe(false);
    const err = new github.GithubRateLimitedError('https://api.github.com/x', 403, 123, null);
    expect(err.name).toBe('GithubRateLimitedError');
    expect(err.resetAt).toBe(123);
  });
});
