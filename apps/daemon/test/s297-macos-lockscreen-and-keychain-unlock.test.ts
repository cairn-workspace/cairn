import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createDesktopController, probeDesktop } from '../src/machine/desktop/desktop-stream.js';
import { connectDesktopScreen } from '../src/machine/desktop/desktop-stream-transport.js';
import {
  parseCgSessionDictionary,
  probeMacLockscreen,
} from '../src/machine/desktop/mac-lockscreen.js';
import {
  clearMacUnlockCredentials,
  getMacUnlockStatus,
  hasMacUnlockCredentials,
  loadMacUnlockCredentials,
  saveMacUnlockCredentials,
} from '../src/machine/desktop/mac-vnc-credentials.js';
import {
  connectMacVncStream,
  SECURITY_TYPE_ARD,
  SECURITY_TYPE_NONE,
  SECURITY_TYPE_VNC_AUTH,
  selectMacVncSecurityType,
} from '../src/machine/desktop/mac-vnc-stream.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function startDualAuthMockMacVncServer(input: {
  readonly offeredTypes: readonly number[];
  readonly acceptType: 'ard' | 'vnc';
}): Promise<{
  readonly port: number;
  readonly chosenTypes: number[];
  close: () => Promise<void>;
}> {
  const chosenTypes: number[] = [];
  let buf: Buffer = Buffer.alloc(0);
  const sockets = new Set<import('node:net').Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let stage = 0;
    buf = Buffer.alloc(0);
    socket.write(Buffer.from('RFB 003.008\n', 'ascii'));
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 12) {
        buf = buf.subarray(12);
        stage = 1;
        socket.write(Buffer.from([input.offeredTypes.length, ...input.offeredTypes]));
      }
      if (stage === 1 && buf.length >= 1) {
        const chosen = buf[0] ?? 0;
        buf = buf.subarray(1);
        chosenTypes.push(chosen);
        if (chosen === SECURITY_TYPE_ARD && input.acceptType === 'ard') {
          stage = 2;
          const gen = Buffer.alloc(4);
          gen.writeUInt16BE(2, 0);
          gen.writeUInt16BE(8, 2);
          const prime = Buffer.from('d4bcd52406f69b35', 'hex');
          const serverPub = randomBytes(8);
          socket.write(Buffer.concat([gen, prime, serverPub]));
        } else if (chosen === SECURITY_TYPE_VNC_AUTH && input.acceptType === 'vnc') {
          stage = 3;
          socket.write(randomBytes(16));
        } else {
          const msg = Buffer.from('rejected wrong security type', 'utf8');
          const len = Buffer.alloc(4);
          len.writeUInt32BE(msg.length, 0);
          socket.write(Buffer.concat([Buffer.from([0, 0, 0, 1]), len, msg]));
          socket.end();
        }
      }
      if (stage === 2 && buf.length >= 136) {
        buf = buf.subarray(136);
        stage = 4;
        socket.write(Buffer.from([0, 0, 0, 0]));
      }
      if (stage === 3 && buf.length >= 16) {
        buf = buf.subarray(16);
        stage = 4;
        socket.write(Buffer.from([0, 0, 0, 0]));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('failed to bind mock server');
  }
  return {
    port: addr.port,
    chosenTypes,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of sockets) sock.destroy();
        sockets.clear();
        server.close(() => resolve());
      }),
  };
}

