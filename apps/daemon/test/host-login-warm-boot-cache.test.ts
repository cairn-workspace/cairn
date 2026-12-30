import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createProviderCatalogCache } from '../src/runtime/oar/provider-catalog-cache.js';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDummyBin(dir: string, name: string, body = '#!/bin/sh\necho 1.0.0\n'): string {
  const binPath = join(dir, name);
  writeFileSync(binPath, body, { mode: 0o755 });
  return binPath;
}

describe('host-login warm-boot cache reuse and probe-safe MCP env', () => {
  test('reuses hydrated ProviderCatalogCache and host-discovery-cache with zero spawns on unchanged warm boot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-warm-boot-7658-'));
    tempDirs.push(dir);
    const home = join(dir, 'home');
    const catalogPath = join(dir, 'provider-catalog-cache.json');
    const agyBin = makeDummyBin(dir, 'agy');
    const cbBin = makeDummyBin(dir, 'codebuddy');
    const doubaoBin = makeDummyBin(dir, 'doubao');

    const catalogCache = createProviderCatalogCache({ filePath: catalogPath });
    catalogCache.set('antigravity', agyBin, {
      runtime: 'antigravity',
      installState: 'available',
      installable: true,
      authState: 'unknown',
      version: '1.5.20',
      probedAt: Date.now(),
    });
    catalogCache.set('codebuddy', cbBin, {
      runtime: 'codebuddy',
      installState: 'available',
      installable: true,
      authState: 'unknown',
      version: '2.1.0',
      probedAt: Date.now(),
    });
    catalogCache.set('doubao', doubaoBin, {
      runtime: 'doubao',
      installState: 'available',
      installable: true,
      authState: 'unknown',
      version: '0.9.0',
      probedAt: Date.now(),
    });

    const unavailable: RunnerAccountRuntime = {
      installation: async () => ({ kind: 'not_found' }),
    };

    const calls = {
      agyInstall: 0,
      agyAuth: 0,
      cbInstall: 0,
      cbAuth: 0,
      doubaoInstall: 0,
      doubaoAuth: 0,
    };

    const makeRuntimes = () => ({
      claude: unavailable,
      codex: unavailable,
      cursor: unavailable,
      devin: unavailable,
      opencode: unavailable,
      antigravity: {
        installation: async () => {
          calls.agyInstall += 1;
          return {
            kind: 'available' as const,
            via: 'executable' as const,
            command: agyBin,
            version: '1.5.20',
          };
        },
        authStatus: async () => {
          calls.agyAuth += 1;
          return {
            kind: 'logged_in' as const,
            source: 'mock',
            account: { email: 'warm@example.com' },
          };
        },
      },
      codebuddy: {
        installation: async () => {
          calls.cbInstall += 1;
          return {
            kind: 'available' as const,
            via: 'executable' as const,
            command: cbBin,
            version: '2.1.0',
          };
        },
        authStatus: async () => {
          calls.cbAuth += 1;
          return {
            kind: 'logged_in' as const,
            source: 'mock',
            account: { email: 'cb@example.com' },
          };
        },
      },
      doubao: {
        installation: async () => {
          calls.doubaoInstall += 1;
          return {
            kind: 'available' as const,
            via: 'executable' as const,
            command: doubaoBin,
            version: '0.9.0',
          };
        },
        authStatus: async () => {
          calls.doubaoAuth += 1;
          return { kind: 'logged_out' as const, source: 'mock' };
        },
      },
    });

    const firstManager = new RunnerAccountsManager({
      home,
      catalogCache,
      runtimes: makeRuntimes(),
    });
    await firstManager.snapshot();
    expect(calls.agyInstall).toBe(0);
    expect(calls.cbInstall).toBe(0);
    expect(calls.doubaoInstall).toBe(0);

    calls.agyAuth = 0;
    calls.cbAuth = 0;
    calls.doubaoAuth = 0;

    const warmManager = new RunnerAccountsManager({
      home,
      catalogCache: createProviderCatalogCache({ filePath: catalogPath }),
      runtimes: makeRuntimes(),
    });
    const warmSnap = await warmManager.snapshot();
    expect(warmSnap.codebuddy?.detected?.identity).toBe('cb@example.com');
    expect(calls.agyInstall).toBe(0);
    expect(calls.cbInstall).toBe(0);
    expect(calls.doubaoInstall).toBe(0);
    expect(calls.agyAuth).toBe(0);
    expect(calls.cbAuth).toBe(0);
    expect(calls.doubaoAuth).toBe(0);

    await warmManager.snapshot({ forceRefresh: true });
    expect(calls.agyInstall).toBeGreaterThan(0);
    expect(calls.cbInstall).toBeGreaterThan(0);
    expect(calls.cbAuth).toBeGreaterThan(0);
  });

  test('passes probe-safe MCP-suppression env when antigravity authStatus probe runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-probe-mcp-7658-'));
    tempDirs.push(dir);
    const home = join(dir, 'home');
    const unavailable: RunnerAccountRuntime = {
      installation: async () => ({ kind: 'not_found' }),
    };
    const seenEnvs: Array<Readonly<Record<string, string | null>> | undefined> = [];

    const manager = new RunnerAccountsManager({
      home,
      runtimes: {
        claude: unavailable,
        codex: unavailable,
        cursor: unavailable,
        devin: unavailable,
        opencode: unavailable,
        codebuddy: unavailable,
        doubao: unavailable,
        antigravity: {
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/usr/local/bin/agy',
            version: '1.5.20',
          }),
          authStatus: async (_inst, options) => {
            seenEnvs.push(options?.env);
            return { kind: 'logged_out', source: 'mock' };
          },
        },
      },
    });

    await manager.importHostLogin('antigravity');
    expect(seenEnvs.length).toBeGreaterThan(0);
    expect(seenEnvs[0]?.CAIRN_PROBE_NO_MCP).toBe('1');
    expect(seenEnvs[0]?.AGY_DISABLE_MCP).toBe('1');
    expect(seenEnvs[0]?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(seenEnvs[0]?.MCP_DISABLED).toBe('1');
  });
});
