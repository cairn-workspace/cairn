import { describe, expect, it } from 'vitest';
import { bootServer } from './helpers.js';

describe('retired machine maintenance and account session-move routes (#7642)', () => {
  it('returns 404 for retired clean-broken-symlinks and move-sessions routes', async () => {
    const s = bootServer({});
    const cleanRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/server/clean-broken-symlinks`,
      { method: 'POST' },
    );
    expect(cleanRes.status).toBe(404);
    expect(await cleanRes.json()).toEqual({ error: 'Not found' });

    const moveRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/server/accounts/codex/move-sessions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    expect(moveRes.status).toBe(404);
    expect(await moveRes.json()).toEqual({ error: 'Not found' });
  });
});
