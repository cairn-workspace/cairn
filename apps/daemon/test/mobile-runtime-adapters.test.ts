import { afterEach, describe, expect, test, vi } from 'vitest';
import { createMobileBridge } from '../src/machine/mobile/mobile-bridge.js';
import { mobileRuntime } from '../src/machine/mobile/mobile-runtime-adapters.js';

function fakePng(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(24);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return buf;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('mobile runtime adapters & lifecycle', () => {
  test('scrcpy-adb adapter reads wm size, streams screencap PNGs, tracks rotation dimensions for tap scaling, and never kills emulator on stop', async () => {
    const adbCalls: string[][] = [];
    let frameIndex = 0;
    const frames = [fakePng(1080, 2400), fakePng(2400, 1080)];

    const adapters = mobileRuntime.createDefaultMobileAdapters({
      platform: 'linux',
      intervalMs: 15,
      execBinary: async (bin, args) => {
        expect(bin).toBe('adb');
        adbCalls.push([...args]);
        if (args.includes('size')) {
          return Buffer.from('Physical size: 1080x2400\nOverride size: 1440x3120\n', 'utf8');
        }
        if (args.includes('screencap')) {
          const next = frames[Math.min(frameIndex, frames.length - 1)] ?? fakePng(1080, 2400);
          frameIndex += 1;
          return next;
        }
        return new Uint8Array();
      },
    });

    const bridge = createMobileBridge({ adapters, idleTimeoutMs: 0 });
    const received: Array<{ width: number; height: number; seq: number }> = [];
    const session = await bridge.startSession({
      deviceId: 'emulator-5554',
      deviceKind: 'android-emulator',
      hostOs: 'linux',
      onFrame: (f) => received.push({ width: f.width, height: f.height, seq: f.seq }),
    });

    await vi.waitFor(() => {
      expect(received.length).toBeGreaterThanOrEqual(2);
    });
    expect(received[0]).toMatchObject({ width: 1080, height: 2400, seq: 1 });
    expect(received[1]).toMatchObject({ width: 2400, height: 1080, seq: 2 });

    expect(bridge.acquireControl(session.sessionId, 'human', 'u1').ok).toBe(true);
    await bridge.forwardInput(session.sessionId, {
      holder: 'human',
      holderId: 'u1',
      command: { kind: 'tap', x: 0.5, y: 0.5 },
    });

    const tapCall = adbCalls.find((a) => a.includes('tap'));
    expect(tapCall).toEqual(['-s', 'emulator-5554', 'shell', 'input', 'tap', '1200', '540']);

    await bridge.stopSession(session.sessionId);
    expect(adbCalls.some((a) => a.includes('emu') && a.includes('kill'))).toBe(false);
  });

  test('simctl adapter streams iOS simulator PNGs on macOS and probes unavailable reasons on Linux', async () => {
    const linuxCaps = await mobileRuntime.probeMobileHostCapabilities({
      platform: 'linux',
      hasBinary: async (bin) => bin === 'adb',
    });
    expect(linuxCaps.hostOs).toBe('linux');
    expect(linuxCaps.backends.find((b) => b.deviceKind === 'ios-simulator')).toMatchObject({
      available: false,
      reason: 'macos_required',
    });
    expect(linuxCaps.backends.find((b) => b.deviceKind === 'android-emulator')).toMatchObject({
      available: false,
      reason: 'scrcpy_not_installed',
    });

    const simCalls: Array<{ bin: string; args: string[] }> = [];
    const adapters = mobileRuntime.createDefaultMobileAdapters({
      platform: 'darwin',
      intervalMs: 15,
      execBinary: async (bin, args) => {
        simCalls.push({ bin, args: [...args] });
        return fakePng(1179, 2556);
      },
    });
    const bridge = createMobileBridge({ adapters, idleTimeoutMs: 0 });
    const frames: number[] = [];
    const session = await bridge.startSession({
      deviceId: 'SIM-UDID-1',
      deviceKind: 'ios-simulator',
      hostOs: 'macos',
      onFrame: (f) => frames.push(f.width),
    });
    await vi.waitFor(() => {
      expect(frames.length).toBeGreaterThanOrEqual(1);
    });
    expect(frames[0]).toBe(1179);
    expect(simCalls[0]).toEqual({
      bin: 'xcrun',
      args: ['simctl', 'io', 'SIM-UDID-1', 'screenshot', '-'],
    });
    await bridge.stopSession(session.sessionId);
    expect(simCalls.some((c) => c.args.includes('shutdown'))).toBe(false);
  });

  test('mobile bridge enforces single active session per device and auto-stops idle streams', async () => {
    vi.useFakeTimers();
    let stopped = 0;
    const bridge = createMobileBridge({
      idleTimeoutMs: 30_000,
      adapters: {
        'scrcpy-adb': {
          backend: 'scrcpy-adb',
          openStream: async () => ({
            stop: async () => {
              stopped += 1;
            },
          }),
          sendInput: async () => ({ ok: true }),
        },
      },
    });

    const s1 = await bridge.startSession({
      deviceId: 'emulator-5554',
      deviceKind: 'android-emulator',
      hostOs: 'linux',
    });

    await expect(
      bridge.startSession({
        deviceId: 'emulator-5554',
        deviceKind: 'android-emulator',
        hostOs: 'linux',
      }),
    ).rejects.toThrow(/already active/);

    bridge.acquireControl(s1.sessionId, 'human', 'u1');
    await vi.advanceTimersByTimeAsync(20_000);
    await bridge.forwardInput(s1.sessionId, {
      holder: 'human',
      holderId: 'u1',
      command: { kind: 'home' },
    });
    expect(bridge.getSession(s1.sessionId)).toBeDefined();

    await vi.advanceTimersByTimeAsync(29_000);
    expect(bridge.getSession(s1.sessionId)).toBeDefined();

    await vi.advanceTimersByTimeAsync(1_500);
    expect(bridge.getSession(s1.sessionId)).toBeUndefined();
    expect(stopped).toBe(1);

    const s2 = await bridge.startSession({
      deviceId: 'emulator-5554',
      deviceKind: 'android-emulator',
      hostOs: 'linux',
    });
    expect(s2.deviceId).toBe('emulator-5554');
    await bridge.close();
  });
});
