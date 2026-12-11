import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  createHostRestarter,
  launchServicesCommand,
  type ReplacementTarget,
  startReplacement,
} from '../src/host-restart.js';
import { relaunchWindowAtRoot } from '../src/relaunch-window.js';

function fakeExecutable(root: string, status = 0): { executable: string; record: string } {
  const executable = join(root, 'open');
  const record = join(root, 'launched.txt');
  writeFileSync(
    executable,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\necho 'LSOpenURLsWithRole() failed' >&2\nexit ${status}\n`,
  );
  chmodSync(executable, 0o755);
  return { executable, record };
}

function sleepingProcess(): { pid: number; stop: () => Promise<void> } {
  const child = spawn('/bin/sh', ['-c', 'exec sleep 30'], { stdio: 'ignore' });
  return {
    pid: child.pid ?? 0,
    stop: () =>
      new Promise((done) => {
        if (child.exitCode !== null || child.signalCode !== null) return done();
        child.once('exit', () => done());
        child.kill('SIGKILL');
      }),
  };
}

async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((wake) => setTimeout(wake, 50));
  }
  return false;
}

function target(overrides: Partial<ReplacementTarget>): ReplacementTarget {
  return { pid: 1, command: ['/bin/true'], logPath: '/dev/null', ...overrides };
}

async function waitForLine(path: string, text: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const log = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (log.includes(text)) return log;
    await new Promise((wake) => setTimeout(wake, 50));
  }
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

describe('host switch restart', () => {
  test('launches the replacement only after the old process is gone, with its arguments intact', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-host-restart-'));
    const { executable, record } = fakeExecutable(root);
    const old = sleepingProcess();
    try {
      startReplacement(
        target({
          pid: old.pid,
          command: [executable, '--user-data-dir=/tmp/a b', '--cairn-shell={"localMode":true}'],
        }),
      );
      await new Promise((wake) => setTimeout(wake, 1_000));
      expect(existsSync(record), 'the replacement started while the old process was alive').toBe(
        false,
      );
      await old.stop();
      expect(await waitForFile(record, 4_000), 'the replacement never started').toBe(true);
      expect(readFileSync(record, 'utf8').trim().split('\n')).toEqual([
        '--user-data-dir=/tmp/a b',
        '--cairn-shell={"localMode":true}',
      ]);
    } finally {
      await old.stop();
    }
  }, 15_000);

  test('opens the new copy through LaunchServices, so the quitting app cannot take it down', () => {
    expect(
      launchServicesCommand(
        '/Applications/Cairn.app/Contents/MacOS/Cairn',
        ['--user-data-dir=/tmp/a b'],
        false,
      ),
    ).toEqual([
      '/usr/bin/open',
      '-n',
      '-a',
      '/Applications/Cairn.app',
      '--args',
      '--user-data-dir=/tmp/a b',
    ]);
    expect(
      launchServicesCommand('/Applications/Cairn.app/Contents/MacOS/Cairn', ['--x'], true),
    ).toEqual(['/usr/bin/open', '-n', '-g', '-a', '/Applications/Cairn.app', '--args', '--x']);
  });

  test('writes the hand-off to the log once the old process is gone', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-host-restart-'));
    const { executable } = fakeExecutable(root);
    const logPath = join(root, 'update.log');
    const old = sleepingProcess();
    try {
      startReplacement(target({ pid: old.pid, command: [executable], logPath }));
      await old.stop();
      const log = await waitForLine(logPath, 'relaunch handed to LaunchServices', 4_000);
      expect(log).toContain(`relaunch handed to LaunchServices after pid ${old.pid} exited`);
    } finally {
      await old.stop();
    }
  }, 15_000);

  test('writes a failed launch and its error to the log instead of failing silently', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-host-restart-'));
    const { executable } = fakeExecutable(root, 1);
    const logPath = join(root, 'update.log');
    startReplacement(target({ pid: 999_999, command: [executable], logPath }));
    const log = await waitForLine(logPath, 'relaunch failed', 4_000);
    expect(log).toContain('LSOpenURLsWithRole() failed');
    expect(log).toContain(`relaunch failed: ${executable} exited 1 after pid 999999 exited`);
  }, 15_000);

  test('remembers the window on the first page so the other host does not open the old path', () => {
    const saved = relaunchWindowAtRoot(
      {
        isVisible: () => true,
        isMinimized: () => false,
        isMaximized: () => false,
        isFullScreen: () => false,
        url: 'http://127.0.0.1:54400/app/projects/p_123?tab=runs',
      },
      'http://127.0.0.1:54400',
    );
    expect(saved.path).toBe('/');
    expect(saved.visible).toBe(true);
  });

  test('remembers the window, starts the waiter with this process, then quits', () => {
    const order: string[] = [];
    let argv: string[] = [];
    createHostRestarter(((_command: string, args: string[]) => {
      order.push('start');
      argv = args;
      return { on: () => {}, unref: () => {} } as never;
    }) as never)(
      {
        rememberWindow: () => order.push('remember'),
        quit: () => order.push('quit'),
        fallback: () => order.push('fallback'),
      },
      target({ pid: 4242, command: ['/usr/bin/open', '-n'], logPath: '/tmp/update.log' }),
    );
    expect(order).toEqual(['remember', 'start', 'quit']);
    expect(argv.slice(3)).toEqual(['/tmp/update.log', '4242', '/usr/bin/open', '-n']);
  });

  test('falls back to the in-process relaunch when the waiter cannot spawn', () => {
    const order: string[] = [];
    createHostRestarter(((_command: string, _args: string[]) => {
      order.push('start');
      const emitter = new EventEmitter() as EventEmitter & { unref: () => void };
      emitter.unref = () => {};
      setImmediate(() => emitter.emit('error', new Error('spawn /bin/sh ENOENT')));
      return emitter as never;
    }) as never)(
      {
        rememberWindow: () => order.push('remember'),
        quit: () => order.push('quit'),
        fallback: () => order.push('fallback'),
      },
      target({}),
    );
    return new Promise((done) =>
      setImmediate(() =>
        setImmediate(() => {
          expect(order).toEqual(['remember', 'start', 'quit', 'fallback']);
          done(undefined);
        }),
      ),
    );
  });

  test('the host switch path starts the waiter instead of asking Electron to relaunch', () => {
    const source = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    const start = source.indexOf('function switchDesktopHost(');
    const end = source.indexOf('\n}\n', start);
    expect(start, 'switchDesktopHost is missing from main.ts').toBeGreaterThan(-1);
    const body = source.slice(start, end);
    expect(body).toContain('restart: restartForSwitch');
    expect(body).not.toContain('app.relaunch');
  });

  test('starts one replacement when a second switch arrives mid-quit', () => {
    const launched: string[][] = [];
    const restart = createHostRestarter(((_command: string, args: string[]) => {
      launched.push(args);
      return { on: () => {}, unref: () => {} } as never;
    }) as never);
    const hooks = { rememberWindow: () => {}, quit: () => {}, fallback: () => {} };
    restart(hooks, target({ pid: 77, command: ['/bin/true', 'a'] }));
    restart(hooks, target({ pid: 77, command: ['/bin/true', 'b'] }));
    expect(launched).toHaveLength(1);
    expect(launched[0]?.slice(4)).toEqual(['77', '/bin/true', 'a']);
  });
});
