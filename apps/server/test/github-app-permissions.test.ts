import { describe, expect, test } from 'vitest';
import {
  findMissingAppPermissions,
  githubAppUpdatePermissionsUrl,
  REQUIRED_APP_PERMISSIONS,
} from '../src/integrations/github-app-token.js';
import { upsertGithubConnection } from '../src/integrations/github-connection.js';
import type { FetchLike } from '../src/lib/github.js';
import { bootServer, req } from './helpers.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('GitHub App required permissions and on-demand detection (#8931)', () => {
  test('centralizes REQUIRED_APP_PERMISSIONS including actions, checks, statuses, and org issue_fields', () => {
    expect(REQUIRED_APP_PERMISSIONS.actions).toBe('read');
    expect(REQUIRED_APP_PERMISSIONS.checks).toBe('read');
    expect(REQUIRED_APP_PERMISSIONS.statuses).toBe('read');
    expect(REQUIRED_APP_PERMISSIONS.issue_fields).toBe('read');

    const personalMissing = findMissingAppPermissions(
      {
        actions: 'read',
        checks: 'read',
        contents: 'write',
        issues: 'write',
        metadata: 'read',
        pull_requests: 'write',
        statuses: 'read',
        workflows: 'write',
      },
      { isOrganization: false },
    );
    expect(personalMissing).toEqual([]);

    const orgMissing = findMissingAppPermissions(
      {
        actions: 'read',
        checks: 'read',
        contents: 'write',
        issues: 'write',
        metadata: 'read',
        pull_requests: 'write',
        statuses: 'read',
        workflows: 'write',
      },
      { isOrganization: true },
    );
    expect(orgMissing).toEqual(['issue_fields:read']);

    expect(
      githubAppUpdatePermissionsUrl(
        { id: 42, targetType: 'Organization', accountLogin: 'acme-corp' },
        { slug: 'cairnwright' },
      ),
    ).toBe(
      'https://github.com/organizations/acme-corp/settings/installations/42/permissions/update',
    );

    expect(
      githubAppUpdatePermissionsUrl(
        { id: 99, targetType: 'User', accountLogin: 'octocat' },
        { slug: 'cairnwright' },
      ),
    ).toBe('https://github.com/settings/installations/99/permissions/update');
  });

  test('GET /api/teams/:id/github/connection checks installation permissions on demand with short cache and returns missingPermissions + updatePermissionsUrl', async () => {
    let installationCalls = 0;
    const githubFetch: FetchLike = async (url) => {
      if (String(url).includes('/user/installations')) {
        installationCalls += 1;
        return jsonResponse({
          total_count: 1,
          installations: [
            {
              id: 777,
              app_slug: 'cairnwright',
              target_type: 'Organization',
              account: { login: 'acme-org' },
              permissions: {
                contents: 'write',
                issues: 'write',
                metadata: 'read',
                pull_requests: 'write',
                workflows: 'write',
              },
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const s = bootServer({ githubFetch });
    try {
      upsertGithubConnection(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          login: 'octocat',
          accessToken: 'ghu_test_app_user_token_12345',
          scope: '',
        },
      );

      const first = await req(s.app, 'GET', `/api/teams/${s.team.id}/github/connection`);
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as Record<string, unknown>;
      expect(firstBody.connected).toBe(true);
      expect(firstBody.missingPermissions).toEqual([
        'actions:read',
        'checks:read',
        'issue_fields:read',
        'statuses:read',
      ]);
      expect(firstBody.updatePermissionsUrl).toBe(
        'https://github.com/organizations/acme-org/settings/installations/777/permissions/update',
      );
      expect(installationCalls).toBe(1);

      const second = await req(s.app, 'GET', `/api/teams/${s.team.id}/github/connection`);
      expect(second.status).toBe(200);
      expect(installationCalls).toBe(1);

      const refreshed = await req(
        s.app,
        'GET',
        `/api/teams/${s.team.id}/github/connection?refresh=1`,
      );
      expect(refreshed.status).toBe(200);
      expect(refreshed.headers.get('cache-control')).toBe('private, no-cache');
      expect(installationCalls).toBe(2);
    } finally {
      s.dispose();
    }
  });

  test('GET /api/github/repos 403 attaches missingPermissions and updatePermissionsUrl', async () => {
    const githubFetch: FetchLike = async (url) => {
      if (String(url).includes('/user/installations') && !String(url).includes('/repositories')) {
        return jsonResponse({
          total_count: 1,
          installations: [
            {
              id: 555,
              app_slug: 'cairnwright',
              target_type: 'User',
              account: { login: 'octocat' },
              permissions: {
                contents: 'write',
                issues: 'write',
                metadata: 'read',
                pull_requests: 'write',
                workflows: 'write',
              },
            },
          ],
        });
      }
      if (String(url).includes('/repositories')) {
        return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
      }
      return jsonResponse({}, 404);
    };

    const s = bootServer({ githubFetch });
    try {
      upsertGithubConnection(
        { db: s.db, box: s.secretBox },
        {
          teamId: s.team.id,
          login: 'octocat',
          accessToken: 'ghu_test_app_user_token_403',
          scope: '',
        },
      );

      const res = await req(s.app, 'GET', `/api/github/repos?teamId=${s.team.id}`);
      expect(res.status).toBe(403);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.missingPermissions).toEqual(['actions:read', 'checks:read', 'statuses:read']);
      expect(body.updatePermissionsUrl).toBe(
        'https://github.com/settings/installations/555/permissions/update',
      );
    } finally {
      s.dispose();
    }
  });
});
