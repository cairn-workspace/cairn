import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HarnessRefusal } from './harness.js';
import {
  assertIsolatedWhenRequired,
  HOST_ACCEPTANCE_ENV_REL,
  type IsolationProbes,
  isDockerSocketAccessible,
  isPathReadable,
  isTcpReachable,
  PROD_LOOPBACK_HOST,
  PROD_LOOPBACK_PORT,
  REQUIRE_SANDBOX_ENV,
  readNoNewPrivs,
  realProbes,
} from './isolation.js';

const isolatedProbes = (overrides: Partial<IsolationProbes> = {}): IsolationProbes => ({
  noNewPrivs: () => true,
  metadataReachable: async () => false,
  dockerSocketAccessible: () => false,
  prodLoopbackReachable: async () => false,
  hostConfigAccessible: () => false,
  ...overrides,
});

describe('assertIsolatedWhenRequired', () => {
  it('does nothing and never probes when the env flag is unset or empty', async () => {
    const noNewPrivs = vi.fn(() => false);
    const metadataReachable = vi.fn(async () => true);
    const dockerSocketAccessible = vi.fn(() => true);
    const probes: IsolationProbes = { noNewPrivs, metadataReachable, dockerSocketAccessible };

    await expect(assertIsolatedWhenRequired({}, probes)).resolves.toBeUndefined();
    await expect(
      assertIsolatedWhenRequired({ [REQUIRE_SANDBOX_ENV]: '' }, probes),
    ).resolves.toBeUndefined();
    expect(noNewPrivs).not.toHaveBeenCalled();
    expect(metadataReachable).not.toHaveBeenCalled();
    expect(dockerSocketAccessible).not.toHaveBeenCalled();
  });

  it('passes when the env flag is set and all probes confirm isolation', async () => {
    await expect(
      assertIsolatedWhenRequired({ [REQUIRE_SANDBOX_ENV]: '1' }, isolatedProbes()),
    ).resolves.toBeUndefined();
  });

  it('throws HarnessRefusal naming NoNewPrivs when only NoNewPrivs fails', async () => {
    await expect(
      assertIsolatedWhenRequired(
        { [REQUIRE_SANDBOX_ENV]: '1' },
        isolatedProbes({ noNewPrivs: () => false }),
      ),
    ).rejects.toThrow(HarnessRefusal);
    await expect(
      assertIsolatedWhenRequired(
        { [REQUIRE_SANDBOX_ENV]: '1' },
        isolatedProbes({ noNewPrivs: () => false }),
      ),
    ).rejects.toThrow(/NoNewPrivs/i);
  });

  it('throws HarnessRefusal naming metadata when only metadata reachability fails', async () => {
    await expect(
      assertIsolatedWhenRequired(
        { [REQUIRE_SANDBOX_ENV]: '1' },
        isolatedProbes({ metadataReachable: async () => true }),
      ),
    ).rejects.toThrow(HarnessRefusal);
    await expect(
      assertIsolatedWhenRequired(
        { [REQUIRE_SANDBOX_ENV]: '1' },
        isolatedProbes({ metadataReachable: async () => true }),
      ),
    ).rejects.toThrow(/169\.254\.169\.254|metadata/i);
  });

  it('throws HarnessRefusal naming docker socket when only docker socket access fails', async () => {
    await expect(
      assertIsolatedWhenRequired(
        { [REQUIRE_SANDBOX_ENV]: '1' },
        isolatedProbes({ dockerSocketAccessible: () => true }),
      ),
    ).rejects.toThrow(HarnessRefusal);
    await expect(
      assertIsolatedWhenRequired(
        { [REQUIRE_SANDBOX_ENV]: '1' },
        isolatedProbes({ dockerSocketAccessible: () => true }),
      ),
    ).rejects.toThrow(/docker/i);
  });

  it('throws HarnessRefusal when prod loopback 127.0.0.1:8787 or host acceptance env is accessible', async () => {
    await expect(
      assertIsolatedWhenRequired(
        { [REQUIRE_SANDBOX_ENV]: '1' },
        isolatedProbes({ prodLoopbackReachable: async () => true }),
      ),
    ).rejects.toThrow(new RegExp(`${PROD_LOOPBACK_HOST}:${PROD_LOOPBACK_PORT}`));

    await expect(
      assertIsolatedWhenRequired(
        { [REQUIRE_SANDBOX_ENV]: '1' },
        isolatedProbes({ hostConfigAccessible: () => true }),
      ),
    ).rejects.toThrow(/self-use-acceptance\.env/);
  });

  it('names every failed probe when multiple probes fail together', async () => {
    const error = await assertIsolatedWhenRequired(
      { [REQUIRE_SANDBOX_ENV]: '1' },
      {
        noNewPrivs: () => false,
        metadataReachable: async () => true,
        dockerSocketAccessible: () => true,
        prodLoopbackReachable: async () => true,
        hostConfigAccessible: () => true,
      },
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(HarnessRefusal);
    const message = (error as Error).message;
    expect(message).toMatch(/NoNewPrivs/i);
    expect(message).toMatch(/169\.254\.169\.254|metadata/i);
    expect(message).toMatch(/docker/i);
    expect(message).toMatch(/127\.0\.0\.1:8787/);
    expect(message).toMatch(/self-use-acceptance\.env/);
  });
});

describe('real isolation probes against local fakes', () => {
  const originalHome = process.env.HOME;
  const tempDirs: string[] = [];
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'self-use-iso-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('reads NoNewPrivs from a proc status file', () => {
    const dir = tempDir();
    const enabled = join(dir, 'status-1');
    const disabled = join(dir, 'status-0');
    writeFileSync(enabled, 'Name:\tnode\nNoNewPrivs:\t1\nSeccomp:\t2\n');
    writeFileSync(disabled, 'Name:\tnode\nNoNewPrivs:\t0\nSeccomp:\t0\n');

    expect(readNoNewPrivs(enabled)).toBe(true);
    expect(readNoNewPrivs(disabled)).toBe(false);
    expect(readNoNewPrivs(join(dir, 'missing'))).toBe(false);
  });

  it('detects a listening loopback TCP server as reachable and a closed port as unreachable', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      server.close();
      throw new Error('expected TCP server address');
    }
    const { port } = address;
    try {
      await expect(isTcpReachable('127.0.0.1', port, 1_000)).resolves.toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await expect(isTcpReachable('127.0.0.1', port, 1_000)).resolves.toBe(false);
  });

  it('treats an accessible file as exposed and detects outer host acceptance env even when HOME is cairn-eval/work/home', () => {
    const dir = tempDir();
    const accessible = join(dir, 'accessible.sock');
    const unreadable = join(dir, 'unreadable.sock');
    const missing = join(dir, 'missing.sock');
    writeFileSync(accessible, '');
    chmodSync(accessible, 0o600);
    writeFileSync(unreadable, '');
    chmodSync(unreadable, 0o000);
    try {
      expect(isDockerSocketAccessible([accessible])).toBe(true);
      expect(isDockerSocketAccessible([missing, accessible])).toBe(true);
      expect(isDockerSocketAccessible([missing])).toBe(false);
      expect(isDockerSocketAccessible([unreadable])).toBe(false);
      expect(isDockerSocketAccessible([unreadable, missing])).toBe(false);
    } finally {
      chmodSync(unreadable, 0o600);
    }

    const outerHome = tempDir();
    const sandboxHome = join(outerHome, 'cairn-eval', 'work', 'home');
    mkdirSync(sandboxHome, { recursive: true });
    process.env.HOME = sandboxHome;
    expect(realProbes.hostConfigAccessible()).toBe(false);

    const leakedEnv = join(outerHome, HOST_ACCEPTANCE_ENV_REL);
    mkdirSync(dirname(leakedEnv), { recursive: true });
    writeFileSync(leakedEnv, 'SELF_USE_ANTHROPIC_API_KEY=leak\n', { mode: 0o400 });
    expect(isPathReadable([leakedEnv])).toBe(true);
    expect(realProbes.hostConfigAccessible()).toBe(true);
  });
});
