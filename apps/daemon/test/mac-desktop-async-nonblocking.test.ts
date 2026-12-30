import { getEventListeners } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createDesktopController } from '../src/machine/desktop/desktop-stream.js';
import { connectDesktopScreen } from '../src/machine/desktop/desktop-stream-transport.js';
import type { MacDesktopPermissions } from '../src/machine/desktop/desktop-stream-types.js';
import {
  type MacLockscreenState,
  probeMacLockscreen,
  runLockscreenCommand,
} from '../src/machine/desktop/mac-lockscreen.js';
import {
  clearMacUnlockCredentials,
  createMacUnlockPresenceCache,
  DEFAULT_MAC_UNLOCK_CACHE_TTL_MS,
  hasMacUnlockCredentials,
  loadMacUnlockCredentials,
  saveMacUnlockCredentials,
} from '../src/machine/desktop/mac-vnc-credentials.js';
import {
  isKeychainItemNotFoundError,
  runSecurityProcess,
  SecurityCommandError,
} from '../src/machine/desktop/mac-vnc-security-process.js';
import { connectMacVncStream } from '../src/machine/desktop/mac-vnc-stream.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function startNoAuthMockRfbServer(options?: {
  readonly handshakeGate?: Promise<void>;
  readonly onConnection?: () => void;
}): Promise<{
  readonly port: number;
  readonly stats: () => { readonly totalConnections: number; readonly activeSockets: number };
  readonly waitForZeroActiveSockets: (timeoutMs?: number) => Promise<number>;
  close: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  let totalConnections = 0;
  const zeroWaiters: Array<() => void> = [];
  const notifyIfZero = () => {
    if (sockets.size === 0) {
      for (const resolve of zeroWaiters.splice(0)) resolve();
    }
  };
  const server = createServer((client) => {
    totalConnections += 1;
    sockets.add(client);
    options?.onConnection?.();
    client.once('close', () => {
      sockets.delete(client);
      notifyIfZero();
    });
    let stage = 0;
    let buf = Buffer.alloc(0);
    const sendBanner = () => {
      if (!client.destroyed) {
        client.write(Buffer.from('RFB 003.008\n', 'ascii'));
      }
    };
    if (options?.handshakeGate !== undefined) {
      void options.handshakeGate.then(sendBanner);
    } else {
      sendBanner();
    }
    client.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 12) {
        buf = buf.subarray(12);
        stage = 1;
        client.write(Buffer.from([1, 1]));
      }
      if (stage === 1 && buf.length >= 1) {
        buf = buf.subarray(1);
        stage = 2;
        client.write(Buffer.from([0, 0, 0, 0]));
      }
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    stats: () => ({ totalConnections, activeSockets: sockets.size }),
    waitForZeroActiveSockets: async (timeoutMs = 1_000) => {
      if (sockets.size === 0) return 0;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const idx = zeroWaiters.indexOf(onZero);
          if (idx >= 0) zeroWaiters.splice(idx, 1);
          resolve();
        }, timeoutMs);
        timer.unref?.();
        const onZero = () => {
          clearTimeout(timer);
          resolve();
        };
        zeroWaiters.push(onZero);
      });
      return sockets.size;
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const sock of sockets) sock.destroy();
        sockets.clear();
        notifyIfZero();
        server.close(() => resolveClose());
      }),
  };
}

