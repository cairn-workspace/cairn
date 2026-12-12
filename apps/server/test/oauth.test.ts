import { expect, test } from 'vitest';
import { bootServer, req } from './helpers.js';

test('Copilot OAuth app authorize route is retired (404) in favor of host pi login', async () => {
  const s = bootServer({
    oauthClient: { clientId: 'cid-test', clientSecret: 'cs-test' },
  });
  const res = await req(
    s.app,
    'POST',
    `/api/teams/${s.team.id}/providers/oauth/github-copilot/authorize`,
  );
  expect(res.status).toBe(404);
  s.dispose();
});

test('GET /api/oauth/callback rejects an unregistered state with 302 reason=state', async () => {
  const s = bootServer({
    oauthClient: { clientId: 'cid-test', clientSecret: 'cs-test' },
  });
  const res = await s.app.request('/api/oauth/callback?code=c1&state=bogus', {
    redirect: 'manual',
  });
  expect(res.status).toBe(302);
  expect(res.headers.get('location')).toBe('/app/resources/providers?oauth=error&reason=state');
  s.dispose();
});
