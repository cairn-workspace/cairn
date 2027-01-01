import { describe, expect, it } from 'vitest';
import { findMatchingGithubPrUrl, parseGithubPrUrl } from '../src/lib/github-pr-url.js';

describe('github-pr-url', () => {
  it('returns null for missing, blank, non-PR, or non-positive PR URLs', () => {
    expect(parseGithubPrUrl(null)).toBeNull();
    expect(parseGithubPrUrl(undefined)).toBeNull();
    expect(parseGithubPrUrl('')).toBeNull();
    expect(parseGithubPrUrl('   \t\n  ')).toBeNull();
    expect(parseGithubPrUrl('https://github.com/acme/demo/issues/42')).toBeNull();
    expect(parseGithubPrUrl('https://gitlab.com/acme/demo/pull/42')).toBeNull();
    expect(parseGithubPrUrl('https://github.com/acme/demo/pull/0')).toBeNull();
  });

  it('parses valid PR URLs, strips .git suffix, normalizes scheme and case, and resets regex state', () => {
    const first = parseGithubPrUrl('http://github.com/Acme-Org/My.Repo.GIT/pull/123/files');
    expect(first).toEqual({
      owner: 'Acme-Org',
      repo: 'My.Repo',
      prNumber: 123,
      fullName: 'acme-org/my.repo',
      url: 'https://github.com/Acme-Org/My.Repo/pull/123',
    });

    const second = parseGithubPrUrl('https://github.com/Acme-Org/My.Repo/pull/1');
    expect(second).toEqual({
      owner: 'Acme-Org',
      repo: 'My.Repo',
      prNumber: 1,
      fullName: 'acme-org/my.repo',
      url: 'https://github.com/Acme-Org/My.Repo/pull/1',
    });
  });

  it('finds the first matching PR URL case-insensitively while skipping other repos and pull/0', () => {
    expect(findMatchingGithubPrUrl(null, { owner: 'acme', repo: 'demo' })).toBeNull();
    expect(findMatchingGithubPrUrl('   ', { owner: 'acme', repo: 'demo' })).toBeNull();

    const text = [
      'Other repo: https://github.com/other/demo/pull/9',
      'Invalid zero: https://github.com/ACME/DEMO/pull/0',
      'Target: http://github.com/Acme/Demo.git/pull/77#discussion',
      'Later target: https://github.com/acme/demo/pull/88',
    ].join('\n');

    expect(findMatchingGithubPrUrl(text, { owner: 'acme', repo: 'demo' })).toEqual({
      owner: 'Acme',
      repo: 'Demo',
      prNumber: 77,
      fullName: 'acme/demo',
      url: 'https://github.com/Acme/Demo/pull/77',
    });

    expect(
      findMatchingGithubPrUrl('https://github.com/other/repo/pull/5', {
        owner: 'acme',
        repo: 'demo',
      }),
    ).toBeNull();
  });
});
