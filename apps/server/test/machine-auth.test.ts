import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import { machine } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  bearer,
  machineStillAuthorized,
  originOf,
  registerMachineAuth,
  unauthorized,
} from '../src/routes/machine-auth.js';
import { enrollMachine } from '../src/services/machines/machines.js';
import { bootServer } from './helpers.js';

describe('routes/machine-auth', () => {
  test('bearer parses Bearer headers case-insensitively and rejects missing or malformed values', async () => {
    const app = new Hono();
    app.get('/t', (c) => c.json({ token: bearer(c) }));

    const noHeader = await app.request('/t');
    expect(await noHeader.json()).toEqual({ token: null });

    const wrongScheme = await app.request('/t', { headers: { authorization: 'Basic abc' } });
    expect(await wrongScheme.json()).toEqual({ token: null });

    const missingVal = await app.request('/t', { headers: { authorization: 'Bearer ' } });
    expect(await missingVal.json()).toEqual({ token: null });

    const valid = await app.request('/t', { headers: { authorization: 'BeArEr secret-tok' } });
    expect(await valid.json()).toEqual({ token: 'secret-tok' });
  });

  test('unauthorized returns 401 HttpError', () => {
    const err = unauthorized();
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(401);
    expect(err.message).toBe('unauthorized');
  });

  test('originOf uses direct URL origin when peer is untrusted', async () => {
    const app = new Hono();
    app.get('/o', (c) => c.json({ origin: originOf(c) }));
    const res = await app.request('http://127.0.0.1:4310/o', {
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example.com' },
    });
    expect(await res.json()).toEqual({ origin: 'http://127.0.0.1:4310' });
  });

  test('registerMachineAuth bypasses enroll/credential paths, enforces bearer auth, and re-checks revocation after handler', async () => {
    const srv = await bootServer();
    const { ctx } = srv;
    try {
      const enrolled = enrollMachine(
        {
          db: ctx.db,
          box: ctx.secretBox,
          hub: ctx.hub,
          machineHub: ctx.machineHub,
          user: ctx.user,
          reposDir: ctx.reposDir,
          attachmentsDir: ctx.attachmentsDir,
          skillsDir: ctx.skillsDir,
        },
        {
          keyId: 'auth-test-key',
          teamId: ctx.team.id,
          name: 'auth-test-box',
          serverUrl: 'http://127.0.0.1:4310',
        },
      );

      const app = new Hono();
      app.onError((err, c) => {
        if (err instanceof HttpError) return c.json({ error: err.message }, err.status as 401);
        throw err;
      });
      registerMachineAuth(app, ctx);
      app.post('/api/machine/enroll/start', (c) => c.json({ ok: 'enroll' }));
      app.post('/api/machine/credential/challenge', (c) => c.json({ ok: 'cred' }));
      app.get('/api/machine/me', (c) => c.json({ id: c.get('authenticatedMachineId') }));
      app.post('/api/machine/revoke-self', (c) => {
        ctx.db.delete(machine).where(eq(machine.id, enrolled.machineId)).run();
        return c.json({ ok: true });
      });

      expect((await app.request('/api/machine/enroll/start', { method: 'POST' })).status).toBe(200);
      expect(
        (await app.request('/api/machine/credential/challenge', { method: 'POST' })).status,
      ).toBe(200);

      expect((await app.request('/api/machine/me')).status).toBe(401);
      expect(
        (await app.request('/api/machine/me', { headers: { authorization: 'Bearer wrong-tok' } }))
          .status,
      ).toBe(401);

      expect(machineStillAuthorized(ctx, enrolled.token, enrolled.machineId)).toBe(true);
      expect(machineStillAuthorized(ctx, enrolled.token, 'other-machine-id')).toBe(false);

      const okRes = await app.request('/api/machine/me', {
        headers: { authorization: `Bearer ${enrolled.token}` },
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ id: enrolled.machineId });

      const revokedRes = await app.request('/api/machine/revoke-self', {
        method: 'POST',
        headers: { authorization: `Bearer ${enrolled.token}` },
      });
      expect(revokedRes.status).toBe(401);
      expect(machineStillAuthorized(ctx, enrolled.token, enrolled.machineId)).toBe(false);
    } finally {
      srv.dispose();
    }
  });
});
