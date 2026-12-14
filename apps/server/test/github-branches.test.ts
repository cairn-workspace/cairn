import { describe, expect, test } from 'vitest';
import { githubBranches } from '../src/lib/github-branches.js';

describe('githubBranches', () => {
  test('deduplicates repeated branch names while preserving order and default flag', async () => {
    const result = await githubBranches(
      async (url) => {
        const body = String(url).includes('/branches?')
          ? [{ name: 'main' }, { name: 'dev' }, { name: 'main' }, { name: 'dev' }]
          : { default_branch: 'main' };
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      },
      null,
      { owner: 'o', repo: 'r' },
    );

    expect(result.defaultBranch).toBe('main');
    expect(result.branches).toEqual([
      { name: 'main', isDefault: true },
      { name: 'dev', isDefault: false },
    ]);
  });
});
