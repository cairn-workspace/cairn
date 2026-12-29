import { afterEach, describe, expect, test } from 'vitest';
import { bootServer, req, type TestServer } from './helpers.js';

let srv: TestServer | null = null;
afterEach(() => {
  srv?.dispose();
  srv = null;
});

describe('retired runner-update HTTP routes', () => {
  test('returns 404 for retired runner-update-all and single runner-update routes', async () => {
    srv = bootServer();
    const getAll = await req(
      srv.app,
      'GET',
      `/api/teams/${srv.team.id}/machines/runner-update-all`,
    );
    expect(getAll.status).toBe(404);
    const postAll = await req(
      srv.app,
      'POST',
      `/api/teams/${srv.team.id}/machines/runner-update-all`,
      {},
    );
    expect(postAll.status).toBe(404);
    const postSingle = await req(srv.app, 'POST', '/api/machines/m1/runner-update', {});
    expect(postSingle.status).toBe(404);
  });
});
