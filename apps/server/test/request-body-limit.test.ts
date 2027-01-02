import { ATTACHMENT_MAX_BYTES, MACHINE_API_ROUTES } from '@cairn/shared';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { limitApiRequestBody } from '../src/lib/request-body-limit.js';

const KIB = 1024;
const MIB = 1024 * KIB;

function createTestApp() {
  const app = new Hono();
  app.use('*', limitApiRequestBody);
  app.all('/api/other', (c) => c.json({ ok: true }));
  app.post('/api/teams/:teamId/computers/:computerId/screen', (c) => c.json({ ok: true }));
  app.post('/api/teams/:teamId/computers/:computerId/control', (c) => c.json({ ok: true }));
  app.post('/api/teams/:id/account-syncs', (c) => c.json({ ok: true }));
  app.post('/api/teams/:id/transcriptions/session', (c) => c.json({ ok: true }));
  app.post(MACHINE_API_ROUTES.antigravityVerify, (c) => c.json({ ok: true }));
  app.all('/api/skills', (c) => c.json({ ok: true }));
  app.all('/api/teams/:id/skills/:sid', (c) => c.json({ ok: true }));
  app.post('/api/uploads/upload', (c) => c.json({ ok: true }));
  return app;
}

describe('request-body-limit', () => {
  it('enforces 4 KiB, 16 KiB, 64 KiB, 128 KiB, and 2 MiB default budgets with 413 on overflow', async () => {
    const app = createTestApp();

    const cases: Array<{ path: string; limit: number }> = [
      { path: '/api/teams/t1/computers/c1/screen', limit: 4 * KIB },
      { path: '/api/teams/t1/computers/c1/control', limit: 4 * KIB },
      { path: '/api/teams/t1/account-syncs', limit: 16 * KIB },
      { path: '/api/teams/t1/transcriptions/session', limit: 64 * KIB },
      { path: MACHINE_API_ROUTES.antigravityVerify, limit: 128 * KIB },
      { path: '/api/other', limit: 2 * MIB },
    ];

    for (const { path, limit } of cases) {
      const okRes = await app.request(path, {
        method: 'POST',
        body: new Uint8Array(limit),
      });
      expect(okRes.status, `${path} at exact limit`).toBe(200);

      const failRes = await app.request(path, {
        method: 'POST',
        body: new Uint8Array(limit + 1),
      });
      expect(failRes.status, `${path} over limit`).toBe(413);
      await expect(failRes.json()).resolves.toEqual({ error: 'request body too large' });
    }
  });

  it('applies 12 MiB budget only to POST /api/skills and PUT /api/teams/:id/skills/:sid', async () => {
    const app = createTestApp();
    const overDefault = new Uint8Array(2 * MIB + 16);

    const postSkills = await app.request('/api/skills', { method: 'POST', body: overDefault });
    expect(postSkills.status).toBe(200);

    const putSkills = await app.request('/api/skills', { method: 'PUT', body: overDefault });
    expect(putSkills.status).toBe(413);

    const putTeamSkill = await app.request('/api/teams/t1/skills/s1', {
      method: 'PUT',
      body: overDefault,
    });
    expect(putTeamSkill.status).toBe(200);

    const postTeamSkill = await app.request('/api/teams/t1/skills/s1', {
      method: 'POST',
      body: overDefault,
    });
    expect(postTeamSkill.status).toBe(413);
  });

  it('returns 400 with ATTACHMENT_MAX_BYTES message when /api/uploads/upload exceeds budget', async () => {
    const app = createTestApp();
    const overMultipart = ATTACHMENT_MAX_BYTES + 64 * KIB + 1;

    const res = await app.request('/api/uploads/upload', {
      method: 'POST',
      headers: { 'content-length': String(overMultipart) },
      body: new Uint8Array(1),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: `invalid size: must be 0..${ATTACHMENT_MAX_BYTES}`,
    });
  });
});
