import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type CommandResolution,
  createNodeSidecarAdapters,
  createSidecarLifecycleManager,
  type SidecarAdapters,
  type SidecarChildProcess,
  type SidecarClockAdapter,
  type SidecarFsAdapter,
  type SidecarHttpAdapter,
  type SidecarHttpResponse,
  type SidecarProcessAdapter,
} from '../src/node/client-host/sidecar.js';
import {
  ACCESS_TOKEN_FILE_NAME,
  formatAccessTokenFile,
  parseAccessTokenFile,
} from '../src/tools/access-token-file.js';
import { ENV_VARS } from '../src/ui-tokens/brand.js';

interface FakeChildRecord {
  pid: number;
  spec: CommandResolution;
  process: SidecarChildProcess;
}

function createFakeChild(pid: number, spec: CommandResolution): FakeChildRecord {
  let exitCode: number | null = null;
  let killed = false;
  const listeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();
  return {
    pid,
    spec,
    process: {
      get pid() {
        return pid;
      },
      get exitCode() {
        return exitCode;
      },
      get killed() {
        return killed;
      },
      kill(signal) {
        if (exitCode === null) {
          exitCode = 0;
          killed = true;
          for (const listener of listeners) {
            listener(0, typeof signal === 'string' ? signal : 'SIGTERM');
          }
        }
        return true;
      },
      onExit(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      async waitForExit() {
        return;
      },
    },
  };
}

function createMemoryFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const dirs = new Set<string>();
  const privateWrites: string[] = [];
  const fs: SidecarFsAdapter = {
    exists: (p) => files.has(p) || dirs.has(p),
    mkdir: (p) => {
      dirs.add(p);
    },
    readText: (p) => files.get(p) ?? null,
    writeTextPrivate: (p, content) => {
      files.set(p, content);
      privateWrites.push(p);
    },
  };
  return { fs, files, privateWrites };
}

function jsonResponse(status: number, body: unknown): SidecarHttpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
  };
}

function createClock(): SidecarClockAdapter {
  let now = 1_700_000_000_000;
  return {
    async sleep(ms) {
      now += ms;
    },
    now: () => now,
  };
}

