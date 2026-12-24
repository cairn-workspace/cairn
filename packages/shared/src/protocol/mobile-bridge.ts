import { z } from 'zod';

export const MOBILE_INPUT_TEXT_MAX = 2000;
export const MOBILE_SWIPE_DURATION_MIN_MS = 10;
export const MOBILE_SWIPE_DURATION_MAX_MS = 5000;
export const MOBILE_SWIPE_DURATION_DEFAULT_MS = 250;

export const mobileDeviceKindSchema = z.enum([
  'ios-device',
  'ios-simulator',
  'android-device',
  'android-emulator',
]);
export type MobileDeviceKind = z.infer<typeof mobileDeviceKindSchema>;

export const mobileHostOsSchema = z.enum(['macos', 'windows', 'linux']);
export type MobileHostOs = z.infer<typeof mobileHostOsSchema>;

export const mobileBackendKindSchema = z.enum([
  'iphone-use-mcp',
  'scrcpy-adb',
  'mobile-mcp-simctl',
]);
export type MobileBackendKind = z.infer<typeof mobileBackendKindSchema>;

export const mobileCapabilityReasonSchema = z.enum([
  'macos_required',
  'iphone_use_not_installed',
  'adb_not_installed',
  'scrcpy_not_installed',
  'simctl_not_installed',
  'mobile_mcp_not_installed',
]);
export type MobileCapabilityReason = z.infer<typeof mobileCapabilityReasonSchema>;

export const mobileCapabilityEntrySchema = z.object({
  deviceKind: mobileDeviceKindSchema,
  backend: mobileBackendKindSchema,
  available: z.boolean(),
  reason: mobileCapabilityReasonSchema.optional(),
});
export type MobileCapabilityEntry = z.infer<typeof mobileCapabilityEntrySchema>;

export const mobileHostCapabilitiesSchema = z.object({
  hostOs: mobileHostOsSchema,
  backends: z.array(mobileCapabilityEntrySchema),
});
export type MobileHostCapabilities = z.infer<typeof mobileHostCapabilitiesSchema>;

export interface MobileHostProbeInput {
  hostOs: MobileHostOs;
  hasIphoneUse: boolean;
  hasScrcpy: boolean;
  hasAdb: boolean;
  hasMobileMcp: boolean;
  hasSimctl: boolean;
}

export function mobileBackendForDeviceKind(deviceKind: MobileDeviceKind): MobileBackendKind {
  switch (deviceKind) {
    case 'ios-device':
      return 'iphone-use-mcp';
    case 'ios-simulator':
      return 'mobile-mcp-simctl';
    case 'android-device':
    case 'android-emulator':
      return 'scrcpy-adb';
  }
}

export function resolveMobileHostCapabilities(probe: MobileHostProbeInput): MobileHostCapabilities {
  const iosDevice: MobileCapabilityEntry =
    probe.hostOs !== 'macos'
      ? {
          deviceKind: 'ios-device',
          backend: 'iphone-use-mcp',
          available: false,
          reason: 'macos_required',
        }
      : probe.hasIphoneUse
        ? { deviceKind: 'ios-device', backend: 'iphone-use-mcp', available: true }
        : {
            deviceKind: 'ios-device',
            backend: 'iphone-use-mcp',
            available: false,
            reason: 'iphone_use_not_installed',
          };

  const iosSimulator: MobileCapabilityEntry =
    probe.hostOs !== 'macos'
      ? {
          deviceKind: 'ios-simulator',
          backend: 'mobile-mcp-simctl',
          available: false,
          reason: 'macos_required',
        }
      : !probe.hasSimctl
        ? {
            deviceKind: 'ios-simulator',
            backend: 'mobile-mcp-simctl',
            available: false,
            reason: 'simctl_not_installed',
          }
        : !probe.hasMobileMcp
          ? {
              deviceKind: 'ios-simulator',
              backend: 'mobile-mcp-simctl',
              available: false,
              reason: 'mobile_mcp_not_installed',
            }
          : { deviceKind: 'ios-simulator', backend: 'mobile-mcp-simctl', available: true };

  const androidEntry = (
    deviceKind: 'android-device' | 'android-emulator',
  ): MobileCapabilityEntry =>
    !probe.hasAdb
      ? { deviceKind, backend: 'scrcpy-adb', available: false, reason: 'adb_not_installed' }
      : !probe.hasScrcpy
        ? { deviceKind, backend: 'scrcpy-adb', available: false, reason: 'scrcpy_not_installed' }
        : { deviceKind, backend: 'scrcpy-adb', available: true };

  return {
    hostOs: probe.hostOs,
    backends: [
      iosDevice,
      iosSimulator,
      androidEntry('android-device'),
      androidEntry('android-emulator'),
    ],
  };
}

