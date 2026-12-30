import { execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { assertSelfContainedBundle } from '../../../scripts/release/esbuild-bundle-guard.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const DAEMON_ROOT = resolve(TEST_DIR, '..');
const REPO_ROOT = resolve(DAEMON_ROOT, '../..');

describe('runner bundle relocation (self-contained after build tree deletion)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('builds cli.mjs + pi-rpc-entry.mjs + jiti-babel.cjs, deletes the build tree, and starts a real pi RPC session from a relocated directory', async () => {
    const buildTree = mkdtempSync(join(tmpdir(), 'cairn-runner-build-'));
    const relocatedRoot = mkdtempSync(join(tmpdir(), 'cairn-runner-relocated-'));
    tempDirs.push(buildTree, relocatedRoot);

    const stagedDaemon = join(buildTree, 'apps', 'daemon');
    const stagedServer = join(buildTree, 'apps', 'server');
    const stagedScripts = join(buildTree, 'scripts');
    mkdirSync(stagedDaemon, { recursive: true });
    mkdirSync(stagedServer, { recursive: true });
    mkdirSync(stagedScripts, { recursive: true });

    cpSync(join(DAEMON_ROOT, 'src'), join(stagedDaemon, 'src'), { recursive: true });
    cpSync(join(DAEMON_ROOT, 'build.mjs'), join(stagedDaemon, 'build.mjs'));
    cpSync(join(DAEMON_ROOT, 'externals.mjs'), join(stagedDaemon, 'externals.mjs'));
    cpSync(join(DAEMON_ROOT, 'package.json'), join(stagedDaemon, 'package.json'));
    cpSync(
      join(REPO_ROOT, 'apps', 'server', 'build-info-resolve.mjs'),
      join(stagedServer, 'build-info-resolve.mjs'),
    );
    mkdirSync(join(stagedScripts, 'release'), { recursive: true });
    cpSync(
      join(REPO_ROOT, 'scripts', 'release', 'esbuild-bundle-guard.mjs'),
      join(stagedScripts, 'release', 'esbuild-bundle-guard.mjs'),
    );
    cpSync(
      join(REPO_ROOT, 'apps', 'server', 'pi-rpc-build.mjs'),
      join(stagedServer, 'pi-rpc-build.mjs'),
    );

    symlinkSync(join(REPO_ROOT, 'node_modules'), join(buildTree, 'node_modules'));
    symlinkSync(join(REPO_ROOT, 'packages'), join(buildTree, 'packages'));
    if (existsSync(join(DAEMON_ROOT, 'node_modules'))) {
      symlinkSync(join(DAEMON_ROOT, 'node_modules'), join(stagedDaemon, 'node_modules'));
    }
    if (existsSync(join(REPO_ROOT, 'apps', 'server', 'node_modules'))) {
      symlinkSync(
        join(REPO_ROOT, 'apps', 'server', 'node_modules'),
        join(stagedServer, 'node_modules'),
      );
    }

    const outBundleDir = join(buildTree, 'out-bundle');
    execFileSync(process.execPath, [join(stagedDaemon, 'build.mjs')], {
      cwd: stagedDaemon,
      env: {
        ...process.env,
        CAIRN_DAEMON_BUILD_OUTDIR: outBundleDir,
        CAIRN_BUILD_VERSION: '0.2.3-relocation-test',
      },
      stdio: 'pipe',
    });

    expect(existsSync(join(outBundleDir, 'cli.mjs'))).toBe(true);
    expect(existsSync(join(outBundleDir, 'pi-rpc-entry.mjs'))).toBe(true);
    expect(existsSync(join(outBundleDir, 'cairn-oar-mcp-bridge.mjs'))).toBe(true);
    expect(existsSync(join(outBundleDir, 'jiti-babel.cjs'))).toBe(true);

    const relocatedRunnerDir = join(relocatedRoot, 'runner');
    cpSync(outBundleDir, relocatedRunnerDir, { recursive: true });

    rmSync(buildTree, { recursive: true, force: true });
    expect(existsSync(buildTree)).toBe(false);

    const cliCode = readFileSync(join(relocatedRunnerDir, 'cli.mjs'), 'utf8');
    const piRpcCode = readFileSync(join(relocatedRunnerDir, 'pi-rpc-entry.mjs'), 'utf8');
    const mcpBridgeCode = readFileSync(
      join(relocatedRunnerDir, 'cairn-oar-mcp-bridge.mjs'),
      'utf8',
    );
    expect(cliCode).not.toContain(buildTree);
    expect(piRpcCode).not.toContain(buildTree);
    expect(mcpBridgeCode).not.toContain(buildTree);
    expect(() => assertSelfContainedBundle(join(relocatedRunnerDir, 'cli.mjs'))).not.toThrow();
    expect(() =>
      assertSelfContainedBundle(join(relocatedRunnerDir, 'pi-rpc-entry.mjs')),
    ).not.toThrow();
    expect(() =>
      assertSelfContainedBundle(join(relocatedRunnerDir, 'cairn-oar-mcp-bridge.mjs')),
    ).not.toThrow();

    const mcpBridgeHelp = execFileSync(
      process.execPath,
      [join(relocatedRunnerDir, 'cairn-oar-mcp-bridge.mjs'), '--help'],
      {
        cwd: relocatedRoot,
        encoding: 'utf8',
      },
    );
    expect(mcpBridgeHelp).toContain('mcp-bridge');

    const relocatedHome = join(relocatedRoot, 'home');
    const piAgentDir = join(relocatedRoot, 'pi-agent');
    mkdirSync(relocatedHome, { recursive: true });
    mkdirSync(piAgentDir, { recursive: true });

    const pkg = JSON.parse(readFileSync(join(DAEMON_ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    const cliVersion = execFileSync(
      process.execPath,
      [join(relocatedRunnerDir, 'cli.mjs'), '--version'],
      {
        cwd: relocatedRunnerDir,
        encoding: 'utf8',
        env: { ...process.env, HOME: relocatedHome },
      },
    ).trim();
    expect(cliVersion).toBe(pkg.version);

    const child = spawn(
      process.execPath,
      [join(relocatedRunnerDir, 'pi-rpc-entry.mjs'), '--mode', 'rpc', '--no-session'],
      {
        cwd: relocatedRoot,
        env: {
          ...process.env,
          HOME: relocatedHome,
          PI_CODING_AGENT_DIR: piAgentDir,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    try {
      const response = await new Promise<Record<string, unknown>>((resolvePromise, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Timed out waiting for relocated pi RPC get_state response'));
        }, 30_000);
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(
            new Error(`Relocated pi RPC exited prematurely (code=${String(code)}): ${stderr}`),
          );
        });

        const rl = createInterface({ input: child.stdout });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) return;
          try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            if (parsed.type === 'response' && parsed.command === 'get_state') {
              clearTimeout(timer);
              rl.close();
              resolvePromise(parsed);
            }
          } catch {}
        });

        child.stdin.write('{"id":"req-reloc-1","type":"get_state"}\n');
      });

      expect(response.success).toBe(true);
    } finally {
      const exited = new Promise<void>((done) => {
        if (child.exitCode !== null || child.killed) {
          done();
          return;
        }
        child.once('exit', () => done());
        setTimeout(done, 2_000).unref();
      });
      child.kill('SIGTERM');
      await exited;
    }
  }, 120_000);
});
