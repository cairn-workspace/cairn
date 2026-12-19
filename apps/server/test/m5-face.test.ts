import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { provider as providerTable } from '../src/db/schema.js';
import { bootServer, issueApiKey, postProject, req, seedTaskModel } from './helpers.js';

async function setupWorld(opts: { webDir?: string | null; pingIntervalMs?: number } = {}) {
  const s = bootServer({
    claimHoldMs: 250,
    pingIntervalMs: opts.pingIntervalMs ?? 3_600_000,
    ...(opts.webDir !== undefined ? { webDir: opts.webDir } : {}),
  });
  const apiKey = await issueApiKey(s);
  s.db
    .insert(providerTable)
    .values({
      id: 'prov-m5',
      teamId: s.team.id,
      kind: 'custom',
      providerId: 'stub-gw',
      label: 'Stub Gateway',
      baseUrl: 'http://127.0.0.1:9/v1',
      api: 'openai-completions',
      authHeader: true,
      compat: { supportsDeveloperRole: false },
      models: [{ id: 'stub-model', name: 'stub-model' }],
      createdBy: s.user.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    .run();
  const enrollRes = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(readyMachine({ teamId: s.team.id, name: 'm5-mbp', cliVersion: '0.1.0' })),
  });

  const { machineId } = (await enrollRes.json()) as { token: string; machineId: string };
  seedTaskModel(s, { provider: 'stub-gw', modelId: 'stub-model' });
  const projectId = await postProject(s.app);
  await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'M5 探针',
    spec: '探针 spec',
  });
  return { s, machineId, projectId };
}

describe('M5 vocabulary completion surface (02 section 6.1 canonical)', () => {
  test('models/progress/telemetry surface', async () => {
    const { s } = await setupWorld();
    try {
      const models = (await (await req(s.app, 'GET', `/api/teams/${s.team.id}/models`)).json()) as {
        id: string;
        providerId: string;
        providerLabel: string;
      }[];
      expect(models).toEqual([
        {
          id: 'stub-model',
          name: 'stub-model',
          providerId: 'stub-gw',
          providerLabel: 'Stub Gateway',
        },
      ]);

      const progress = (await (
        await req(s.app, 'GET', `/api/teams/${s.team.id}/progress`)
      ).json()) as { todos: { total: number; byPhase: Record<string, number> } };
      expect(progress.todos.total).toBe(1);
      expect(progress.todos.byPhase.todo).toBe(1);
    } finally {
      s.dispose();
    }
  });
});

describe('SPA static same-origin hosting (02/A1)', () => {
  const webDir = makeTestTempDir('cairn-web-dir-');
  afterAll(() => rmSync(webDir, { recursive: true, force: true }));
  mkdirSync(join(webDir, 'assets'), { recursive: true });
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>spa</title>');
  writeFileSync(join(webDir, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(webDir, 'manifest.webmanifest'), '{"name":"x"}');

  test('root/deep routes = index.html; assets carry content-type; API misses still 404 JSON', async () => {
    const { s } = await setupWorld({ webDir });
    try {
      const root = await req(s.app, 'GET', '/');
      expect(root.status).toBe(200);
      expect(root.headers.get('content-type')).toContain('text/html');
      expect(await root.text()).toContain('<title>spa</title>');

      const deep = await req(s.app, 'GET', '/app/todo/whatever');
      expect(deep.status).toBe(200);
      expect(await deep.text()).toContain('<title>spa</title>');

      const asset = await req(s.app, 'GET', '/assets/app.js');
      expect(asset.status).toBe(200);
      expect(asset.headers.get('content-type')).toContain('text/javascript');

      const manifest = await req(s.app, 'GET', '/manifest.webmanifest');
      expect(manifest.headers.get('content-type')).toContain('application/manifest+json');

      const apiMiss = await req(s.app, 'GET', '/api/no-such-route');
      expect(apiMiss.status).toBe(404);
      expect(await apiMiss.json()).toEqual({ error: 'Not found' });

      const traversal = await req(s.app, 'GET', '/%2e%2e%2f%2e%2e%2fpackage.json');
      expect(traversal.status).toBe(404);
    } finally {
      s.dispose();
    }
  });

  test('compressible files are gzipped for clients that accept it and served verbatim otherwise', async () => {
    const { s } = await setupWorld({ webDir });
    const source = `console.log(${JSON.stringify('x'.repeat(4096))})`;
    writeFileSync(join(webDir, 'assets', 'big.js'), source);
    writeFileSync(join(webDir, 'big.png'), Buffer.alloc(4096, 1));
    try {
      const gzipped = await s.app.request('/assets/big.js', {
        headers: { 'accept-encoding': 'gzip' },
      });
      expect(gzipped.status).toBe(200);
      expect(gzipped.headers.get('content-encoding')).toBe('gzip');
      expect(gzipped.headers.get('vary')).toContain('Accept-Encoding');
      const wire = Buffer.from(await gzipped.arrayBuffer());
      expect(wire.byteLength).toBeLessThan(source.length);
      expect(gunzipSync(wire).toString('utf8')).toBe(source);

      const plain = await s.app.request('/assets/big.js');
      expect(plain.headers.get('content-encoding')).toBeNull();
      expect(await plain.text()).toBe(source);

      const image = await s.app.request('/big.png', { headers: { 'accept-encoding': 'gzip' } });
      expect(image.headers.get('content-encoding')).toBeNull();
      expect((await image.arrayBuffer()).byteLength).toBe(4096);
    } finally {
      s.dispose();
    }
  });

  test('hashed assets cache as immutable, other files for an hour, the SPA shell never', async () => {
    const { s } = await setupWorld({ webDir });
    try {
      const asset = await req(s.app, 'GET', '/assets/app.js');
      expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

      const manifest = await req(s.app, 'GET', '/manifest.webmanifest');
      expect(manifest.headers.get('cache-control')).toBe('public, max-age=3600');

      const root = await req(s.app, 'GET', '/');
      expect(root.headers.get('cache-control')).toBe('no-cache');

      const missingAsset = await req(s.app, 'GET', '/assets/gone.js');
      expect(missingAsset.headers.get('cache-control')).not.toBe(
        'public, max-age=31536000, immutable',
      );
    } finally {
      s.dispose();
    }
  });

  test('a hashed asset from an older build is a 404, not the SPA shell', async () => {
    const { s } = await setupWorld({ webDir });
    try {
      const gone = await req(s.app, 'GET', '/assets/rfb-OLDHASH0.js');
      expect(gone.status).toBe(404);
      expect(gone.headers.get('content-type') ?? '').not.toContain('text/html');
      const route = await req(s.app, 'GET', '/app/projects/p1');
      expect(route.status).toBe(200);
      expect(route.headers.get('content-type')).toContain('text/html');
    } finally {
      s.dispose();
    }
  });

  test('webDir unset = pure API form (GET / 404 JSON)', async () => {
    const { s } = await setupWorld();
    try {
      const root = await req(s.app, 'GET', '/');
      expect(root.status).toBe(404);
      expect(await root.json()).toEqual({ error: 'Not found' });
    } finally {
      s.dispose();
    }
  });
});
