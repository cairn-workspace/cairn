import { describe, expect, it } from 'vitest';
import { bootServer, req } from './helpers.js';

describe('retired account-sync control and per-account quota refresh routes', () => {
  it('returns 404 for all five removed routes', async () => {
    const srv = bootServer();
    try {
      const teamId = srv.team.id;
      const syncId = 'sync-retired';
      const checks = await Promise.all([
        req(srv.app, 'PATCH', `/api/teams/${teamId}/account-syncs/${syncId}`, {}),
        req(srv.app, 'POST', `/api/teams/${teamId}/account-syncs/${syncId}/retry`, {}),
        req(srv.app, 'POST', `/api/teams/${teamId}/account-syncs/${syncId}/code`, {}),
        req(srv.app, 'POST', `/api/teams/${teamId}/account-syncs/${syncId}/cancel`, {}),
        req(
          srv.app,
          'POST',
          `/api/teams/${teamId}/machines/m-1/accounts/not-a-vendor/acct-a/quota/refresh`,
          {},
        ),
      ]);
      for (const res of checks) {
        expect(res.status).toBe(404);
        expect(await res.text()).not.toContain('Account sync');
      }
    } finally {
      srv.dispose();
    }
  });
});