describe('s297 macOS CoreGraphics lockscreen detection & RFB ARD priority', () => {
  test('parseCgSessionDictionary classifies active user, locked session, fast-user switch, and cold loginwindow accurately', () => {
    expect(
      parseCgSessionDictionary({
        kCGSSessionOnConsoleKey: true,
        CGSSessionScreenIsLocked: false,
        kCGSessionLoginDoneKey: true,
        kCGSSessionUserNameKey: 'ian',
      }),
    ).toEqual({
      screenLocked: false,
      onConsole: true,
      loginWindow: false,
      consoleUser: 'ian',
    });

    expect(
      parseCgSessionDictionary({
        kCGSSessionOnConsoleKey: true,
        CGSSessionScreenIsLocked: true,
        kCGSessionLoginDoneKey: true,
        kCGSSessionUserNameKey: 'ian',
      }),
    ).toEqual({
      screenLocked: true,
      onConsole: true,
      loginWindow: false,
      consoleUser: 'ian',
    });

    expect(
      parseCgSessionDictionary({
        kCGSSessionOnConsoleKey: false,
        kCGSSessionUserNameKey: 'ian',
      }),
    ).toEqual({
      screenLocked: true,
      onConsole: false,
      loginWindow: false,
      consoleUser: 'ian',
    });

    expect(parseCgSessionDictionary(null)).toEqual({
      screenLocked: true,
      onConsole: false,
      loginWindow: true,
    });

    expect(
      parseCgSessionDictionary({
        kCGSSessionOnConsoleKey: true,
        kCGSessionLoginDoneKey: false,
        kCGSSessionUserNameKey: 'loginwindow',
      }),
    ).toEqual({
      screenLocked: true,
      onConsole: true,
      loginWindow: true,
      consoleUser: 'loginwindow',
    });
  });

  test.runIf(process.platform === 'darwin')(
    'real macOS CGSessionCopyCurrentDictionary and ioreg fallback agree on this unlocked Mac',
    async () => {
      const primary = await probeMacLockscreen();
      expect(primary.screenLocked).toBe(false);
      expect(primary.onConsole).toBe(true);
      expect(primary.loginWindow).toBe(false);
      expect(primary.consoleUser).toBeTruthy();

      const ioregOnly = await probeMacLockscreen({ pathExists: () => false });
      expect(ioregOnly.source).toBe('ioreg');
      expect(ioregOnly.screenLocked).toBe(primary.screenLocked);
      expect(ioregOnly.onConsole).toBe(primary.onConsole);
      expect(ioregOnly.loginWindow).toBe(primary.loginWindow);
    },
  );

  test('selectMacVncSecurityType prefers ARD (30) over VNC_AUTH (2) when username+password exist, even when VNC_AUTH is listed first', () => {
    expect(
      selectMacVncSecurityType([SECURITY_TYPE_VNC_AUTH, SECURITY_TYPE_ARD], {
        ardUsername: 'ian',
        password: 's297-Synthetic#Test!99',
      }),
    ).toBe(SECURITY_TYPE_ARD);

    expect(
      selectMacVncSecurityType([SECURITY_TYPE_ARD, SECURITY_TYPE_VNC_AUTH], {
        password: 's297-Synthetic#Test!99',
      }),
    ).toBe(SECURITY_TYPE_VNC_AUTH);

    expect(
      selectMacVncSecurityType([SECURITY_TYPE_VNC_AUTH, SECURITY_TYPE_ARD, SECURITY_TYPE_NONE], {
        ardUsername: 'ian',
        password: 's297-Synthetic#Test!99',
      }),
    ).toBe(SECURITY_TYPE_NONE);
  });

  test('connectMacVncStream selects ARD (30) instead of legacy VNCAuth (2) when VNCLegacyConnectionsEnabled offers both', async () => {
    const server = await startDualAuthMockMacVncServer({
      offeredTypes: [SECURITY_TYPE_VNC_AUTH, SECURITY_TYPE_ARD],
      acceptType: 'ard',
    });
    cleanups.push(() => server.close());

    const ac = new AbortController();
    const conn = await connectMacVncStream({
      host: '127.0.0.1',
      port: server.port,
      ardUsername: 'synthetic-user',
      password: 's297-Synthetic#Test!99',
      signal: ac.signal,
    });
    cleanups.push(() => {
      ac.abort();
      conn.close();
    });

    expect(server.chosenTypes).toEqual([SECURITY_TYPE_ARD]);
  });

  test.runIf(process.platform === 'darwin')(
    'real macOS Keychain round-trip writes zero files to disk, supplies ARD credentials, leaks zero secrets in capabilities, and clears cleanly',
    async () => {
      const serviceName = `cairn.desktop.macos-unlock.test.${randomUUID()}`;
      const cairnHome = makeTempDir('s297-keychain-');
      const syntheticPw = 's297-Synthet!c"Pw\\99';
      cleanups.push(() => clearMacUnlockCredentials({ serviceName }));

      expect(await hasMacUnlockCredentials({ serviceName })).toBe(false);
      expect(await getMacUnlockStatus({ serviceName })).toEqual({ enabled: false });

      const saved = await saveMacUnlockCredentials({
        serviceName,
        username: 'synthetic-mac-user',
        password: syntheticPw,
      });
      expect(saved.username).toBe('synthetic-mac-user');
      expect(readdirSync(cairnHome)).toEqual([]);

      const status = await getMacUnlockStatus({ serviceName });
      expect(status).toEqual({ enabled: true, username: 'synthetic-mac-user' });
      expect(JSON.stringify(status)).not.toContain(syntheticPw);

      const loaded = await loadMacUnlockCredentials({ serviceName });
      expect(loaded).toEqual({ username: 'synthetic-mac-user', password: syntheticPw });

      const probed = probeDesktop({
        platform: 'darwin',
        env: {},
        cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
        macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
        macLockState: { screenLocked: true, loginWindow: false, autoUnlockConfigured: true },
      });
      expect(probed).toMatchObject({
        ready: true,
        screenLocked: true,
        autoUnlockConfigured: true,
      });
      expect(JSON.stringify(probed)).not.toContain(syntheticPw);
      expect(JSON.stringify(probed)).not.toContain('synthetic-mac-user');

      const server = await startDualAuthMockMacVncServer({
        offeredTypes: [SECURITY_TYPE_VNC_AUTH, SECURITY_TYPE_ARD],
        acceptType: 'ard',
      });
      cleanups.push(() => server.close());

      const ac = new AbortController();
      const conn = await connectDesktopScreen(
        { kind: 'view', signal: ac.signal },
        {
          platform: 'darwin',
          env: {},
          cairnHome,
          cuaBinary: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
          macPermissions: { accessibility: 'granted', screenRecording: 'granted' },
          macVncPort: server.port,
          macUnlockServiceName: serviceName,
        },
      );
      cleanups.push(() => {
        ac.abort();
        conn.close();
      });
      expect(server.chosenTypes).toEqual([SECURITY_TYPE_ARD]);
      expect(existsSync(join(cairnHome, 'vnc-credentials.enc.json'))).toBe(false);

      await clearMacUnlockCredentials({ serviceName });
      expect(await hasMacUnlockCredentials({ serviceName })).toBe(false);
      expect(await loadMacUnlockCredentials({ serviceName })).toBeUndefined();
    },
  );

  test('DesktopController notifies on lockscreen transitions and surfaces screenLocked/loginWindow without exposing secrets', async () => {
    const cairnHome = makeTempDir('s297-ctrl-');
    let locked = false;
    let loginWindow = false;
    let changes = 0;

    const ctrl = createDesktopController({
      cairnHome,
      platform: 'darwin',
      cuaBinaryOverride: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
      macGrantTarget: {
        appName: 'CuaDriver',
        bundleId: 'com.trycua.driver',
        path: '/Applications/CuaDriver.app',
        version: '0.73.7',
      },
      readMacPermissions: async () => ({
        accessibility: 'granted',
        screenRecording: 'granted',
      }),
      readMacLockscreen: () => ({
        screenLocked: locked,
        onConsole: !loginWindow,
        loginWindow,
        source: 'cgsession',
      }),
      hasMacAutoUnlock: () => true,
      lockPollMs: 60_000,
      onStateChange: () => {
        changes += 1;
      },
    });
    cleanups.push(() => ctrl.close());

    expect(ctrl.current()).toMatchObject({
      screenLocked: false,
      autoUnlockConfigured: true,
    });

    locked = true;
    loginWindow = true;
    const updated = await ctrl.refresh();
    expect(updated).toMatchObject({
      screenLocked: true,
      loginWindow: true,
      autoUnlockConfigured: true,
    });
    expect(changes).toBeGreaterThanOrEqual(1);
  });
});
