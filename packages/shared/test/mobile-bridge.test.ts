import { describe, expect, it } from 'vitest';
import { mobileInputCommandSchema, resolveMobileHostCapabilities } from '../src/index.js';

describe('mobile-bridge shared protocol and host OS capabilities', () => {
  it('exposes accurate backend availability per host OS (macos, windows, linux)', () => {
    const mac = resolveMobileHostCapabilities({
      hostOs: 'macos',
      hasIphoneUse: true,
      hasScrcpy: true,
      hasAdb: true,
      hasMobileMcp: true,
      hasSimctl: true,
    });
    expect(mac.hostOs).toBe('macos');
    expect(mac.backends.every((b) => b.available)).toBe(true);

    const linux = resolveMobileHostCapabilities({
      hostOs: 'linux',
      hasIphoneUse: true,
      hasScrcpy: true,
      hasAdb: true,
      hasMobileMcp: true,
      hasSimctl: true,
    });
    const iosReal = linux.backends.find((b) => b.deviceKind === 'ios-device');
    const iosSim = linux.backends.find((b) => b.deviceKind === 'ios-simulator');
    const androidReal = linux.backends.find((b) => b.deviceKind === 'android-device');
    expect(iosReal?.available).toBe(false);
    expect(iosReal?.reason).toBe('macos_required');
    expect(iosSim?.available).toBe(false);
    expect(iosSim?.reason).toBe('macos_required');
    expect(androidReal?.available).toBe(true);

    const winMissingScrcpy = resolveMobileHostCapabilities({
      hostOs: 'windows',
      hasIphoneUse: false,
      hasScrcpy: false,
      hasAdb: true,
      hasMobileMcp: false,
      hasSimctl: false,
    });
    const winAndroid = winMissingScrcpy.backends.find((b) => b.deviceKind === 'android-emulator');
    expect(winAndroid?.available).toBe(false);
    expect(winAndroid?.reason).toBe('scrcpy_not_installed');
  });

  it('validates tap, swipe, text, home, back, and screenshot input commands', () => {
    expect(mobileInputCommandSchema.parse({ kind: 'tap', x: 0.5, y: 0.25 }).kind).toBe('tap');
    expect(
      mobileInputCommandSchema.parse({
        kind: 'swipe',
        fromX: 0.5,
        fromY: 0.8,
        toX: 0.5,
        toY: 0.2,
        durationMs: 300,
      }).kind,
    ).toBe('swipe');
    expect(mobileInputCommandSchema.parse({ kind: 'text', text: 'hello' }).kind).toBe('text');
    expect(mobileInputCommandSchema.parse({ kind: 'home' }).kind).toBe('home');
    expect(mobileInputCommandSchema.parse({ kind: 'back' }).kind).toBe('back');
    expect(mobileInputCommandSchema.parse({ kind: 'screenshot' }).kind).toBe('screenshot');

    expect(mobileInputCommandSchema.safeParse({ kind: 'tap', x: 1.5, y: 0.2 }).success).toBe(false);
    expect(mobileInputCommandSchema.safeParse({ kind: 'text', text: '' }).success).toBe(false);
  });
});
