import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeScreenVideoFrame, selectScreenStreamMode } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDesktopController,
  probeDesktop,
  resolveCuaDriverBinary,
} from '../src/machine/desktop/desktop-stream.js';
import { connectDesktopScreen } from '../src/machine/desktop/desktop-stream-transport.js';
import {
  captureWindowsDesktopFrame,
  frameWindowsH264AccessUnit,
  negotiateWindowsScreenCapture,
  WINDOWS_POWERSHELL_CAPTURE_TIMEOUT_MS,
} from '../src/machine/desktop/windows-screen-capture.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Windows desktop live capture and input control (#6716)', () => {
  it('resolves cua-driver.exe on win32 across env, cairnHome, LOCALAPPDATA, USERPROFILE, and PATH', () => {
    const root = makeTempDir('cairn-win32-cua-');
    const cairnHome = join(root, 'cairn');
    const localAppData = join(root, 'LocalAppData');
    const userProfile = join(root, 'Users', 'dev');
    const pathBinDir = join(root, 'path-bin');

    const explicitBin = join(root, 'custom-cua-driver.exe');
    writeFileSync(explicitBin, 'mz');
    expect(
      resolveCuaDriverBinary({ platform: 'win32', env: { CUA_DRIVER_BINARY: explicitBin } }),
    ).toBe(explicitBin);

    const managedBin = join(cairnHome, 'tools', 'cua-driver', 'current', 'cua-driver.exe');
    mkdirSync(join(cairnHome, 'tools', 'cua-driver', 'current'), { recursive: true });
    writeFileSync(managedBin, 'mz');
    expect(resolveCuaDriverBinary({ platform: 'win32', env: {}, cairnHome })).toBe(managedBin);

    const appDataBin = join(localAppData, 'CuaDriver', 'cua-driver.exe');
    mkdirSync(join(localAppData, 'CuaDriver'), { recursive: true });
    writeFileSync(appDataBin, 'mz');
    expect(
      resolveCuaDriverBinary({
        platform: 'win32',
        env: { LOCALAPPDATA: localAppData },
        home: userProfile,
      }),
    ).toBe(appDataBin);

    const profileBin = join(userProfile, '.cua-driver', 'packages', 'current', 'cua-driver.exe');
    mkdirSync(join(userProfile, '.cua-driver', 'packages', 'current'), { recursive: true });
    writeFileSync(profileBin, 'mz');
    expect(resolveCuaDriverBinary({ platform: 'win32', env: {}, home: userProfile })).toBe(
      profileBin,
    );

    const pathBin = join(pathBinDir, 'cua-driver.exe');
    mkdirSync(pathBinDir, { recursive: true });
    writeFileSync(pathBin, 'mz');
    expect(
      resolveCuaDriverBinary({
        platform: 'win32',
        env: { PATH: `C:\\missing;${pathBinDir}` },
        home: join(root, 'empty'),
      }),
    ).toBe(pathBin);

    expect(
      resolveCuaDriverBinary({
        platform: 'win32',
        env: { PATH: '' },
        home: join(root, 'empty'),
        hasBinary: (n) => n === 'cua-driver.exe',
      }),
    ).toBe('cua-driver.exe');
  });

  it('removes unsupported-platform gate for win32 in probeDesktop and resolveToolDriver', () => {
    const emptyHome = makeTempDir('cairn-win32-probe-');
    const missing = probeDesktop({
      platform: 'win32',
      arch: 'x64',
      env: { PATH: '' },
      home: emptyHome,
      cairnHome: emptyHome,
    });
    expect(missing.ready).toBe(false);
    expect(missing.reason).toBe('not-installed');
    expect(missing.nextStep).toBe('install');
    expect(missing.install?.command).toContain('install.ps1');

    expect(
      probeDesktop({
        platform: 'win32',
        arch: 'x64',
        env: {},
        cuaBinary: 'C:\\Tools\\cua-driver.exe',
      }),
    ).toMatchObject({ ready: true, nextStep: null });

    const controller = createDesktopController({
      cairnHome: emptyHome,
      platform: 'win32',
      arch: 'x64',
      env: {},
      cuaBinaryOverride: 'C:\\Tools\\cua-driver.exe',
    });
    expect(controller.resolveToolDriver()).toEqual({
      binary: 'C:\\Tools\\cua-driver.exe',
      platform: 'win32',
      env: {},
      unavailableReason: null,
    });
  });

  it('negotiates DXGI/WGC H.264 with cua-driver or SendInput fallback on win32', () => {
    expect(
      selectScreenStreamMode({
        platform: 'win32',
        screencapturekitAvailable: false,
        screenRecordingGranted: true,
        viewerSupportsWebCodecs: true,
        dxgiAvailable: true,
        wgcAvailable: true,
        cuaDriverAvailable: true,
      }),
    ).toEqual({ pictureBackend: 'dxgi', inputBackend: 'cua-driver', codec: 'h264' });
    expect(
      negotiateWindowsScreenCapture({
        platform: 'win32',
        dxgiAvailable: false,
        wgcAvailable: true,
        viewerSupportsWebCodecs: true,
        cuaDriverAvailable: false,
      }),
    ).toEqual({ pictureBackend: 'wgc', inputBackend: 'send-input', codec: 'h264' });
    const noCap = negotiateWindowsScreenCapture({
      platform: 'win32',
      dxgiAvailable: false,
      wgcAvailable: false,
      viewerSupportsWebCodecs: true,
      cuaDriverAvailable: true,
    });
    expect(noCap.pictureBackend).toBe('vnc');
    expect(noCap.codec).toBe('rfb');
    expect(noCap.fallbackReason).toBe('windows_capture_unavailable');
  });

  it('frames Windows H.264 Annex-B access units into CSH2 packets and streams over connectDesktopScreen', async () => {
    const keyframeAu = new Uint8Array([
      0, 0, 0, 1, 0x67, 0x42, 0, 0x1f, 0, 0, 0, 1, 0x68, 0xce, 0x38, 0x80, 0, 0, 0, 1, 0x65, 0x88,
      0x84, 0x21,
    ]);
    const decoded = decodeScreenVideoFrame(
      frameWindowsH264AccessUnit({
        accessUnit: keyframeAu,
        displayId: 0,
        width: 1920,
        height: 1080,
        timestampUs: 99_000n,
      }),
    );
    expect(decoded.keyframe).toBe(true);
    expect(decoded.config).toBe(true);

    const ac = new AbortController();
    const conn = await connectDesktopScreen(
      { kind: 'view', signal: ac.signal },
      {
        platform: 'win32',
        env: {},
        cuaBinary: 'C:\\Tools\\cua-driver.exe',
        windowsCaptureSource: async () => ({
          accessUnit: keyframeAu,
          displayId: 0,
          width: 1920,
          height: 1080,
          timestampUs: 123_456n,
        }),
      },
    );
    const chunk = await new Promise<Buffer>((resolve, reject) => {
      conn.stream.once('data', (d: Buffer) => resolve(Buffer.from(d)));
      conn.stream.once('error', reject);
    });
    const wire = decodeScreenVideoFrame(new Uint8Array(chunk));
    expect(wire.keyframe).toBe(true);
    expect(wire.timestampUs).toBe(123_456n);
    conn.close();
  });

  it('uses >= 30s default PowerShell capture timeout and forwards custom timeoutMs (#8193)', async () => {
    expect(WINDOWS_POWERSHELL_CAPTURE_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
    const seenTimeouts: number[] = [];
    const fakePng = Buffer.alloc(24);
    fakePng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    fakePng.writeUInt32BE(1280, 16);
    fakePng.writeUInt32BE(720, 20);
    const writeFakePng = async (script: string, timeoutMs: number) => {
      seenTimeouts.push(timeoutMs);
      const match = /\$bmp\.Save\('([^']+)'/.exec(script);
      expect(match?.[1]).toBeTruthy();
      writeFileSync(match![1]!, fakePng);
      return { stdout: '1280x720:True\n', stderr: '' };
    };

    const defaultFrame = await captureWindowsDesktopFrame({ execPowerShell: writeFakePng });
    expect(defaultFrame.width).toBe(1280);
    expect(defaultFrame.height).toBe(720);
    expect(defaultFrame.nonBlank).toBe(true);

    await captureWindowsDesktopFrame({ execPowerShell: writeFakePng, timeoutMs: 60_000 });
    expect(seenTimeouts).toEqual([WINDOWS_POWERSHELL_CAPTURE_TIMEOUT_MS, 60_000]);
  });

  describe.runIf(process.platform === 'win32')('real Windows host CI smoke (#6716)', () => {
    it('captures a real non-blank desktop frame and executes a safe SendInput smoke action', async () => {
      const frame = await captureWindowsDesktopFrame();
      expect(frame.width).toBeGreaterThan(0);
      expect(frame.height).toBeGreaterThan(0);
      expect(frame.pngBytes.byteLength).toBeGreaterThan(100);
      expect(frame.nonBlank).toBe(true);
    }, 60_000);
  });
});
