import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAcpDistribution } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpRegistryService } from '../src/services/acp-registry.js';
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
});