async function startStallingFailureRfbServer(options: {
  readonly mode: 'refuse-zero-types' | 'auth-failure' | 'auth-failure-partial-reason';
  readonly onStalled?: () => void;
}): Promise<{
  readonly port: number;
  readonly stats: () => { readonly totalConnections: number; readonly activeSockets: number };
  readonly waitForZeroActiveSockets: (timeoutMs?: number) => Promise<number>;
  close: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  let totalConnections = 0;
  const zeroWaiters: Array<() => void> = [];
  const notifyIfZero = () => {
    if (sockets.size === 0) {
      for (const resolve of zeroWaiters.splice(0)) resolve();
    }
  };
  const server = createServer((client) => {
    totalConnections += 1;
    sockets.add(client);
    client.once('close', () => {
      sockets.delete(client);
      notifyIfZero();
    });
    let stage = 0;
    let buf = Buffer.alloc(0);
    client.write(Buffer.from('RFB 003.008\n', 'ascii'));
    client.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 12) {
        buf = buf.subarray(12);
        stage = 1;
        if (options.mode === 'refuse-zero-types') {
          client.write(Buffer.from([0]), () => {
            const timer = setTimeout(() => options.onStalled?.(), 20);
            timer.unref?.();
          });
          return;
        }
        client.write(Buffer.from([1, 1]));
      }
      if (stage === 1 && buf.length >= 1) {
        buf = buf.subarray(1);
        stage = 2;
        const payload =
          options.mode === 'auth-failure-partial-reason'
            ? (() => {
                const header = Buffer.alloc(8);
                header.writeUInt32BE(1, 0);
                header.writeUInt32BE(32, 4);
                return header;
              })()
            : Buffer.from([0, 0, 0, 1]);
        client.write(payload, () => {
          const timer = setTimeout(() => options.onStalled?.(), 20);
          timer.unref?.();
        });
      }
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('expected TCP address for mock RFB server');
  }
  return {
    port: addr.port,
    stats: () => ({ totalConnections, activeSockets: sockets.size }),
    waitForZeroActiveSockets: async (timeoutMs = 1_000) => {
      if (sockets.size === 0) return 0;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const idx = zeroWaiters.indexOf(onZero);
          if (idx >= 0) zeroWaiters.splice(idx, 1);
          resolve();
        }, timeoutMs);
        timer.unref?.();
        const onZero = () => {
          clearTimeout(timer);
          resolve();
        };
        zeroWaiters.push(onZero);
      });
      return sockets.size;
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const sock of sockets) sock.destroy();
        sockets.clear();
        notifyIfZero();
        server.close(() => resolveClose());
      }),
  };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('macOS async lockscreen probe', () => {
  test('probeMacLockscreen stays non-blocking on the event loop while awaiting cgsession', async () => {
    const order: string[] = [];
    const probePromise = probeMacLockscreen({
      platform: 'darwin',
      pathExists: async () => true,
      runCommand: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        order.push('probe-command-finished');
        return JSON.stringify({
          kCGSSessionOnConsoleKey: true,
          CGSSessionScreenIsLocked: true,
          kCGSessionLoginDoneKey: true,
          kCGSSessionUserNameKey: 'alice',
        });
      },
    });

    await new Promise<void>((resolve) => {
      setTimeout(() => {
        order.push('event-loop-tick');
        resolve();
      }, 10);
    });

    const result = await probePromise;
    expect(order).toEqual(['event-loop-tick', 'probe-command-finished']);
    expect(result).toEqual({
      screenLocked: true,
      onConsole: true,
      loginWindow: false,
      consoleUser: 'alice',
      source: 'cgsession',
    });
  });

  test('probeMacLockscreen falls back from cgsession to ioreg+plutil with stdin piping and then fallback', async () => {
    const seenCalls: Array<{ file: string; args: readonly string[]; input?: string }> = [];
    const plistPayload = '<plist><dict><key>IOConsoleLocked</key><true/></dict></plist>';

    const fromIoreg = await probeMacLockscreen({
      platform: 'darwin',
      pathExists: async () => true,
      runCommand: async (file, args, opts) => {
        seenCalls.push({
          file,
          args,
          ...(opts?.input !== undefined ? { input: opts.input } : {}),
        });
        if (file.endsWith('/python3')) {
          throw new Error('python3 unavailable');
        }
        if (file === '/usr/sbin/ioreg') {
          return plistPayload;
        }
        if (file === '/usr/bin/plutil') {
          expect(opts?.input).toBe(plistPayload);
          return JSON.stringify({
            IOConsoleLocked: true,
            IOConsoleUsers: [
              {
                kCGSSessionOnConsoleKey: true,
                kCGSessionLoginDoneKey: true,
                kCGSSessionUserNameKey: 'bob',
              },
            ],
          });
        }
        throw new Error(`unexpected command: ${file}`);
      },
    });

    expect(fromIoreg).toEqual({
      screenLocked: true,
      onConsole: true,
      loginWindow: false,
      consoleUser: 'bob',
      source: 'ioreg',
    });
    expect(seenCalls.map((call) => call.file)).toEqual([
      '/Library/Developer/CommandLineTools/usr/bin/python3',
      '/usr/sbin/ioreg',
      '/usr/bin/plutil',
    ]);

    const fallbackResult = await probeMacLockscreen({
      platform: 'darwin',
      pathExists: async () => false,
      runCommand: async () => {
        throw new Error('ioreg failed');
      },
    });
    expect(fallbackResult).toEqual({
      screenLocked: false,
      onConsole: true,
      loginWindow: false,
      source: 'fallback',
    });

    const nonDarwinRun = vi.fn(async () => '');
    const linuxResult = await probeMacLockscreen({
      platform: 'linux',
      runCommand: nonDarwinRun,
    });
    expect(linuxResult).toEqual({
      screenLocked: false,
      onConsole: true,
      loginWindow: false,
      source: 'fallback',
    });
    expect(nonDarwinRun).not.toHaveBeenCalled();
  });

  test('runLockscreenCommand pipes stdin asynchronously and kills timed-out subprocesses without blocking', async () => {
    const piped = await runLockscreenCommand(
      process.execPath,
      [
        '-e',
        'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(d.toUpperCase()));',
      ],
      { input: 'hello-plist', timeoutMs: 2_000 },
    );
    expect(piped).toBe('HELLO-PLIST');

    let timerFiredWhileWaiting = false;
    const startedAt = Date.now();
    const slowPromise = runLockscreenCommand(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10_000)'],
      { timeoutMs: 90 },
    );
    setTimeout(() => {
      timerFiredWhileWaiting = true;
    }, 15);

    await expect(slowPromise).rejects.toThrow(/timed out/);
    expect(timerFiredWhileWaiting).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  test('probeMacLockscreen falls back cleanly to ioreg and fallback when pathExists rejects', async () => {
    const ioregFallback = await probeMacLockscreen({
      platform: 'darwin',
      pathExists: async () => {
        throw new Error('EACCES pathExists boom');
      },
      runCommand: async (file) => {
        if (file === '/usr/sbin/ioreg') return '<plist/>';
        if (file === '/usr/bin/plutil') {
          return JSON.stringify({
            IOConsoleLocked: true,
            IOConsoleUsers: [
              {
                kCGSSessionOnConsoleKey: true,
                kCGSessionLoginDoneKey: true,
                kCGSSessionUserNameKey: 'carol',
              },
            ],
          });
        }
        throw new Error(`unexpected command ${file}`);
      },
    });
    expect(ioregFallback).toEqual({
      screenLocked: true,
      onConsole: true,
      loginWindow: false,
      consoleUser: 'carol',
      source: 'ioreg',
    });

    const totalFallback = await probeMacLockscreen({
      platform: 'darwin',
      pathExists: async () => {
        throw new Error('EACCES pathExists boom');
      },
      runCommand: async () => {
        throw new Error('ioreg unavailable');
      },
    });
    expect(totalFallback).toEqual({
      screenLocked: false,
      onConsole: true,
      loginWindow: false,
      source: 'fallback',
    });
  });
});

