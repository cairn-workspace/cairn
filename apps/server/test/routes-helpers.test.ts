import { afterAll, describe, expect, test } from 'vitest';
import { optionalNumber } from '../src/routes-helpers.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

function world(): TestServer {
  const s = bootServer();
  servers.push(s);
  return s;
}

describe('shared body and query helpers', () => {
  test('integerQuery accepts only in-range integers and optionalNumber converts them', async () => {
    const s = world();
    expect(optionalNumber(undefined)).toBeUndefined();
    expect(optionalNumber('7')).toBe(7);
    const bad = await req(s.app, 'GET', `/api/teams/${s.team.id}/im/diagnostics?limit=2.5`);
    expect(bad.status).toBe(400);
    const zero = await req(s.app, 'GET', `/api/teams/${s.team.id}/im/diagnostics?limit=0`);
    expect(zero.status).toBe(400);
    const huge = await req(s.app, 'GET', `/api/teams/${s.team.id}/im/diagnostics?limit=99999`);
    expect(huge.status).toBe(400);
  });

  test('optionalJsonBody: blank is accepted, malformed is 400, a real body is parsed', async () => {
    const s = world();
    const path = `/api/teams/${s.team.id}/skills/prune`;
    const post = (body: string) =>
      s.app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    expect((await post('')).status).toBe(200);
    const malformed = await post('{bad json');
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as { error: string }).error).toBe('invalid JSON body');
    const parsed = await post(JSON.stringify({ holdoutAudit: true, repoRoot: '/nonexistent/xyz' }));
    expect(parsed.status).toBe(400);
    expect(((await parsed.json()) as { error: string }).error).toContain('repoRoot');
  });

  test('formDataBody: wrong content type and broken multipart are 400, real multipart gets through', async () => {
    const s = world();
    const wrongType = await s.app.request('/api/uploads/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"grant":"abc"}',
    });
    expect(wrongType.status).toBe(400);
    expect(((await wrongType.json()) as { error: string }).error).toContain('multipart/form-data');
    const broken = await s.app.request('/api/uploads/upload', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=---broken' },
      body: 'not-multipart',
    });
    expect(broken.status).toBe(400);
    const form = new FormData();
    form.set('grant', 'g');
    const real = await s.app.request('/api/uploads/upload', { method: 'POST', body: form });
    expect(real.status).toBe(400);
    expect(((await real.json()) as { error: string }).error).toBe('file missing');
  });
});
