import { afterEach, describe, expect, it } from 'vitest';
import {
  clearGithubAppPermissionsCache,
  getCachedGithubAppPermissions,
  setCachedGithubAppPermissions,
} from '../src/integrations/github-app-permissions-cache.js';

describe('github-app-permissions-cache', () => {
  afterEach(() => {
    clearGithubAppPermissionsCache();
  });

  it('returns cached permissions only for matching db, teamId, token, and strict expiresAt > nowMs', () => {
    const dbA = {};
    const dbB = {};
    const result = {
      missingPermissions: ['contents:write'],
      updatePermissionsUrl: 'https://github.com/settings/installations/1',
    };

    expect(getCachedGithubAppPermissions(dbA, 'team-1', 'tok-1', 1000)).toBeUndefined();

    setCachedGithubAppPermissions(dbA, 'team-1', 'tok-1', 2000, result);

    expect(getCachedGithubAppPermissions(dbA, 'team-1', 'tok-1', 1999)).toEqual(result);
    expect(getCachedGithubAppPermissions(dbA, 'team-1', 'tok-1', 2000)).toBeUndefined();
    expect(getCachedGithubAppPermissions(dbA, 'team-1', 'tok-2', 1500)).toBeUndefined();
    expect(getCachedGithubAppPermissions(dbA, 'team-2', 'tok-1', 1500)).toBeUndefined();
    expect(getCachedGithubAppPermissions(dbB, 'team-1', 'tok-1', 1500)).toBeUndefined();
  });

  it('scopes targeted clear to one (db, teamId) entry and invalidates all entries on global epoch bump', () => {
    const dbA = {};
    const dbB = {};
    const resA1 = { missingPermissions: ['issues:write'] };
    const resA2 = { missingPermissions: ['pull_requests:write'] };
    const resB1 = { missingPermissions: [] };

    setCachedGithubAppPermissions(dbA, 'team-1', 'tok-1', 5000, resA1);
    setCachedGithubAppPermissions(dbA, 'team-2', 'tok-2', 5000, resA2);
    setCachedGithubAppPermissions(dbB, 'team-1', 'tok-1', 5000, resB1);

    clearGithubAppPermissionsCache('team-1', dbA);
    expect(getCachedGithubAppPermissions(dbA, 'team-1', 'tok-1', 1000)).toBeUndefined();
    expect(getCachedGithubAppPermissions(dbA, 'team-2', 'tok-2', 1000)).toEqual(resA2);
    expect(getCachedGithubAppPermissions(dbB, 'team-1', 'tok-1', 1000)).toEqual(resB1);

    clearGithubAppPermissionsCache();
    expect(getCachedGithubAppPermissions(dbA, 'team-2', 'tok-2', 1000)).toBeUndefined();
    expect(getCachedGithubAppPermissions(dbB, 'team-1', 'tok-1', 1000)).toBeUndefined();

    setCachedGithubAppPermissions(dbA, 'team-2', 'tok-2', 6000, resA2);
    expect(getCachedGithubAppPermissions(dbA, 'team-2', 'tok-2', 1000)).toEqual(resA2);
  });
});