describe('macOS Keychain unlock async presence cache & invalidation', () => {
  test('caches positive and definite item-not-found results without storing secrets, and never caches transient errors', async () => {
    let fakeNow = 10_000;
    const cache = createMacUnlockPresenceCache({
      ttlMs: DEFAULT_MAC_UNLOCK_CACHE_TTL_MS,
      now: () => fakeNow,
    });
    const secretPayload = JSON.stringify({
      v: 1,
      username: 'secret-user',
      password: 'UltraSecret!Password#42',
    });
    const runSecurity = vi.fn(async () => secretPayload);

    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.cache.positive',
        cache,
        runSecurity,
      }),
    ).toBe(true);
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.cache.positive',
        cache,
        runSecurity,
      }),
    ).toBe(true);
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.cache.positive',
        cache,
        runSecurity,
      }),
    ).toBe(true);
    expect(runSecurity).toHaveBeenCalledTimes(1);

    const serializedCache = JSON.stringify([...cache.keys.values()]);
    expect(serializedCache).not.toContain('UltraSecret!Password#42');
    expect(serializedCache).not.toContain('secret-user');

    fakeNow += DEFAULT_MAC_UNLOCK_CACHE_TTL_MS + 1;
    runSecurity.mockImplementationOnce(async () => {
      throw new SecurityCommandError('The specified item could not be found in the keychain.', {
        exitCode: 44,
        stderr:
          'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.',
        timedOut: false,
      });
    });

    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.cache.positive',
        cache,
        runSecurity,
      }),
    ).toBe(false);
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.cache.positive',
        cache,
        runSecurity,
      }),
    ).toBe(false);
    expect(runSecurity).toHaveBeenCalledTimes(2);

    const transientService = 'test.cache.transient';
    let attempt = 0;
    const transientRunner = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new SecurityCommandError('/usr/bin/security timed out', {
          exitCode: null,
          stderr: '',
          timedOut: true,
        });
      }
      if (attempt === 2) {
        throw new Error('User interaction is not allowed');
      }
      return secretPayload;
    });

    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: transientService,
        cache,
        runSecurity: transientRunner,
      }),
    ).toBe(false);
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: transientService,
        cache,
        runSecurity: transientRunner,
      }),
    ).toBe(false);
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: transientService,
        cache,
        runSecurity: transientRunner,
      }),
    ).toBe(true);
    expect(transientRunner).toHaveBeenCalledTimes(3);

    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: transientService,
        cache,
        runSecurity: transientRunner,
      }),
    ).toBe(true);
    expect(transientRunner).toHaveBeenCalledTimes(3);

    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: transientService,
        cache,
        bypassCache: true,
        runSecurity: transientRunner,
      }),
    ).toBe(true);
    expect(transientRunner).toHaveBeenCalledTimes(4);
  });

  test('single-flights concurrent hasMacUnlockCredentials calls and guards against stale in-flight overwrites', async () => {
    const cache = createMacUnlockPresenceCache({ ttlMs: 60_000 });
    const firstProbe = deferred<string>();
    const runSecurity = vi.fn(() => firstProbe.promise);

    const concurrent = Promise.all([
      hasMacUnlockCredentials({ platform: 'darwin', serviceName: 'test.sf', cache, runSecurity }),
      hasMacUnlockCredentials({ platform: 'darwin', serviceName: 'test.sf', cache, runSecurity }),
      hasMacUnlockCredentials({ platform: 'darwin', serviceName: 'test.sf', cache, runSecurity }),
      hasMacUnlockCredentials({ platform: 'darwin', serviceName: 'test.sf', cache, runSecurity }),
      hasMacUnlockCredentials({ platform: 'darwin', serviceName: 'test.sf', cache, runSecurity }),
    ]);
    expect(runSecurity).toHaveBeenCalledTimes(1);

    firstProbe.resolve(JSON.stringify({ v: 1, username: 'ian', password: 'pw-1' }));
    expect(await concurrent).toEqual([true, true, true, true, true]);

    const raceService = 'test.race';
    const staleRead = deferred<string>();
    const staleRunner = vi.fn(() => staleRead.promise);
    const pendingRead = hasMacUnlockCredentials({
      platform: 'darwin',
      serviceName: raceService,
      cache,
      runSecurity: staleRunner,
    });

    await saveMacUnlockCredentials({
      platform: 'darwin',
      serviceName: raceService,
      username: 'ian',
      password: 'new-password',
      cache,
      runSecurity: async () => '',
    });

    staleRead.reject(
      new SecurityCommandError('item missing', { exitCode: 44, stderr: '', timedOut: false }),
    );
    expect(await pendingRead).toBe(true);

    const unexpectedProbe = vi.fn(async () => {
      throw new Error('should hit cache');
    });
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: raceService,
        cache,
        runSecurity: unexpectedProbe,
      }),
    ).toBe(true);
    expect(unexpectedProbe).not.toHaveBeenCalled();

    await clearMacUnlockCredentials({
      platform: 'darwin',
      serviceName: raceService,
      cache,
      runSecurity: async () => '',
    });
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: raceService,
        cache,
        runSecurity: unexpectedProbe,
      }),
    ).toBe(false);
    expect(unexpectedProbe).not.toHaveBeenCalled();

    const loadRunner = vi.fn(async () =>
      JSON.stringify({ v: 1, username: 'ian', password: 'from-tauri' }),
    );
    const loaded = await loadMacUnlockCredentials({
      platform: 'darwin',
      serviceName: raceService,
      cache,
      runSecurity: loadRunner,
    });
    expect(loaded).toEqual({ username: 'ian', password: 'from-tauri' });
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: raceService,
        cache,
        runSecurity: unexpectedProbe,
      }),
    ).toBe(true);
    expect(unexpectedProbe).not.toHaveBeenCalled();

    cache.invalidate({ serviceName: raceService });
    const reProbe = vi.fn(async () => {
      throw Object.assign(new Error('not found'), { status: 44 });
    });
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: raceService,
        cache,
        runSecurity: reProbe,
      }),
    ).toBe(false);
    expect(reProbe).toHaveBeenCalledTimes(1);

    await expect(
      saveMacUnlockCredentials({
        platform: 'darwin',
        serviceName: raceService,
        username: 'ian',
        password: 'pw',
        cache,
        runSecurity: async () => {
          throw new Error('keychain locked');
        },
      }),
    ).rejects.toThrow('keychain locked');

    const postErrorProbe = vi.fn(async () =>
      JSON.stringify({ v: 1, username: 'ian', password: 'recovered' }),
    );
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: raceService,
        cache,
        runSecurity: postErrorProbe,
      }),
    ).toBe(true);
    expect(postErrorProbe).toHaveBeenCalledTimes(1);

    await clearMacUnlockCredentials({
      platform: 'darwin',
      serviceName: raceService,
      cache,
      runSecurity: async () => {
        throw new Error('transient delete failure');
      },
    });
    const afterTransientClear = vi.fn(async () =>
      JSON.stringify({ v: 1, username: 'ian', password: 'still-there' }),
    );
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: raceService,
        cache,
        runSecurity: afterTransientClear,
      }),
    ).toBe(true);
    expect(afterTransientClear).toHaveBeenCalledTimes(1);
  });

  test('runSecurityProcess times out asynchronously with timedOut=true and is not treated as item-not-found', async () => {
    let timerFired = false;
    setTimeout(() => {
      timerFired = true;
    }, 15);
    let caught: unknown;
    try {
      await runSecurityProcess(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 10_000)'],
        undefined,
        90,
      );
    } catch (error) {
      caught = error;
    }
    expect(timerFired).toBe(true);
    expect(caught).toBeInstanceOf(SecurityCommandError);
    if (caught instanceof SecurityCommandError) {
      expect(caught.timedOut).toBe(true);
    }
    expect(isKeychainItemNotFoundError(caught)).toBe(false);
  });

  test('bypassCache: true prevents slower normal reads and older concurrent bypassCache reads from clobbering fresher cache entries', async () => {
    const cache = createMacUnlockPresenceCache({ ttlMs: 60_000 });
    const validPayload = JSON.stringify({ v: 1, username: 'ian', password: 'pw-fresh' });
    const missingErr = () =>
      new SecurityCommandError('item missing', { exitCode: 44, stderr: '', timedOut: false });

    const slowNormalGate = deferred<string>();
    const fastBypassGate = deferred<string>();
    const normalRead = hasMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.bypass.vs.normal',
      cache,
      runSecurity: () => slowNormalGate.promise,
    });
    const bypassRead = hasMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.bypass.vs.normal',
      cache,
      bypassCache: true,
      runSecurity: () => fastBypassGate.promise,
    });

    fastBypassGate.resolve(validPayload);
    expect(await bypassRead).toBe(true);

    slowNormalGate.reject(missingErr());
    expect(await normalRead).toBe(true);

    const unexpectedProbe = vi.fn(async () => {
      throw new Error('cache should not have been clobbered');
    });
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.bypass.vs.normal',
        cache,
        runSecurity: unexpectedProbe,
      }),
    ).toBe(true);
    expect(unexpectedProbe).not.toHaveBeenCalled();

    const slowBypass1 = deferred<string>();
    const fastBypass2 = deferred<string>();
    const p1 = hasMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.bypass.vs.bypass',
      cache,
      bypassCache: true,
      runSecurity: () => slowBypass1.promise,
    });
    const p2 = hasMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.bypass.vs.bypass',
      cache,
      bypassCache: true,
      runSecurity: () => fastBypass2.promise,
    });

    fastBypass2.resolve(validPayload);
    expect(await p2).toBe(true);

    slowBypass1.reject(missingErr());
    expect(await p1).toBe(true);

    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.bypass.vs.bypass',
        cache,
        runSecurity: unexpectedProbe,
      }),
    ).toBe(true);
    expect(unexpectedProbe).not.toHaveBeenCalled();
  });

  test('in-flight saveMacUnlockCredentials and clearMacUnlockCredentials drop stale or expired cache entries for concurrent reads', async () => {
    let fakeNow = 1_000;
    const cache = createMacUnlockPresenceCache({ ttlMs: 500, now: () => fakeNow });
    const validPayload = JSON.stringify({ v: 1, username: 'ian', password: 'pw-valid' });
    const missingErr = () =>
      new SecurityCommandError('item missing', { exitCode: 44, stderr: '', timedOut: false });

    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.inflight.save',
        cache,
        runSecurity: async () => {
          throw missingErr();
        },
      }),
    ).toBe(false);

    fakeNow = 5_000;
    const readDuringSaveGate = deferred<string>();
    const saveGate = deferred<string>();
    const readDuringSave = hasMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.inflight.save',
      cache,
      runSecurity: () => readDuringSaveGate.promise,
    });
    const inFlightSave = saveMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.inflight.save',
      username: 'ian',
      password: 'new-password',
      cache,
      runSecurity: () => saveGate.promise,
    });

    readDuringSaveGate.resolve(validPayload);
    expect(await readDuringSave).toBe(true);

    saveGate.resolve('');
    await inFlightSave;

    const cachedAfterSave = vi.fn(async () => {
      throw new Error('expected cache hit');
    });
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.inflight.save',
        cache,
        runSecurity: cachedAfterSave,
      }),
    ).toBe(true);
    expect(cachedAfterSave).not.toHaveBeenCalled();

    const bypassDuringClearGate = deferred<string>();
    const clearGate = deferred<string>();
    const bypassDuringClear = hasMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.inflight.save',
      cache,
      bypassCache: true,
      runSecurity: () => bypassDuringClearGate.promise,
    });
    const inFlightClear = clearMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.inflight.save',
      cache,
      runSecurity: () => clearGate.promise,
    });

    bypassDuringClearGate.reject(missingErr());
    expect(await bypassDuringClear).toBe(false);

    clearGate.resolve('');
    await inFlightClear;
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.inflight.save',
        cache,
        runSecurity: cachedAfterSave,
      }),
    ).toBe(false);
    expect(cachedAfterSave).not.toHaveBeenCalled();
  });

  test('overlapping save, clear, and invalidateMacUnlockCache never clobber the Keychain presence cache with stale values', async () => {
    const cache = createMacUnlockPresenceCache({ ttlMs: 60_000 });
    const validPayload = JSON.stringify({
      v: 1,
      username: 'overlap-user',
      password: 'OverlapSecret!Password#99',
    });
    const missingErr = () =>
      new SecurityCommandError('The specified item could not be found in the keychain.', {
        exitCode: 44,
        stderr: 'errSecItemNotFound',
        timedOut: false,
      });

    const slowClearGate = deferred<string>();
    const slowClear = clearMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.overlap.k9a',
      cache,
      runSecurity: () => slowClearGate.promise,
    });
    await saveMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.overlap.k9a',
      username: 'overlap-user',
      password: 'OverlapSecret!Password#99',
      cache,
      runSecurity: async () => '',
    });
    slowClearGate.reject(missingErr());
    await slowClear;

    const k9aReprobe = vi.fn(async () => validPayload);
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.overlap.k9a',
        cache,
        runSecurity: k9aReprobe,
      }),
    ).toBe(true);
    expect(k9aReprobe).toHaveBeenCalledTimes(1);

    const slowSaveGate = deferred<string>();
    const slowSave = saveMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.overlap.k9b',
      username: 'overlap-user',
      password: 'OverlapSecret!Password#99',
      cache,
      runSecurity: () => slowSaveGate.promise,
    });
    await clearMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.overlap.k9b',
      cache,
      runSecurity: async () => '',
    });
    slowSaveGate.resolve('');
    await slowSave;

    const k9bReprobe = vi.fn(async () => {
      throw missingErr();
    });
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.overlap.k9b',
        cache,
        runSecurity: k9bReprobe,
      }),
    ).toBe(false);
    expect(k9bReprobe).toHaveBeenCalledTimes(1);

    const invKeySaveGate = deferred<string>();
    const invKeySave = saveMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.overlap.k9c.key',
      username: 'overlap-user',
      password: 'OverlapSecret!Password#99',
      cache,
      runSecurity: () => invKeySaveGate.promise,
    });
    cache.invalidate({ serviceName: 'test.overlap.k9c.key' });
    invKeySaveGate.resolve('');
    await invKeySave;

    const k9cKeyReprobe = vi.fn(async () => {
      throw missingErr();
    });
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.overlap.k9c.key',
        cache,
        runSecurity: k9cKeyReprobe,
      }),
    ).toBe(false);
    expect(k9cKeyReprobe).toHaveBeenCalledTimes(1);

    const invAllSaveGate = deferred<string>();
    const invAllSave = saveMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.overlap.k9c.all',
      username: 'overlap-user',
      password: 'OverlapSecret!Password#99',
      cache,
      runSecurity: () => invAllSaveGate.promise,
    });
    cache.invalidate();
    invAllSaveGate.resolve('');
    await invAllSave;

    const k9cAllReprobe = vi.fn(async () => validPayload);
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.overlap.k9c.all',
        cache,
        runSecurity: k9cAllReprobe,
      }),
    ).toBe(true);
    expect(k9cAllReprobe).toHaveBeenCalledTimes(1);

    const saveFirstGate = deferred<string>();
    const clearSecondGate = deferred<string>();
    const saveFirst = saveMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.overlap.save-first',
      username: 'overlap-user',
      password: 'OverlapSecret!Password#99',
      cache,
      runSecurity: () => saveFirstGate.promise,
    });
    const clearSecond = clearMacUnlockCredentials({
      platform: 'darwin',
      serviceName: 'test.overlap.save-first',
      cache,
      runSecurity: () => clearSecondGate.promise,
    });
    saveFirstGate.resolve('');
    await saveFirst;
    clearSecondGate.reject(missingErr());
    await clearSecond;

    const saveFirstReprobe = vi.fn(async () => validPayload);
    expect(
      await hasMacUnlockCredentials({
        platform: 'darwin',
        serviceName: 'test.overlap.save-first',
        cache,
        runSecurity: saveFirstReprobe,
      }),
    ).toBe(true);
    expect(saveFirstReprobe).toHaveBeenCalledTimes(1);

    const serializedCache = JSON.stringify([...cache.keys.values()]);
    expect(serializedCache).not.toContain('OverlapSecret!Password#99');
    expect(serializedCache).not.toContain('overlap-user');
  });
});