export const mobileInputCommandSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('tap'),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
  }),
  z.object({
    kind: z.literal('swipe'),
    fromX: z.number().min(0).max(1),
    fromY: z.number().min(0).max(1),
    toX: z.number().min(0).max(1),
    toY: z.number().min(0).max(1),
    durationMs: z
      .number()
      .int()
      .min(MOBILE_SWIPE_DURATION_MIN_MS)
      .max(MOBILE_SWIPE_DURATION_MAX_MS)
      .default(MOBILE_SWIPE_DURATION_DEFAULT_MS),
  }),
  z.object({
    kind: z.literal('text'),
    text: z.string().min(1).max(MOBILE_INPUT_TEXT_MAX),
  }),
  z.object({ kind: z.literal('home') }),
  z.object({ kind: z.literal('back') }),
  z.object({ kind: z.literal('screenshot') }),
]);
export type MobileInputCommand = z.infer<typeof mobileInputCommandSchema>;

export const mobileControlHolderSchema = z.enum(['human', 'agent']);
export type MobileControlHolder = z.infer<typeof mobileControlHolderSchema>;

export const mobileControlLockStateSchema = z.object({
  holder: mobileControlHolderSchema.nullable(),
  holderId: z.string().nullable(),
  fence: z.number().int().nonnegative(),
  acquiredAt: z.number().int().nullable(),
});
export type MobileControlLockState = z.infer<typeof mobileControlLockStateSchema>;

export function emptyMobileControlLock(): MobileControlLockState {
  return { holder: null, holderId: null, fence: 0, acquiredAt: null };
}

export function acquireMobileControlLock(
  current: MobileControlLockState,
  holder: MobileControlHolder,
  holderId: string,
  nowMs: number,
  options?: { forceTakeover?: boolean },
): { ok: boolean; state: MobileControlLockState } {
  if (current.holder === holder && current.holderId === holderId) {
    return { ok: true, state: { ...current } };
  }
  const canPreempt =
    current.holder === null ||
    (holder === 'human' && current.holder === 'agent' && options?.forceTakeover === true);
  if (!canPreempt) {
    return { ok: false, state: { ...current } };
  }
  return {
    ok: true,
    state: {
      holder,
      holderId,
      fence: current.fence + 1,
      acquiredAt: nowMs,
    },
  };
}

export function releaseMobileControlLock(
  current: MobileControlLockState,
  holder: MobileControlHolder,
  holderId: string,
): MobileControlLockState {
  if (current.holder === holder && current.holderId === holderId) {
    return {
      holder: null,
      holderId: null,
      fence: current.fence,
      acquiredAt: null,
    };
  }
  return { ...current };
}

export const mobileStreamCodecSchema = z.enum(['h264', 'jpeg', 'png']);
export type MobileStreamCodec = z.infer<typeof mobileStreamCodecSchema>;

export const mobileStreamFrameSchema = z.object({
  sessionId: z.string().min(1),
  seq: z.number().int().positive(),
  codec: mobileStreamCodecSchema,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  timestampMs: z.number().int().nonnegative(),
  keyframe: z.boolean(),
  dataBase64: z.string().min(1),
});
export type MobileStreamFrame = z.infer<typeof mobileStreamFrameSchema>;