describe('embedded desktop server remote pairing defaults (#8138)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('startLocal writes a 0600 access token, binds 0.0.0.0 with token auth enabled, keeps desktop loopback origin, and authenticates health & runner enroll', async () => {
    const { fs, files, privateWrites } = createMemoryFs({
      '/res/node': '',
      '/res/runner/dist/cli.mjs': '',
    });
    const spawned: FakeChildRecord[] = [];
    const requests: Array<{ url: string; authorization?: string }> = [];
    let nextPid = 7000;

    const processAdapter: SidecarProcessAdapter = {
      spawn(spec) {
        const record = createFakeChild(nextPid++, spec);
        spawned.push(record);
        return record.process;
      },
      killProcessGroup() {},
      isPidAlive: () => false,
      allocateLoopbackPort: async () => 8787,
      currentPid: () => 4321,
    };

    const http: SidecarHttpAdapter = {
      async fetch(url, init) {
        requests.push({ url, authorization: init?.headers?.Authorization });
        if (url.endsWith('/api/server/version')) return jsonResponse(200, { version: '0.2.3' });
        if (url.endsWith('/api/machine/enroll/start')) return jsonResponse(200, { enrollId: 'e1' });
        if (url.endsWith('/api/machine/enroll/confirm')) {
          return jsonResponse(200, { machine: { machineId: 'm1', token: 'r'.repeat(64) } });
        }
        return jsonResponse(200, {});
      },
    };

    const adapters: SidecarAdapters = {
      process: processAdapter,
      http,
      fs,
      clock: createClock(),
      runnerLock: { heldByOther: () => null },
    };

    const manager = createSidecarLifecycleManager({
      resourcesRoot: '/res',
      homeDir: '/home/cairn',
      platform: 'linux',
      adapters,
      healthMaxAttempts: 2,
      healthIntervalMs: 5,
      shutdownGraceMs: 5,
    });

    const origin = await manager.startLocal();
    expect(origin).toBe('http://127.0.0.1:8787');

    const tokenPath = `/home/cairn/${ACCESS_TOKEN_FILE_NAME}`;
    expect(privateWrites).toContain(tokenPath);
    const writtenToken = parseAccessTokenFile(files.get(tokenPath) ?? '');
    expect(writtenToken).toMatch(/^[0-9a-f]{64}$/);
    const tokenValue = writtenToken ?? '';

    const serverSpec = spawned[0]?.spec;
    expect(serverSpec?.env.HOST).toBe('0.0.0.0');
    expect(serverSpec?.env.PORT).toBe('8787');
    expect(serverSpec?.env[ENV_VARS.auth]).toBeUndefined();
    expect(serverSpec?.env[ENV_VARS.token]).toBeUndefined();

    // Token is exposed via dedicated getter and never leaked into SidecarSnapshot.
    expect('getAuthToken' in manager).toBe(true);
    const authToken = manager.getAuthToken();
    expect(authToken).toBe(tokenValue);
    expect(JSON.stringify(manager.getState())).not.toContain(tokenValue);

    const healthReq = requests.find((r) => r.url.endsWith('/api/server/version'));
    expect(healthReq?.authorization).toBe(`Bearer ${tokenValue}`);

    await manager.startLocalRunner(origin);
    const confirmReq = requests.find((r) => r.url.endsWith('/api/machine/enroll/confirm'));
    expect(confirmReq?.authorization).toBe(`Bearer ${tokenValue}`);

    await manager.shutdownAll();
    expect(manager.getAuthToken()).toBeNull();
  });

  test('startLocal reuses an existing valid access token file without overwriting it', async () => {
    const existingToken = 'a1b2c3d4'.repeat(8);
    const tokenPath = `/home/cairn/${ACCESS_TOKEN_FILE_NAME}`;
    const { fs, files, privateWrites } = createMemoryFs({
      '/res/node': '',
      [tokenPath]: formatAccessTokenFile(existingToken),
    });

    const manager = createSidecarLifecycleManager({
      resourcesRoot: '/res',
      homeDir: '/home/cairn',
      platform: 'linux',
      adapters: {
        process: {
          spawn: (spec) => createFakeChild(8001, spec).process,
          killProcessGroup() {},
          isPidAlive: () => false,
          allocateLoopbackPort: async () => 8787,
          currentPid: () => 4321,
        },
        http: { fetch: async () => jsonResponse(200, { version: '0.2.3' }) },
        fs,
        clock: createClock(),
        runnerLock: { heldByOther: () => null },
      },
      healthMaxAttempts: 2,
      healthIntervalMs: 5,
      shutdownGraceMs: 5,
    });

    await manager.startLocal();
    expect(privateWrites).not.toContain(tokenPath);
    expect(parseAccessTokenFile(files.get(tokenPath) ?? '')).toBe(existingToken);
    expect(manager.getAuthToken()).toBe(existingToken);
    await manager.shutdownAll();
  });

  test('real node sidecar strips inherited CAIRN_AUTH=off / CAIRN_TOKEN and writes 0600 token while falling back cleanly when preferred port is held', {
    timeout: 20_000,
  }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-sidecar-pair-'));
    tempDirs.push(root);
    const resourcesRoot = join(root, 'resources');
    const homeDir = join(root, 'home');
    const serverDist = join(resourcesRoot, 'server', 'dist');
    const observedPath = join(root, 'observed-env.json');
    mkdirSync(serverDist, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    writeFileSync(
      join(serverDist, 'index.mjs'),
      `
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({
  HOST: process.env.HOST ?? null,
  PORT: process.env.PORT ?? null,
  CAIRN_AUTH: process.env.CAIRN_AUTH ?? null,
  CAIRN_TOKEN: process.env.CAIRN_TOKEN ?? null,
}));
const server = createServer((req, res) => {
  if (req.url === '/api/server/version') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version: '0.2.3' }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(Number(process.env.PORT), process.env.HOST);
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
      'utf8',
    );

    // Hold a free test port on 127.0.0.1 and verify fallback when preferred port is busy.
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const heldAddr = blocker.address();
    const heldPort = typeof heldAddr === 'object' && heldAddr !== null ? heldAddr.port : 0;

    const prevAuth = process.env.CAIRN_AUTH;
    const prevToken = process.env.CAIRN_TOKEN;
    process.env.CAIRN_AUTH = 'off';
    process.env.CAIRN_TOKEN = 'stale-parent-token';

    const adapters = createNodeSidecarAdapters();
    const manager = createSidecarLifecycleManager({
      resourcesRoot,
      homeDir,
      fallbackNodeBin: process.execPath,
      adapters,
      healthMaxAttempts: 40,
      healthIntervalMs: 50,
      shutdownGraceMs: 1_500,
    });

    try {
      const origin = await manager.startLocal();
      expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const observed = JSON.parse(readFileSync(observedPath, 'utf8')) as Record<
        string,
        string | null
      >;
      expect(observed.HOST).toBe('0.0.0.0');
      expect(observed.CAIRN_AUTH).toBeNull();
      expect(observed.CAIRN_TOKEN).toBeNull();

      const tokenFile = join(homeDir, ACCESS_TOKEN_FILE_NAME);
      const token = parseAccessTokenFile(readFileSync(tokenFile, 'utf8'));
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      if (process.platform !== 'win32') {
        expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
      }

      // Check preferred port allocator directly if exported.
      const mod = (await import('../src/node/client-host/sidecar.js')) as Record<string, unknown>;
      expect(typeof mod.allocatePreferredServerPort).toBe('function');
      const allocate = mod.allocatePreferredServerPort as (preferred?: number) => Promise<number>;
      const fallbackPort = await allocate(heldPort);
      expect(fallbackPort).toBeGreaterThan(0);
      expect(fallbackPort).not.toBe(heldPort);
    } finally {
      if (prevAuth === undefined) delete process.env.CAIRN_AUTH;
      else process.env.CAIRN_AUTH = prevAuth;
      if (prevToken === undefined) delete process.env.CAIRN_TOKEN;
      else process.env.CAIRN_TOKEN = prevToken;
      await manager.shutdownAll();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