describe('DesktopController async permissions, session-gated lock polling, and disposal safety', () => {
  test('resolveToolDriver() and current() never invoke execFileSync on cold cache and fire onStateChange once async permissions resolve', async () => {
    const dir = makeTempDir('cairn-cold-cache-');
    const markerFile = join(dir, 'sync-invoked.marker');
    const stubBin = join(dir, 'cua-driver');
    writeFileSync(
      stubBin,
      `#!/bin/sh\necho invoked > "${markerFile}"\nsleep 0.4\necho '{"accessibility":true,"screen_recording":true}'\n`,
      { mode: 0o755 },
    );
    chmodSync(stubBin, 0o755);

    const permsDeferred = deferred<MacDesktopPermissions>();
    const readMacPermissions = vi.fn(() => permsDeferred.promise);
    const onStateChange = vi.fn();

    const ctrl = createDesktopController({
      cairnHome: dir,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: stubBin,
      readMacPermissions,
      probeMacScreenSharing: async () => ({ ready: true }),
      onStateChange,
    });
    cleanups.push(() => ctrl.close());

    const t0 = Date.now();
    const coldDriver = ctrl.resolveToolDriver();
    const resolveElapsed = Date.now() - t0;
    expect(resolveElapsed).toBeLessThan(150);
    expect(coldDriver.binary).toBeNull();
    expect(coldDriver.unavailableReason).toBeTruthy();
    expect(existsSync(markerFile)).toBe(false);
    expect(readMacPermissions).toHaveBeenCalledTimes(1);

    const t1 = Date.now();
    const coldCurrent = ctrl.current();
    const currentElapsed = Date.now() - t1;
    expect(currentElapsed).toBeLessThan(150);
    expect(coldCurrent).toMatchObject({ ready: false, reason: 'needs-permission' });
    expect(existsSync(markerFile)).toBe(false);

    permsDeferred.resolve({ accessibility: 'granted', screenRecording: 'granted' });
    await ctrl.refresh();

    expect(onStateChange).toHaveBeenCalledTimes(1);
    expect(ctrl.resolveToolDriver()).toMatchObject({
      binary: stubBin,
      unavailableReason: null,
    });
    expect(ctrl.current()).toMatchObject({ ready: true });
    expect(existsSync(markerFile)).toBe(false);
  });

  test('idle controller runs zero background lockPollTimer ticks, active connectScreen() gates polling across concurrent sessions, and cleans AbortSignal listeners', async () => {
    const rfbServer = await startNoAuthMockRfbServer();
    cleanups.push(() => rfbServer.close());

    let locked = false;
    const readMacLockscreen = vi.fn(
      async (): Promise<MacLockscreenState> => ({
        screenLocked: locked,
        onConsole: true,
        loginWindow: false,
        source: 'cgsession',
      }),
    );
    const hasMacAutoUnlock = vi.fn(async () => true);
    const onStateChange = vi.fn();

    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-session-gate-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions: async () => ({ accessibility: 'granted', screenRecording: 'granted' }),
      probeMacScreenSharing: async () => ({ ready: true }),
      readMacLockscreen,
      hasMacAutoUnlock,
      lockPollMs: 25,
      onStateChange,
      screenDeps: {
        macVncHost: '127.0.0.1',
        macVncPort: rfbServer.port,
      },
    });
    cleanups.push(() => ctrl.close());

    await ctrl.refresh();
    expect(readMacLockscreen).toHaveBeenCalledTimes(1);
    onStateChange.mockClear();

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(readMacLockscreen).toHaveBeenCalledTimes(1);

    const sharedAbort = new AbortController();
    const conn1 = await ctrl.connectScreen({ kind: 'view', signal: sharedAbort.signal });
    const conn2 = await ctrl.connectScreen({ kind: 'view', signal: sharedAbort.signal });

    locked = true;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(onStateChange).toHaveBeenCalled();
    expect(ctrl.current().screenLocked).toBe(true);

    onStateChange.mockClear();
    await conn1.close();

    locked = false;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(onStateChange).toHaveBeenCalled();
    expect(ctrl.current().screenLocked).toBe(false);

    await conn2.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const countAfterAllClosed = readMacLockscreen.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(readMacLockscreen).toHaveBeenCalledTimes(countAfterAllClosed);

    for (let i = 0; i < 5; i += 1) {
      const conn = await ctrl.connectScreen({ kind: 'view', signal: sharedAbort.signal });
      await conn.close();
    }
    expect(getEventListeners(sharedAbort.signal, 'abort')).toHaveLength(0);
  });

  test('non-overlapping async lockPollTimer keeps maxInFlight at 1 and coalesces concurrent refresh()', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let callIndex = 0;
    const probeTwoGate = deferred<void>();
    const probeTwoStarted = deferred<void>();

    const readMacLockscreen = vi.fn(async (): Promise<MacLockscreenState> => {
      callIndex += 1;
      const currentCall = callIndex;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (currentCall === 2) {
          probeTwoStarted.resolve();
          await probeTwoGate.promise;
        }
        return {
          screenLocked: currentCall >= 2,
          onConsole: true,
          loginWindow: false,
          source: 'cgsession',
        };
      } finally {
        inFlight -= 1;
      }
    });

    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-non-overlap-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions: async () => ({ accessibility: 'granted', screenRecording: 'granted' }),
      probeMacScreenSharing: async () => ({ ready: true }),
      readMacLockscreen,
      hasMacAutoUnlock: async () => false,
      idleLockPollMs: 15,
    });
    cleanups.push(() => ctrl.close());

    await ctrl.refresh();
    expect(readMacLockscreen).toHaveBeenCalledTimes(1);

    await probeTwoStarted.promise;
    const coalescedRefresh = ctrl.refresh();
    await new Promise((resolve) => setTimeout(resolve, 75));

    expect(maxInFlight).toBe(1);
    expect(readMacLockscreen).toHaveBeenCalledTimes(2);

    probeTwoGate.resolve();
    const refreshed = await coalescedRefresh;
    expect(refreshed.screenLocked).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(readMacLockscreen.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(maxInFlight).toBe(1);
  });

  test('late-resolving lock and permission probes after close() trigger zero callbacks, screen probes, or timers', async () => {
    const lockDeferred = deferred<MacLockscreenState>();
    const permsDeferred = deferred<MacDesktopPermissions>();
    const readMacLockscreen = vi.fn(() => lockDeferred.promise);
    const readMacPermissions = vi.fn(() => permsDeferred.promise);
    const probeMacScreenSharing = vi.fn(async () => ({ ready: true }));
    const onStateChange = vi.fn();

    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-disposal-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions,
      probeMacScreenSharing,
      readMacLockscreen,
      hasMacAutoUnlock: async () => true,
      idleLockPollMs: 15,
      permissionPollMs: 15,
      onStateChange,
    });

    const pendingRefresh = ctrl.refresh();
    await ctrl.close();

    lockDeferred.resolve({
      screenLocked: true,
      onConsole: true,
      loginWindow: false,
      source: 'cgsession',
    });
    permsDeferred.resolve({
      accessibility: 'granted',
      screenRecording: 'granted',
    });

    await pendingRefresh;
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(onStateChange).not.toHaveBeenCalled();
    expect(probeMacScreenSharing).not.toHaveBeenCalled();
    expect(readMacLockscreen).toHaveBeenCalledTimes(1);
    expect(readMacPermissions).toHaveBeenCalledTimes(1);
  });

  test('standalone connectDesktopScreen probes macOS permissions asynchronously without blocking the event loop', async () => {
    const dir = makeTempDir('cairn-standalone-connect-');
    const stubBin = join(dir, 'cua-driver');
    writeFileSync(
      stubBin,
      `#!${process.execPath}\nsetTimeout(() => { process.stdout.write(JSON.stringify({ accessibility: true, screen_recording: true })); }, 60);\n`,
      { mode: 0o755 },
    );
    chmodSync(stubBin, 0o755);

    const rfbServer = await startNoAuthMockRfbServer();
    cleanups.push(() => rfbServer.close());

    let eventLoopTickedDuringProbe = false;
    const ac = new AbortController();
    const connectPromise = connectDesktopScreen(
      { kind: 'view', signal: ac.signal },
      {
        platform: 'darwin',
        env: {},
        cairnHome: dir,
        cuaBinary: stubBin,
        macVncHost: '127.0.0.1',
        macVncPort: rfbServer.port,
        macVncPassword: 'unused-no-auth-password',
        macArdUsername: 'unused-user',
      },
    );
    setTimeout(() => {
      eventLoopTickedDuringProbe = true;
    }, 10);

    const conn = await connectPromise;
    cleanups.push(() => conn.close());
    expect(eventLoopTickedDuringProbe).toBe(true);
  });

  test('connectScreen() and connectMacVncStream() reject cleanly without leaking TCP sockets or AbortSignal listeners on pre-aborted, mid-perm-refresh, and mid-handshake aborts', async () => {
    const handshakeGate = deferred<void>();
    let firstSocketAccepted = deferred<void>();
    const rfbServer = await startNoAuthMockRfbServer({
      handshakeGate: handshakeGate.promise,
      onConnection: () => {
        firstSocketAccepted.resolve();
      },
    });
    cleanups.push(() => {
      handshakeGate.resolve();
      return rfbServer.close();
    });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      connectMacVncStream({
        host: '127.0.0.1',
        port: rfbServer.port,
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(/abort/i);
    expect(rfbServer.stats()).toEqual({ totalConnections: 0, activeSockets: 0 });
    expect(getEventListeners(preAborted.signal, 'abort')).toHaveLength(0);

    const permsGate = deferred<MacDesktopPermissions>();
    const readMacPermissions = vi.fn(() => permsGate.promise);
    const onStateChange = vi.fn();
    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-abort-races-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions,
      probeMacScreenSharing: async () => ({ ready: true }),
      onStateChange,
      screenDeps: {
        macVncHost: '127.0.0.1',
        macVncPort: rfbServer.port,
      },
    });
    cleanups.push(() => ctrl.close());

    await expect(ctrl.connectScreen({ kind: 'view', signal: preAborted.signal })).rejects.toThrow(
      /abort/i,
    );
    expect(readMacPermissions).not.toHaveBeenCalled();
    expect(rfbServer.stats()).toEqual({ totalConnections: 0, activeSockets: 0 });

    const duringPermsAbort = new AbortController();
    const connectDuringPerms = ctrl.connectScreen({
      kind: 'view',
      signal: duringPermsAbort.signal,
    });
    expect(readMacPermissions).toHaveBeenCalledTimes(1);
    duringPermsAbort.abort();
    permsGate.resolve({ accessibility: 'granted', screenRecording: 'granted' });
    await expect(connectDuringPerms).rejects.toThrow(/abort/i);
    expect(rfbServer.stats()).toEqual({ totalConnections: 0, activeSockets: 0 });
    expect(getEventListeners(duringPermsAbort.signal, 'abort')).toHaveLength(0);

    await ctrl.refresh();
    expect(ctrl.current()).toMatchObject({ ready: true });
    onStateChange.mockClear();

    firstSocketAccepted = deferred<void>();
    const midHandshakeAbort = new AbortController();
    const midHandshakeConnect = ctrl.connectScreen({
      kind: 'view',
      signal: midHandshakeAbort.signal,
    });
    await firstSocketAccepted.promise;
    expect(rfbServer.stats().totalConnections).toBe(1);

    midHandshakeAbort.abort();
    await expect(midHandshakeConnect).rejects.toThrow(/abort/i);
    expect(await rfbServer.waitForZeroActiveSockets(1_000)).toBe(0);
    expect(getEventListeners(midHandshakeAbort.signal, 'abort')).toHaveLength(0);
    expect(onStateChange).not.toHaveBeenCalled();
    expect(ctrl.current()).toMatchObject({ ready: true });
  });

  test('cold current() with async readMacLockscreen notifies onStateChange when initial lock state resolves', async () => {
    const lockDeferred = deferred<MacLockscreenState>();
    const unlockDeferred = deferred<boolean>();
    const onStateChange = vi.fn();

    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-cold-lock-notify-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions: async () => ({ accessibility: 'granted', screenRecording: 'granted' }),
      probeMacScreenSharing: async () => ({ ready: true }),
      readMacLockscreen: () => lockDeferred.promise,
      hasMacAutoUnlock: () => unlockDeferred.promise,
      onStateChange,
    });
    cleanups.push(() => ctrl.close());

    const cold = ctrl.current();
    expect(cold.screenLocked).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(ctrl.current().screenLocked).toBeUndefined();
    onStateChange.mockClear();

    lockDeferred.resolve({
      screenLocked: true,
      onConsole: false,
      loginWindow: true,
      source: 'cgsession',
    });
    unlockDeferred.resolve(true);

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onStateChange).toHaveBeenCalledTimes(1);
    expect(ctrl.current()).toMatchObject({
      ready: true,
      screenLocked: true,
      loginWindow: true,
      autoUnlockConfigured: true,
    });
  });

  test('cold resolveToolDriver() resolving to granted cancels permPollTimer without redundant forced probes', async () => {
    const permsDeferred = deferred<MacDesktopPermissions>();
    const readMacPermissions = vi.fn(() => permsDeferred.promise);

    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-perm-poll-cancel-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions,
      probeMacScreenSharing: async () => ({ ready: true }),
      permissionPollMs: 25,
    });
    cleanups.push(() => ctrl.close());

    const coldDriver = ctrl.resolveToolDriver();
    expect(coldDriver.binary).toBeNull();
    expect(readMacPermissions).toHaveBeenCalledTimes(1);

    permsDeferred.resolve({ accessibility: 'granted', screenRecording: 'granted' });
    await new Promise((resolve) => setTimeout(resolve, 90));

    expect(readMacPermissions).toHaveBeenCalledTimes(1);
    expect(ctrl.resolveToolDriver()).toMatchObject({
      binary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      unavailableReason: null,
    });
  });

  test('synchronous throw inside readMacPermissions produces zero unhandled rejections and degrades cleanly', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-sync-throw-perms-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions: () => {
        throw new Error('sync perms boom');
      },
      permissionPollMs: 60_000,
    });
    cleanups.push(() => ctrl.close());

    ctrl.resolveToolDriver();
    await new Promise((resolve) => setTimeout(resolve, 25));
    const refreshed = await ctrl.refresh();
    expect(refreshed).toMatchObject({
      ready: false,
      reason: 'needs-permission',
    });
    expect(unhandled).toEqual([]);
  });

  test('aborting connectMacVncStream and connectScreen while stalled in readSecurityFailureReason rejects with AbortError and leaks zero sockets or listeners', async () => {
    const modes: ReadonlyArray<
      'refuse-zero-types' | 'auth-failure' | 'auth-failure-partial-reason'
    > = ['refuse-zero-types', 'auth-failure', 'auth-failure-partial-reason'];

    for (const mode of modes) {
      const stalledDirect = deferred<void>();
      const directServer = await startStallingFailureRfbServer({
        mode,
        onStalled: () => stalledDirect.resolve(),
      });
      cleanups.push(() => directServer.close());

      const directAc = new AbortController();
      const directPromise = connectMacVncStream({
        host: '127.0.0.1',
        port: directServer.port,
        signal: directAc.signal,
      });
      await stalledDirect.promise;

      const t0 = Date.now();
      directAc.abort();
      let directErr: unknown;
      try {
        await directPromise;
      } catch (err) {
        directErr = err;
      }
      expect(Date.now() - t0).toBeLessThan(150);
      expect(directErr).toBeInstanceOf(Error);
      if (directErr instanceof Error) {
        expect(directErr.name).toBe('AbortError');
      }
      expect(await directServer.waitForZeroActiveSockets(1_000)).toBe(0);
      expect(getEventListeners(directAc.signal, 'abort')).toHaveLength(0);

      const stalledCtrl = deferred<void>();
      const ctrlServer = await startStallingFailureRfbServer({
        mode,
        onStalled: () => stalledCtrl.resolve(),
      });
      cleanups.push(() => ctrlServer.close());

      const onStateChange = vi.fn();
      const ctrl = createDesktopController({
        cairnHome: makeTempDir(`cairn-abort-reason-${mode}-`),
        platform: 'darwin',
        arch: 'arm64',
        env: {},
        cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
        readMacPermissions: async () => ({ accessibility: 'granted', screenRecording: 'granted' }),
        probeMacScreenSharing: async () => ({ ready: true }),
        onStateChange,
        screenDeps: {
          macVncHost: '127.0.0.1',
          macVncPort: ctrlServer.port,
        },
      });
      cleanups.push(() => ctrl.close());

      await ctrl.refresh();
      expect(ctrl.current()).toMatchObject({ ready: true });
      onStateChange.mockClear();

      const ctrlAc = new AbortController();
      const ctrlPromise = ctrl.connectScreen({ kind: 'view', signal: ctrlAc.signal });
      await stalledCtrl.promise;

      const t1 = Date.now();
      ctrlAc.abort();
      let ctrlErr: unknown;
      try {
        await ctrlPromise;
      } catch (err) {
        ctrlErr = err;
      }
      expect(Date.now() - t1).toBeLessThan(150);
      expect(ctrlErr).toBeInstanceOf(Error);
      if (ctrlErr instanceof Error) {
        expect(ctrlErr.name).toBe('AbortError');
      }
      expect(await ctrlServer.waitForZeroActiveSockets(1_000)).toBe(0);
      expect(getEventListeners(ctrlAc.signal, 'abort')).toHaveLength(0);
      expect(onStateChange).not.toHaveBeenCalled();
      expect(ctrl.current()).toMatchObject({ ready: true });
    }
  });

  test('aborting connectScreen during pending readMacPermissions and standalone connectDesktopScreen during slow permission probe rejects immediately with AbortError and zero leaks', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const rfbServer = await startNoAuthMockRfbServer();
    cleanups.push(() => rfbServer.close());

    const permsGate = deferred<MacDesktopPermissions>();
    const readMacPermissions = vi.fn(() => permsGate.promise);
    const ctrl = createDesktopController({
      cairnHome: makeTempDir('cairn-abort-fast-ctrl-'),
      platform: 'darwin',
      arch: 'arm64',
      env: {},
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      readMacPermissions,
      probeMacScreenSharing: async () => ({ ready: true }),
      screenDeps: {
        macVncHost: '127.0.0.1',
        macVncPort: rfbServer.port,
      },
    });
    cleanups.push(() => ctrl.close());

    const ctrlAc = new AbortController();
    const pendingConnect = ctrl.connectScreen({ kind: 'view', signal: ctrlAc.signal });
    expect(readMacPermissions).toHaveBeenCalledTimes(1);

    const tCtrlAbort = Date.now();
    ctrlAc.abort();
    let ctrlErr: unknown;
    try {
      await pendingConnect;
    } catch (err) {
      ctrlErr = err;
    }
    expect(Date.now() - tCtrlAbort).toBeLessThan(100);
    expect(ctrlErr).toBeInstanceOf(Error);
    if (ctrlErr instanceof Error) {
      expect(ctrlErr.name).toBe('AbortError');
    }
    expect(rfbServer.stats()).toEqual({ totalConnections: 0, activeSockets: 0 });
    expect(getEventListeners(ctrlAc.signal, 'abort')).toHaveLength(0);

    permsGate.resolve({ accessibility: 'granted', screenRecording: 'granted' });
    await ctrl.refresh();
    expect(ctrl.current()).toMatchObject({ ready: true });

    const dir = makeTempDir('cairn-abort-fast-standalone-');
    const pidFile = join(dir, 'probe.pid');
    const pidTmpFile = join(dir, 'probe.pid.tmp');
    const stubBin = join(dir, 'cua-driver');
    writeFileSync(
      stubBin,
      `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(pidTmpFile)}, String(process.pid));\nfs.renameSync(${JSON.stringify(pidTmpFile)}, ${JSON.stringify(pidFile)});\nsetTimeout(() => { process.stdout.write(JSON.stringify({ accessibility: true, screen_recording: true })); }, 5_000);\n`,
      { mode: 0o755 },
    );
    chmodSync(stubBin, 0o755);

    const standaloneAc = new AbortController();
    const standaloneConnect = connectDesktopScreen(
      { kind: 'view', signal: standaloneAc.signal },
      {
        platform: 'darwin',
        env: {},
        cairnHome: dir,
        cuaBinary: stubBin,
        macVncHost: '127.0.0.1',
        macVncPort: rfbServer.port,
        macVncPassword: 'unused-no-auth-password',
        macArdUsername: 'unused-user',
      },
    );

    const waitDeadline = Date.now() + 2_000;
    while (!existsSync(pidFile) && Date.now() < waitDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(childPid) && childPid > 1).toBe(true);

    const tStandaloneAbort = Date.now();
    standaloneAc.abort();
    let standaloneErr: unknown;
    try {
      await standaloneConnect;
    } catch (err) {
      standaloneErr = err;
    }
    expect(Date.now() - tStandaloneAbort).toBeLessThan(100);
    expect(standaloneErr).toBeInstanceOf(Error);
    if (standaloneErr instanceof Error) {
      expect(standaloneErr.name).toBe('AbortError');
    }
    expect(rfbServer.stats()).toEqual({ totalConnections: 0, activeSockets: 0 });
    expect(getEventListeners(standaloneAc.signal, 'abort')).toHaveLength(0);

    const exitDeadline = Date.now() + 1_000;
    let alive = true;
    while (alive && Date.now() < exitDeadline) {
      try {
        process.kill(childPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 10));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
    expect(unhandled).toEqual([]);
  });

  test('macOS desktop modules contain zero synchronous child_process exec/spawn calls', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const desktopDir = resolve(testDir, '..', 'src', 'machine', 'desktop');
    for (const fileName of [
      'mac-lockscreen.ts',
      'mac-vnc-credentials.ts',
      'mac-vnc-stream.ts',
      'desktop-stream.ts',
    ]) {
      const source = readFileSync(join(desktopDir, fileName), 'utf8');
      expect(source).not.toMatch(/\bexecFileSync\b|\bspawnSync\b|\bexecSync\b/);
    }
  });
});
