import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { machineCapabilitiesSchema } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  AGENT_BROWSER_VERSION,
  CHROME_FOR_TESTING_VERSION,
} from '../src/backend/agent-browser-managed.js';
import { foregroundRunnerOptions } from '../src/cli.js';
import type { DaemonConfig } from '../src/config.js';
import type { DaemonLogger } from '../src/log.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import { saveMachineJson, statePaths } from '../src/state.js';
import { WorkspaceDiskGuard, workspaceDiskReading } from '../src/workspace-disk.js';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Builds a valid uncompressed (STORE) single-file ZIP archive in memory for `/usr/bin/unzip`. */
function buildStoredZip(entryPath: string, content: Buffer): Buffer {
  const nameBytes = Buffer.from(entryPath, 'utf8');
  const sum = crc32(content) >>> 0;
  const local = Buffer.alloc(30 + nameBytes.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(sum, 14);
  local.writeUInt32LE(content.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  local.writeUInt16LE(0, 28);
  nameBytes.copy(local, 30);

  const centralOffset = local.length + content.length;
  const central = Buffer.alloc(46 + nameBytes.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE((3 << 8) | 20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(sum, 16);
  central.writeUInt32LE(content.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE((0o100755 << 16) >>> 0, 38);
  central.writeUInt32LE(0, 42);
  nameBytes.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([local, content, central, eocd]);
}

function noopLogger(): DaemonLogger {
  return {
    raw: () => {},
    prefixed: () => {},
    supervisor: () => {},
    machine: () => {},
    wake: () => {},
    step: () => {},
    workspace: () => {},
    mcp: () => {},
    skills: () => {},
    gate: () => {},
    trust: () => {},
    recover: () => {},
  };
}

function testConfig(home: string): DaemonConfig {
  return {
    serverUrl: 'https://cairn.example',
    name: 'xmonsMac-3574.local',
    home,
    workspacesDir: join(home, 'workspaces'),
    foreground: true,
    skillsDir: join(home, 'skills'),
    mcpConfigPath: join(home, 'mcp.json'),
    hookTimeoutMs: 5_000,
  };
}

const AGENT_BROWSER_SCRIPT = Buffer.from(
  `#!/bin/sh\necho "agent-browser ${AGENT_BROWSER_VERSION}"\n`,
);
const CHROME_MAC_REL =
  'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const CHROME_SCRIPT = Buffer.from(
  `#!/bin/sh\necho "Google Chrome for Testing ${CHROME_FOR_TESTING_VERSION}"\n`,
);
const CHROME_MAC_ZIP = buildStoredZip(CHROME_MAC_REL, CHROME_SCRIPT);

const DARWIN_ARM64_BROWSER_TARGETS = {
  'darwin-arm64': {
    asset: 'agent-browser-darwin-arm64',
    sha256: sha256(AGENT_BROWSER_SCRIPT),
    binary: 'agent-browser',
  },
} as const;

const DARWIN_ARM64_CHROME_TARGETS = {
  'darwin-arm64': {
    platform: 'mac-arm64',
    sha256: sha256(CHROME_MAC_ZIP),
    binary: 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  },
} as const;

describe('s111: MacBook runner agent-browser provisioning & workspaceDisk free space', () => {
  test('workspaceDiskReading walks up to the existing parent when ~/.cairn/workspaces does not exist yet', async () => {
    const home = tempDir('s111-disk-home-');
    const missingWorkspacesDir = join(home, 'workspaces', 'nested-not-created');
    expect(existsSync(join(home, 'workspaces'))).toBe(false);

    const parentFree = workspaceDiskReading(home)?.freeMb ?? null;
    expect(parentFree).not.toBeNull();
    expect(parentFree).toBeGreaterThan(0);

    const workspaceFree = workspaceDiskReading(missingWorkspacesDir)?.freeMb ?? null;
    expect(workspaceFree).not.toBeNull();
    expect(workspaceFree).toBeGreaterThan(0);

    const guard = new WorkspaceDiskGuard({
      measure: () => workspaceDiskReading(missingWorkspacesDir),
      reclaim: async () => 0,
      floorMb: 1,
    });
    const status = await guard.check();
    expect(status.freeMb).toBeGreaterThan(0);
    expect(status.blocked).toBe(false);
  });

  test('fresh runner home with no ~/.cairn/tools provisions agent-browser + chrome-for-testing and refreshes presence to ready: true', async () => {
    vi.stubEnv('AGENT_BROWSER_BINARY', '');
    vi.stubEnv('AGENT_BROWSER_EXECUTABLE_PATH', '');

    const home = tempDir('s111-fresh-runner-');
    const paths = statePaths(home, join(home, 'workspaces'));
    saveMachineJson(paths, {
      machineId: 'machine-macbook',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'https://cairn.example',
    });

    let releaseChromeDownload: () => void = () => {};
    const chromeGate = new Promise<void>((resolve) => {
      releaseChromeDownload = resolve;
    });
    let chromeDownloadRequested = false;

    const presenceBodies: Array<{
      capabilities?: {
        workspaceDisk?: { freeMb: number; blocked: boolean };
        machineTools?: Array<{ name: string; ready: boolean; unavailableReason?: string }>;
      };
    }> = [];
    const abort = new AbortController();

    const fetchImpl: typeof fetch = (async (rawInput, init) => {
      const url = new URL(String(rawInput));
      if (url.pathname.endsWith('/agent-browser-darwin-arm64')) {
        return new Response(new Uint8Array(AGENT_BROWSER_SCRIPT), { status: 200 });
      }
      if (url.pathname.endsWith('/mac-arm64/chrome-mac-arm64.zip')) {
        chromeDownloadRequested = true;
        await chromeGate;
        return new Response(new Uint8Array(CHROME_MAC_ZIP), { status: 200 });
      }
      if (url.pathname.startsWith('/api/machine/credential/')) {
        return new Response('not implemented', { status: 404 });
      }
      if (url.pathname === '/api/machine/presence') {
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        presenceBodies.push(parsed);
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/offline') {
        return Response.json({ applied: true });
      }
      if (url.pathname === '/api/machine/stream') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-macbook-1' })}\n\n`,
              ),
            );
            init?.signal?.addEventListener(
              'abort',
              () => {
                try {
                  controller.close();
                } catch {}
              },
              { once: true },
            );
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;

    const options = foregroundRunnerOptions({
      config: testConfig(home),
      paths,
      logger: noopLogger(),
      signal: abort.signal,
      probeCapabilities: async () => ({}),
      fetchImpl,
      managedByDesktop: true,
      machineToolsOptions: {
        autoInstall: true,
        platform: 'darwin',
        arch: 'arm64',
        systemChromePath: null,
        browserTargets: DARWIN_ARM64_BROWSER_TARGETS,
        chromeTargets: DARWIN_ARM64_CHROME_TARGETS,
      },
    } as Parameters<typeof foregroundRunnerOptions>[0]);

    const runner = await connectOarMachineRunner({
      ...options,
      fetchImpl,
      presenceIntervalMs: 60_000,
    });

    try {
      // Initial presence arrives without blocking on the ~160MB Chrome download
      // and already reports real workspaceDisk.freeMb > 0 even before ~/.cairn/workspaces exists.
      await vi.waitFor(() => expect(presenceBodies.length).toBeGreaterThanOrEqual(1), {
        timeout: 2_500,
        interval: 10,
      });
      await vi.waitFor(() => expect(chromeDownloadRequested).toBe(true), {
        timeout: 2_500,
        interval: 10,
      });
      expect(existsSync(paths.workspacesDir)).toBe(false);
      expect(presenceBodies[0]?.capabilities?.workspaceDisk?.freeMb).toBeGreaterThan(0);

      releaseChromeDownload();

      await vi.waitFor(
        () => {
          const latest = presenceBodies
            .at(-1)
            ?.capabilities?.machineTools?.filter((t) => t.name.startsWith('browser_'));
          expect(latest?.map((t) => [t.name, t.ready])).toEqual([
            ['browser_navigate', true],
            ['browser_snapshot', true],
            ['browser_act', true],
          ]);
        },
        { timeout: 10_000, interval: 20 },
      );

      const latestCaps = presenceBodies.at(-1)?.capabilities;
      expect(machineCapabilitiesSchema.safeParse(latestCaps).success).toBe(true);
      for (const tool of (latestCaps?.machineTools ?? []).filter((t) =>
        t.name.startsWith('browser_'),
      )) {
        expect(tool.unavailableReason).toBeUndefined();
      }
      expect(
        existsSync(
          join(
            home,
            'tools',
            'agent-browser',
            'versions',
            AGENT_BROWSER_VERSION,
            'bin',
            'agent-browser',
          ),
        ),
      ).toBe(true);
      expect(
        existsSync(
          join(
            home,
            'tools',
            'chrome-for-testing',
            'versions',
            CHROME_FOR_TESTING_VERSION,
            CHROME_MAC_REL,
          ),
        ),
      ).toBe(true);
    } finally {
      releaseChromeDownload();
      abort.abort();
      await runner.dispose();
    }
  });

  test('failed install reports its real reason (redacted & schema-bounded) and retries until ready: true', async () => {
    vi.stubEnv('AGENT_BROWSER_BINARY', '');
    vi.stubEnv('AGENT_BROWSER_EXECUTABLE_PATH', '');

    const home = tempDir('s111-retry-home-');
    let browserAttempts = 0;
    let chromeAttempts = 0;

    const fetchImpl: typeof fetch = (async (rawInput) => {
      const url = new URL(String(rawInput));
      if (url.pathname.endsWith('/agent-browser-darwin-arm64')) {
        browserAttempts += 1;
        if (browserAttempts === 1) {
          return new Response('upstream gateway timeout', { status: 503 });
        }
        return new Response(new Uint8Array(AGENT_BROWSER_SCRIPT), { status: 200 });
      }
      if (url.pathname.endsWith('/mac-arm64/chrome-mac-arm64.zip')) {
        chromeAttempts += 1;
        if (chromeAttempts === 1) {
          return new Response(new Uint8Array(Buffer.from('corrupted-zip-bytes')), { status: 200 });
        }
        return new Response(new Uint8Array(CHROME_MAC_ZIP), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const seenReasons: Array<string | undefined> = [];
    const abort = new AbortController();
    const service = createMachineToolService({
      serverUrl: 'https://cairn.example',
      profilesRoot: join(home, 'browser-profiles'),
      cairnHome: home,
      autoInstall: true,
      platform: 'darwin',
      arch: 'arm64',
      systemChromePath: null,
      retryInitialMs: 40,
      retryMaxMs: 80,
      browserTargets: DARWIN_ARM64_BROWSER_TARGETS,
      chromeTargets: DARWIN_ARM64_CHROME_TARGETS,
      fetchImpl,
    } as Parameters<typeof createMachineToolService>[0]);

    (
      service as unknown as {
        startProvisioning?: (opts: { signal: AbortSignal; onChange: () => void }) => void;
      }
    ).startProvisioning?.({
      signal: abort.signal,
      onChange: () => {
        seenReasons.push(service.list()[0]?.unavailableReason);
      },
    });

    try {
      // First failure: agent-browser HTTP 503 must be surfaced instead of "is not installed".
      await vi.waitFor(
        () => {
          expect(seenReasons.some((r) => r?.includes('HTTP 503'))).toBe(true);
        },
        { timeout: 5_000, interval: 10 },
      );

      // Second failure (after retry): Chrome checksum mismatch must be surfaced.
      await vi.waitFor(
        () => {
          expect(seenReasons.some((r) => r?.includes('checksum mismatch'))).toBe(true);
        },
        { timeout: 5_000, interval: 10 },
      );

      // Third attempt (after retry): both succeed and browser tools flip to ready: true!
      await vi.waitFor(
        () => {
          const browserTools = service.list().filter((tool) => tool.name.startsWith('browser_'));
          expect(browserTools.length).toBe(3);
          expect(browserTools.every((tool) => tool.ready)).toBe(true);
        },
        { timeout: 10_000, interval: 20 },
      );

      for (const reason of seenReasons) {
        if (reason !== undefined) {
          expect(reason).not.toBe('agent-browser is not installed on this computer');
          expect(reason).not.toBe('Chrome is not installed on this computer');
          expect(reason.length).toBeLessThanOrEqual(300);
        }
      }
      expect(browserAttempts).toBeGreaterThanOrEqual(2);
      expect(chromeAttempts).toBeGreaterThanOrEqual(2);
    } finally {
      abort.abort();
    }
  });

  test('production runner (outside Vitest, with no autoInstall flag or env var) auto-provisions by default and bounds/redacts long errors', async () => {
    vi.stubEnv('AGENT_BROWSER_BINARY', '');
    vi.stubEnv('AGENT_BROWSER_EXECUTABLE_PATH', '');

    const home = tempDir('s111-prod-default-');
    let attempt = 0;
    const fetchImpl: typeof fetch = (async (rawInput) => {
      const url = new URL(String(rawInput));
      if (url.pathname.endsWith('/agent-browser-darwin-arm64')) {
        attempt += 1;
        if (attempt === 1) {
          throw new Error(
            `Authorization: Bearer sk-live-supersecret1234567890abcdef ${'detail-'.repeat(70)}`,
          );
        }
        return new Response(new Uint8Array(AGENT_BROWSER_SCRIPT), { status: 200 });
      }
      if (url.pathname.endsWith('/mac-arm64/chrome-mac-arm64.zip')) {
        return new Response(new Uint8Array(CHROME_MAC_ZIP), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const globals = globalThis as Record<string, unknown>;
    const savedVitest = process.env.VITEST;
    const savedWorkerId = process.env.VITEST_WORKER_ID;
    const savedPoolId = process.env.VITEST_POOL_ID;
    const savedAutoInstall = process.env.CAIRN_AGENT_BROWSER_AUTO_INSTALL;
    const hadWorkerGlobal = '__vitest_worker__' in globals;
    const savedWorkerGlobal = globals.__vitest_worker__;

    let service: ReturnType<typeof createMachineToolService>;
    try {
      delete process.env.VITEST;
      delete process.env.VITEST_WORKER_ID;
      delete process.env.VITEST_POOL_ID;
      delete process.env.CAIRN_AGENT_BROWSER_AUTO_INSTALL;
      delete globals.__vitest_worker__;

      service = createMachineToolService({
        serverUrl: 'https://cairn.example',
        profilesRoot: join(home, 'browser-profiles'),
        cairnHome: home,
        platform: 'darwin',
        arch: 'arm64',
        systemChromePath: null,
        retryInitialMs: 40,
        retryMaxMs: 80,
        browserTargets: DARWIN_ARM64_BROWSER_TARGETS,
        chromeTargets: DARWIN_ARM64_CHROME_TARGETS,
        fetchImpl,
      } as Parameters<typeof createMachineToolService>[0]);
    } finally {
      if (savedVitest !== undefined) process.env.VITEST = savedVitest;
      if (savedWorkerId !== undefined) process.env.VITEST_WORKER_ID = savedWorkerId;
      if (savedPoolId !== undefined) process.env.VITEST_POOL_ID = savedPoolId;
      if (savedAutoInstall !== undefined) {
        process.env.CAIRN_AGENT_BROWSER_AUTO_INSTALL = savedAutoInstall;
      }
      if (hadWorkerGlobal) globals.__vitest_worker__ = savedWorkerGlobal;
    }

    const abort = new AbortController();
    const reasons: string[] = [];
    (
      service as unknown as {
        startProvisioning?: (opts: { signal: AbortSignal; onChange: () => void }) => void;
      }
    ).startProvisioning?.({
      signal: abort.signal,
      onChange: () => {
        const reason = service.list()[0]?.unavailableReason;
        if (reason !== undefined) reasons.push(reason);
      },
    });

    try {
      await vi.waitFor(
        () => {
          const browserTools = service.list().filter((tool) => tool.name.startsWith('browser_'));
          expect(browserTools.length).toBe(3);
          expect(browserTools.every((tool) => tool.ready)).toBe(true);
        },
        { timeout: 10_000, interval: 20 },
      );
      const failedReason = reasons.find((r) => r.includes('install failed'));
      expect(failedReason).toBeDefined();
      expect(failedReason).not.toContain('sk-live-supersecret1234567890abcdef');
      expect(failedReason?.length).toBeLessThanOrEqual(300);
    } finally {
      abort.abort();
    }
  });
});
