import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACP_AUTO_DETECT_PRESETS, resolveAcpDistribution } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpRegistryService } from '../src/services/oar/acp-registry.js';
import { bootServer, req } from './helpers.js';

describe('s180-every-acp-agent dynamic registry', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 's180-acp-'));
    dirs.push(dir);
    return dir;
  }

  it('resolves binary -> npx -> uvx distributions for current platform', () => {
    const bin = resolveAcpDistribution(
      {
        binary: {
          'linux-x86_64': { cmd: 'my-agent', args: ['acp'] },
        },
        npx: { package: '@example/agent' },
      },
      { platform: 'linux', arch: 'x64' },
    );
    expect(bin).toEqual({
      command: 'my-agent',
      args: ['acp'],
      distributionKind: 'binary',
    });

    const npx = resolveAcpDistribution(
      { npx: { package: '@zed-industries/claude-agent-acp', args: ['--stdio'] } },
      { platform: 'linux', arch: 'x64' },
    );
    expect(npx).toEqual({
      command: 'npx',
      args: ['-y', '@zed-industries/claude-agent-acp', '--stdio'],
      distributionKind: 'npx',
    });

    const uvx = resolveAcpDistribution(
      { uvx: { package: 'goose-acp' } },
      { platform: 'linux', arch: 'x64' },
    );
    expect(uvx).toEqual({
      command: 'uvx',
      args: ['goose-acp'],
      distributionKind: 'uvx',
    });
  });

  it('loads all agents dynamically from registry URL, caches via ETag 304, and merges contract matrix statuses', async () => {
    const tmp = makeTmp();
    const cachePath = join(tmp, 'registry.json');
    const matrixPath = join(tmp, 'matrix.json');
    writeFileSync(
      matrixPath,
      JSON.stringify({
        checkedAt: '2026-12-13T15:00:00Z',
        agents: [
          { id: 'alpha-agent', status: 'works', reason: '5/5 ACP contract passed' },
          { id: 'beta-agent', status: 'needs_sign_in', reason: 'API key required' },
        ],
      }),
    );

    let calls = 0;
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (calls === 2 && headers['if-none-match'] === '"v1"') {
        return new Response(null, { status: 304 });
      }
      return new Response(
        JSON.stringify({
          version: '1.0.0',
          agents: [
            {
              id: 'alpha-agent',
              name: 'Alpha Agent',
              version: '1.2.3',
              description: 'First dynamic agent',
              distribution: { npx: { package: '@example/alpha-acp' } },
            },
            {
              id: 'beta-agent',
              name: 'Beta Agent',
              description: 'Second dynamic agent',
              distribution: { uvx: { package: 'beta-acp' } },
            },
          ],
        }),
        { status: 200, headers: { etag: '"v1"', 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const svc = new AcpRegistryService({
      registryUrl: 'https://registry.test/registry.json',
      cachePath,
      matrixPath,
      ttlMs: 1,
      fetchFn: mockFetch,
    });

    const first = await svc.getSnapshot({ forceRefresh: true });
    expect(first.source).toBe('live');
    expect(first.total).toBe(2);
    expect(first.presets[0]).toMatchObject({
      id: 'alpha-agent',
      command: 'npx',
      args: ['-y', '@example/alpha-acp'],
      contractStatus: 'works',
      installable: true,
    });
    expect(first.presets[1]).toMatchObject({
      id: 'beta-agent',
      command: 'uvx',
      args: ['beta-acp'],
      contractStatus: 'needs_sign_in',
    });

    await new Promise((r) => setTimeout(r, 10));
    const second = await svc.getSnapshot();
    expect(second.source).toBe('cache');
    expect(second.total).toBe(2);
  });

  it('serves dynamic registry from GET /api/teams/:id/acp/registry', async () => {
    const tmp = makeTmp();
    const s = bootServer({ dataDir: tmp });
    const res = await req(s.app, 'GET', `/api/teams/${s.ctx.team.id}/acp/registry`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { presets: unknown[]; total: number; source: string };
    expect(Array.isArray(body.presets)).toBe(true);
    expect(body.total).toBeGreaterThanOrEqual(6);
    expect(['live', 'cache', 'fallback']).toContain(body.source);
  });

  it('hydrates fresh disk cache without hitting network, deduplicates concurrent fetches, and backs off CDN failures until forceRefresh', async () => {
    const tmp = makeTmp();
    const cachePath = join(tmp, 'registry.json');
    const matrixPath = join(tmp, 'matrix.json');
    writeFileSync(
      cachePath,
      JSON.stringify({
        etag: '"disk-v1"',
        fetchedAt: new Date().toISOString(),
        document: {
          version: '2.0.0',
          agents: [
            {
              id: 'disk-agent',
              name: 'Disk Agent',
              distribution: { npx: { package: '@example/disk-acp' } },
            },
          ],
        },
      }),
    );

    let diskFetchCalls = 0;
    const diskSvc = new AcpRegistryService({
      registryUrl: 'https://registry.test/registry.json',
      cachePath,
      matrixPath,
      ttlMs: 60_000,
      fetchFn: (async () => {
        diskFetchCalls += 1;
        throw new Error('should not fetch when disk cache is fresh');
      }) as typeof fetch,
    });
    const hydrated = await diskSvc.getSnapshot();
    expect(hydrated.source).toBe('cache');
    expect(hydrated.presets.map((p) => p.id)).toEqual(['disk-agent']);
    expect(diskFetchCalls).toBe(0);

    const tmp2 = makeTmp();
    let concurrentCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let shouldFail = false;
    const dedupeSvc = new AcpRegistryService({
      registryUrl: 'https://registry.test/registry.json',
      cachePath: join(tmp2, 'registry.json'),
      matrixPath: join(tmp2, 'matrix.json'),
      ttlMs: 60_000,
      failureTtlMs: 30_000,
      fetchFn: (async () => {
        concurrentCalls += 1;
        if (concurrentCalls === 1) await gate;
        if (shouldFail) {
          return new Response('unavailable', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            version: `3.0.${concurrentCalls}`,
            agents: [
              {
                id: `live-agent-${concurrentCalls}`,
                name: 'Live Agent',
                distribution: { npx: { package: '@example/live-acp' } },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const p1 = dedupeSvc.getSnapshot();
    const p2 = dedupeSvc.getSnapshot();
    release();
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(concurrentCalls).toBe(1);
    expect(s1.source).toBe('live');
    expect(s2.source).toBe('live');
    expect(s1.presets[0]?.id).toBe('live-agent-1');
    expect(s2.presets[0]?.id).toBe('live-agent-1');

    const tmp3 = makeTmp();
    let failCalls = 0;
    shouldFail = true;
    const failSvc = new AcpRegistryService({
      registryUrl: 'https://registry.test/registry.json',
      cachePath: join(tmp3, 'registry.json'),
      matrixPath: join(tmp3, 'matrix.json'),
      ttlMs: 60_000,
      failureTtlMs: 30_000,
      fetchFn: (async () => {
        failCalls += 1;
        if (shouldFail) {
          throw new Error('cdn offline');
        }
        return new Response(
          JSON.stringify({
            version: '4.0.0',
            agents: [
              {
                id: 'recovered-agent',
                name: 'Recovered Agent',
                distribution: { npx: { package: '@example/recovered-acp' } },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const f1 = await failSvc.getSnapshot();
    expect(f1.source).toBe('fallback');
    expect(failCalls).toBe(1);

    const f2 = await failSvc.getSnapshot();
    expect(f2.source).toBe('fallback');
    expect(failCalls).toBe(1);

    shouldFail = false;
    const recovered = await failSvc.getSnapshot({ forceRefresh: true });
    expect(recovered.source).toBe('live');
    expect(recovered.presets.map((p) => p.id)).toEqual(['recovered-agent']);
    expect(failCalls).toBe(2);
  });

  it('rejects disk cache with missing, non-string, or invalid fetchedAt and falls through to fetchFn', async () => {
    const staleDoc = {
      version: 'stale-no-ts',
      agents: [
        {
          id: 'old-agent',
          name: 'Old Agent',
          distribution: { npx: { package: '@example/old-acp' } },
        },
      ],
    };

    const invalidPayloads: unknown[] = [
      { document: staleDoc },
      { fetchedAt: Date.now(), document: staleDoc },
      { fetchedAt: 'not-a-timestamp', document: staleDoc },
    ];

    for (const payload of invalidPayloads) {
      const tmp = makeTmp();
      const cachePath = join(tmp, 'registry.json');
      writeFileSync(cachePath, JSON.stringify(payload));

      let calls = 0;
      const svc = new AcpRegistryService({
        registryUrl: 'https://registry.test/registry.json',
        cachePath,
        matrixPath: join(tmp, 'matrix.json'),
        ttlMs: 15 * 60_000,
        fetchFn: (async () => {
          calls += 1;
          return new Response(
            JSON.stringify({
              version: 'live-1.0',
              agents: [
                {
                  id: 'fresh-cdn-agent',
                  name: 'Fresh CDN Agent',
                  distribution: { npx: { package: '@example/fresh-acp' } },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }) as typeof fetch,
      });

      const snapshot = await svc.getSnapshot();
      expect(calls).toBe(1);
      expect(snapshot.source).toBe('live');
      expect(snapshot.version).toBe('live-1.0');
      expect(snapshot.presets.map((p) => p.id)).toEqual(['fresh-cdn-agent']);
    }
  });

  it('rejects fresh disk cache with empty agents array and falls through to CDN or built-in fallback', async () => {
    const tmpLive = makeTmp();
    const liveCachePath = join(tmpLive, 'registry.json');
    writeFileSync(
      liveCachePath,
      JSON.stringify({
        fetchedAt: new Date().toISOString(),
        document: { version: 'corrupt-empty', agents: [] },
      }),
    );

    let liveCalls = 0;
    const liveSvc = new AcpRegistryService({
      registryUrl: 'https://registry.test/registry.json',
      cachePath: liveCachePath,
      matrixPath: join(tmpLive, 'matrix.json'),
      ttlMs: 60_000,
      fetchFn: (async () => {
        liveCalls += 1;
        return new Response(
          JSON.stringify({
            version: '5.0.0',
            agents: [
              {
                id: 'cdn-agent',
                name: 'CDN Agent',
                distribution: { npx: { package: '@example/cdn-acp' } },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const liveSnap = await liveSvc.getSnapshot();
    expect(liveCalls).toBe(1);
    expect(liveSnap.source).toBe('live');
    expect(liveSnap.total).toBe(1);
    expect(liveSnap.presets.map((p) => p.id)).toEqual(['cdn-agent']);

    const tmpFallback = makeTmp();
    const fallbackCachePath = join(tmpFallback, 'registry.json');
    writeFileSync(
      fallbackCachePath,
      JSON.stringify({
        fetchedAt: new Date().toISOString(),
        document: { version: 'corrupt-empty', agents: [] },
      }),
    );

    let failCalls = 0;
    const fallbackSvc = new AcpRegistryService({
      registryUrl: 'https://registry.test/registry.json',
      cachePath: fallbackCachePath,
      matrixPath: join(tmpFallback, 'matrix.json'),
      extraPresets: ACP_AUTO_DETECT_PRESETS,
      ttlMs: 60_000,
      fetchFn: (async () => {
        failCalls += 1;
        throw new Error('cdn unreachable');
      }) as typeof fetch,
    });

    const fallbackSnap = await fallbackSvc.getSnapshot();
    expect(failCalls).toBe(1);
    expect(fallbackSnap.source).toBe('fallback');
    expect(fallbackSnap.total).toBeGreaterThanOrEqual(6);
    expect(fallbackSnap.presets.filter((preset) => preset.id === 'kiro')).toHaveLength(1);
  });

  it('includes extraPresets with installable true in the snapshot', async () => {
    const tmp = makeTmp();
    const svc = new AcpRegistryService({
      registryUrl: 'https://registry.test/registry.json',
      cachePath: join(tmp, 'registry.json'),
      matrixPath: join(tmp, 'matrix.json'),
      ttlMs: 60_000,
      extraPresets: [
        {
          id: 'doubao',
          name: '豆包 (Doubao)',
          description: 'ByteDance Doubao CLI native ACP server',
          command: 'doubao',
          args: ['acp', 'serve'],
        },
      ],
      fetchFn: (async () =>
        new Response(JSON.stringify({ version: '1.0.0', agents: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });
    const snap = await svc.getSnapshot({ forceRefresh: true });
    expect(snap.presets.find((preset) => preset.id === 'doubao')).toMatchObject({
      id: 'doubao',
      installable: true,
      contractStatus: 'untested',
    });
  });
});
