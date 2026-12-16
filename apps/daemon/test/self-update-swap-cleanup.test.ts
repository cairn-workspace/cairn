import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { runForeground } from '../src/cli.js';
import type { DesktopController } from '../src/desktop/desktop-stream.js';
import { createWarmDesktopStreamPool } from '../src/desktop/desktop-stream.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import type { MachineToolService } from '../src/machine-tools/service.js';
import { statePaths } from '../src/state.js';
import { testTempDir } from './test-temp-dir.js';

function fakeDesktopController(): {
  controller: DesktopController;
  closeSpy: ReturnType<typeof vi.fn>;
} {
  const closeSpy = vi.fn(async () => {});
  const controller = {
    current: () => ({
      available: false,
      ready: false,
      reason: 'disabled',
      platform: process.platform,
    }),
    refresh: vi.fn(async () => ({
      available: false,
      ready: false,
      reason: 'disabled',
      platform: process.platform,
    })),
    resolveToolDriver: vi.fn(async () => {
      throw new Error('unavailable');
    }),
    install: vi.fn(async () => ({ ok: false, reason: 'disabled' })),
    openPermissionSettings: vi.fn(async () => {}),
    startDriver: vi.fn(async () => ({ ok: false, reason: 'disabled' })),
    connectScreen: vi.fn(async () => {
      throw new Error('unavailable');
    }),
    mcpClient: {
      close: vi.fn(async () => {}),
    },
    close: closeSpy,
  } as never;
  return { controller, closeSpy };
}

function fakeMachineTools(): MachineToolService {
  return {
    snapshot: () => ({ browserReady: false, desktopReady: false }),
    callTool: vi.fn(async () => ({ ok: false, error: 'disabled' })),
    setOwnerControlProbe: vi.fn(),
    close: vi.fn(async () => {}),
  } as never;
}

function writeTestMachineJson(home: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, 'machine.json'),
    JSON.stringify({
      machineId: 'machine-s5471',
      token: 'c'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://127.0.0.1:8787',
    }),
  );
}

function sseFetchImpl(): typeof fetch {
  const encoder = new TextEncoder();
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/events')) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-1' })}\n\n`,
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
    return Response.json({ ok: true });
  }) as typeof fetch;
}

test('connectOarMachineRunner.dispose() closes injected desktop controller (regression for #5471)', async () => {
  const home = testTempDir('s5471-desktop-close-');
  writeTestMachineJson(home);
  const paths = statePaths(home, join(home, 'workspaces'));
  const { controller: desktop, closeSpy } = fakeDesktopController();
  const stopController = new AbortController();

  const runner = await connectOarMachineRunner({
    config: {
      home,
      workspacesDir: paths.workspacesDir,
      serverUrl: 'http://127.0.0.1:8787',
      name: 'test-runner',
      foreground: true,
      skillsDir: join(home, 'skills'),
      mcpConfigPath: join(home, 'mcp.json'),
      hookTimeoutMs: 5_000,
    },
    paths,
    logger: {
      machine: vi.fn(),
      raw: vi.fn(),
      session: vi.fn(),
    } as never,
    signal: stopController.signal,
    release: {
      version: '0.1.1337',
      autoUpdate: () => ({ supported: true, state: 'idle' }),
    },
    probeCapabilities: async () => ({
      runtimes: [],
      tools: [],
      browserReady: false,
      desktopReady: false,
    }),
    desktop,
    machineTools: fakeMachineTools(),
    fetchImpl: sseFetchImpl(),
  });

  await runner.dispose();
  expect(closeSpy).toHaveBeenCalledTimes(1);
});

test('createWarmDesktopStreamPool.dispose() terminates SIGTERM-ignoring child via SIGKILL fallback (regression for #5471)', async () => {
  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"],
    { stdio: 'ignore' },
  );
  const pid = child.pid;
  expect(pid).toBeDefined();

  await new Promise((resolve) => setTimeout(resolve, 150));

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    },
  );

  const pool = createWarmDesktopStreamPool({ killGraceMs: 250 });
  pool.set(':99', {
    display: ':99',
    port: 5999,
    child,
    activeConnections: 0,
    idleTimer: null,
  });

  pool.dispose();

  const outcome = await Promise.race([
    exitPromise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
  ]);

  if (outcome === null) {
    try {
      child.kill('SIGKILL');
    } catch {}
  }
  expect(outcome).not.toBeNull();
  expect(outcome?.signal).toBe('SIGKILL');
  expect(existsSync(`/proc/${pid}`)).toBe(false);
});

test('runForeground explicitly exits with selfUpdateExitCode after dispose and lock release (regression for #5471)', async () => {
  const home = testTempDir('s5471-foreground-exit-');
  const workspacesDir = join(home, 'workspaces');
  mkdirSync(workspacesDir, { recursive: true });
  const lockPath = join(home, 'runner.lock');
  let lockExistsAtExit = true;
  const events: string[] = [];
  const exitSpy = vi.fn((code: number) => {
    lockExistsAtExit = existsSync(lockPath);
    events.push(`exit:${code}`);
  });

  const prevHome = process.env.CAIRN_HOME;
  process.env.CAIRN_HOME = home;
  try {
    await runForeground(
      { workspacesDir, server: 'http://127.0.0.1:8787' },
      {
        connectRunner: async () => ({
          machineId: 'machine-s5471',
          stream: {} as never,
          done: Promise.resolve(),
          selfUpdateExitCode: 75,
          dispose: async () => {
            events.push('dispose');
          },
        }),
        exitProcess: exitSpy,
      },
    );
  } finally {
    if (prevHome === undefined) delete process.env.CAIRN_HOME;
    else process.env.CAIRN_HOME = prevHome;
    process.exitCode = undefined;
  }

  expect(events).toEqual(['dispose', 'exit:75']);
  expect(exitSpy).toHaveBeenCalledWith(75);
  expect(lockExistsAtExit).toBe(false);
});
