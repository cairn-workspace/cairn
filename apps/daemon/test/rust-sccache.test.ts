import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexRuntime, type Runtime, type SessionOptions } from '@cairn/oar-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeEnvResolver } from '../src/engine/oar-runtime-env.js';
import { wrapRuntimesForReadOnlyHelpers } from '../src/runtime/oar/helper-crew/readonly-runtime.js';
import {
  DEFAULT_SCCACHE_CACHE_SIZE,
  detectSccacheBinary,
  resolveRustSccacheEnv,
  resolveSccacheCacheDir,
} from '../src/workspace/rust-sccache.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeExecutable(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const binPath = join(dir, name);
  writeFileSync(binPath, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('rust sccache auto-configuration', () => {
  it('injects RUSTC_WRAPPER, SCCACHE_DIR, and SCCACHE_CACHE_SIZE for Rust repos', () => {
    const repoDir = makeTempDir('cairn-rust-');
    const cairnHome = makeTempDir('cairn-home-');
    const binDir = makeTempDir('cairn-bin-');
    writeFileSync(join(repoDir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
    const pathBin = makeExecutable(binDir, 'sccache');

    expect(
      resolveRustSccacheEnv({
        cwd: repoDir,
        cairnHome,
        baseEnv: { PATH: binDir },
        platform: 'linux',
      }),
    ).toEqual({
      RUSTC_WRAPPER: pathBin,
      SCCACHE_DIR: resolveSccacheCacheDir(cairnHome),
      SCCACHE_CACHE_SIZE: DEFAULT_SCCACHE_CACHE_SIZE,
    });

    const homeBin = makeExecutable(join(cairnHome, 'bin'), 'sccache');
    expect(
      resolveRustSccacheEnv({ cwd: repoDir, cairnHome, baseEnv: { PATH: '' }, platform: 'linux' }),
    ).toEqual({
      RUSTC_WRAPPER: homeBin,
      SCCACHE_DIR: join(cairnHome, 'cache', 'sccache'),
      SCCACHE_CACHE_SIZE: '15G',
    });
  });

  it('respects explicit RUSTC_WRAPPER and CAIRN_DISABLE_SCCACHE=1', () => {
    const repoDir = makeTempDir('cairn-rust-');
    const cairnHome = makeTempDir('cairn-home-');
    const binDir = makeTempDir('cairn-bin-');
    writeFileSync(join(repoDir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
    makeExecutable(binDir, 'sccache');

    expect(
      resolveRustSccacheEnv({
        cwd: repoDir,
        cairnHome,
        baseEnv: { PATH: binDir },
        dispatchedEnv: { RUSTC_WRAPPER: '/custom/wrapper' },
        platform: 'linux',
      }),
    ).toEqual({});
    expect(
      resolveRustSccacheEnv({
        cwd: repoDir,
        cairnHome,
        baseEnv: { PATH: binDir, RUSTC_WRAPPER: '/host/wrapper' },
        platform: 'linux',
      }),
    ).toEqual({});
    expect(
      resolveRustSccacheEnv({
        cwd: repoDir,
        cairnHome,
        baseEnv: { PATH: binDir },
        dispatchedEnv: { CAIRN_DISABLE_SCCACHE: '1' },
        platform: 'linux',
      }),
    ).toEqual({});
    expect(
      resolveRustSccacheEnv({
        cwd: repoDir,
        cairnHome,
        baseEnv: { PATH: binDir, CAIRN_DISABLE_SCCACHE: '1' },
        platform: 'linux',
      }),
    ).toEqual({});
  });

  it('skips non-Rust repos and fails open when sccache is absent', () => {
    const jsDir = makeTempDir('cairn-js-');
    const rustDir = makeTempDir('cairn-rust-');
    const cairnHome = makeTempDir('cairn-home-');
    const binDir = makeTempDir('cairn-bin-');
    writeFileSync(join(jsDir, 'package.json'), '{"name":"demo"}\n', 'utf8');
    writeFileSync(join(rustDir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
    makeExecutable(binDir, 'sccache');

    expect(
      resolveRustSccacheEnv({
        cwd: jsDir,
        cairnHome,
        baseEnv: { PATH: binDir },
        platform: 'linux',
      }),
    ).toEqual({});
    expect(
      resolveRustSccacheEnv({ cwd: rustDir, cairnHome, baseEnv: { PATH: '' }, platform: 'linux' }),
    ).toEqual({});
  });

  it('preserves user SCCACHE_DIR/SCCACHE_CACHE_SIZE and supports Windows sccache.exe', () => {
    const repoDir = makeTempDir('cairn-rust-');
    const cairnHome = makeTempDir('cairn-home-');
    const binDir = makeTempDir('cairn-bin-');
    writeFileSync(join(repoDir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
    const sccachePath = makeExecutable(binDir, 'sccache');

    expect(
      resolveRustSccacheEnv({
        cwd: repoDir,
        cairnHome,
        baseEnv: { PATH: binDir, SCCACHE_CACHE_SIZE: '30G' },
        dispatchedEnv: { SCCACHE_DIR: '/custom/sccache-dir' },
        platform: 'linux',
      }),
    ).toEqual({
      RUSTC_WRAPPER: sccachePath,
      SCCACHE_DIR: '/custom/sccache-dir',
      SCCACHE_CACHE_SIZE: '30G',
    });

    expect(
      detectSccacheBinary({
        cairnHome: 'C:\\Users\\alice\\.cairn',
        env: { Path: 'C:\\Tools\\bin;C:\\Windows\\System32' },
        platform: 'win32',
        isExecutable: (cand) => cand === 'C:\\Tools\\bin\\sccache.exe',
      }),
    ).toBe('C:\\Tools\\bin\\sccache.exe');

    expect(
      resolveRustSccacheEnv({
        cwd: 'C:\\Work\\rust-app',
        cairnHome: 'C:\\Users\\alice\\.cairn',
        baseEnv: { Path: 'C:\\Tools\\bin', rustc_wrapper: 'C:\\custom\\wrapper.exe' },
        platform: 'win32',
        isFile: (cand) => cand === 'C:\\Work\\rust-app\\Cargo.toml',
        isExecutable: (cand) => cand === 'C:\\Tools\\bin\\sccache.exe',
      }),
    ).toEqual({});
  });

  it('injects sccache env for Worker and Helper launches', async () => {
    const repoDir = makeTempDir('cairn-worker-rust-');
    const cairnHome = makeTempDir('cairn-worker-home-');
    writeFileSync(join(repoDir, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
    const sccachePath = makeExecutable(join(cairnHome, 'bin'), 'sccache');

    const resolver = createRuntimeEnvResolver({
      home: cairnHome,
      fetchCredential: async () => ({ env: {} }),
      platform: 'linux',
    });
    const workerEnv = await resolver({
      runtime: 'codex',
      accountId: undefined,
      sessionId: 'sess-1',
      runEpoch: 1,
      cwd: repoDir,
      dispatchedEnv: {},
    });
    expect(workerEnv.RUSTC_WRAPPER).toBe(sccachePath);
    expect(workerEnv.SCCACHE_DIR).toBe(resolveSccacheCacheDir(cairnHome));
    expect(workerEnv.SCCACHE_CACHE_SIZE).toBe('15G');

    const prev = {
      CAIRN_HOME: process.env.CAIRN_HOME,
      RUSTC_WRAPPER: process.env.RUSTC_WRAPPER,
      CAIRN_DISABLE_SCCACHE: process.env.CAIRN_DISABLE_SCCACHE,
    };
    process.env.CAIRN_HOME = cairnHome;
    delete process.env.RUSTC_WRAPPER;
    delete process.env.CAIRN_DISABLE_SCCACHE;
    let capturedOpts: SessionOptions | undefined;
    const fakeRuntime: Runtime = {
      ...codexRuntime,
      async session(_inst, opts) {
        capturedOpts = opts;
        return {} as Awaited<ReturnType<Runtime['session']>>;
      },
    };
    try {
      const wrapped = wrapRuntimesForReadOnlyHelpers(new Map([['codex', fakeRuntime]]));
      const fakeInstall = {} as Parameters<Runtime['session']>[0];
      await wrapped.get('codex')?.session(fakeInstall, { cwd: repoDir, env: {} });
      expect(capturedOpts?.env?.RUSTC_WRAPPER).toBe(sccachePath);
      expect(capturedOpts?.env?.SCCACHE_DIR).toBe(resolveSccacheCacheDir(cairnHome));
      expect(capturedOpts?.env?.SCCACHE_CACHE_SIZE).toBe('15G');
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
