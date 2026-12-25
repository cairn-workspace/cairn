export const ANDROID_MIN_TOUCH_TARGET_DP = 48;

const FONT_SCALE_MIN = 0.85;
const FONT_SCALE_MAX = 1.5;

export interface AndroidBackHandlers {
  dismissOverlay: () => boolean;
  popNav: () => boolean;
}

export interface AndroidBackResult {
  handled: boolean;
  action: 'dismiss_overlay' | 'pop_nav' | 'exit_app';
}

export interface AndroidEdgeToEdgeInput {
  statusBarTop: number;
  cutoutTop?: number;
  navBarBottom: number;
  imeBottom: number;
}

export interface AndroidEdgeToEdgePadding {
  top: number;
  bottom: number;
  composerBottom: number;
}

export type AndroidSurfaceRole =
  | 'popover'
  | 'palette'
  | 'toast'
  | 'notice'
  | 'pill'
  | 'tooltip'
  | 'menu'
  | 'composer'
  | 'capsule';

export interface AndroidSurfaceFallback {
  useGlass: false;
  background: string;
  borderColor: string;
  elevationDp: number;
}

export type AndroidTypeRole = 'title' | 'body' | 'label' | 'caption' | 'rowLabel' | 'composer';

export const ANDROID_MATERIAL_TYPE_SCALE: Record<AndroidTypeRole, number> = {
  title: 22,
  body: 16,
  label: 14,
  caption: 12,
  rowLabel: 16,
  composer: 16,
};

export interface AndroidFcmMessage {
  notification?: { title?: string; body?: string };
  data?: Record<string, string | undefined>;
}

export interface NormalizedAndroidNotification {
  title: string;
  body: string;
  deepLink: string | null;
  kind: string | null;
}

export interface AndroidPushRegistrationInput {
  fcmToken: string;
  appVersion: string;
  deviceModel: string;
}

export interface AndroidPushRegistrationPayload {
  platform: 'android';
  provider: 'fcm';
  token: string;
  appVersion: string;
  deviceModel: string;
}

export function createAndroidBackDispatcher(handlers: AndroidBackHandlers): {
  handleBackPress(): AndroidBackResult;
} {
  return {
    handleBackPress(): AndroidBackResult {
      if (handlers.dismissOverlay()) {
        return { handled: true, action: 'dismiss_overlay' };
      }
      if (handlers.popNav()) {
        return { handled: true, action: 'pop_nav' };
      }
      return { handled: false, action: 'exit_app' };
    },
  };
}

export function computeAndroidEdgeToEdgePadding(
  input: AndroidEdgeToEdgeInput,
): AndroidEdgeToEdgePadding {
  const top = Math.max(0, input.statusBarTop, input.cutoutTop ?? 0);
  const bottom = Math.max(0, input.navBarBottom);
  const composerBottom = Math.max(bottom, Math.max(0, input.imeBottom));
  return { top, bottom, composerBottom };
}

export function resolveAndroidSurfaceFallback(
  role: AndroidSurfaceRole,
  scheme: 'light' | 'dark',
): AndroidSurfaceFallback {
  const highElevation = role === 'palette' || role === 'popover' || role === 'menu';
  const elevationDp = highElevation ? 6 : role === 'composer' ? 3 : 2;
  if (scheme === 'dark') {
    return {
      useGlass: false,
      background: highElevation ? '#2b2930' : '#211f26',
      borderColor: 'rgba(255, 255, 255, 0.12)',
      elevationDp,
    };
  }
  return {
    useGlass: false,
    background: highElevation ? '#f3edf7' : '#f7f2fa',
    borderColor: 'rgba(0, 0, 0, 0.08)',
    elevationDp,
  };
}

export function resolveAndroidTypeSize(role: AndroidTypeRole, fontScale = 1): number {
  const clamped = Math.max(FONT_SCALE_MIN, Math.min(FONT_SCALE_MAX, fontScale));
  return Math.round(ANDROID_MATERIAL_TYPE_SCALE[role] * clamped * 10) / 10;
}

export function normalizeAndroidFcmNotification(
  message: AndroidFcmMessage,
): NormalizedAndroidNotification {
  const data = message.data ?? {};
  const title = message.notification?.title ?? data.title ?? 'Cairn';
  const body = message.notification?.body ?? data.body ?? '';
  let deepLink: string | null = null;
  if (typeof data.threadId === 'string' && data.threadId.trim() !== '') {
    deepLink = `cairn://thread/${data.threadId.trim()}`;
  } else if (typeof data.machineId === 'string' && data.machineId.trim() !== '') {
    deepLink = `cairn://machine/${data.machineId.trim()}`;
  }
  return {
    title,
    body,
    deepLink,
    kind: typeof data.kind === 'string' && data.kind.trim() !== '' ? data.kind.trim() : null,
  };
}

export function buildAndroidPushRegistrationPayload(
  input: AndroidPushRegistrationInput,
): AndroidPushRegistrationPayload {
  const token = input.fcmToken.trim();
  if (token === '') {
    throw new RangeError('FCM token must not be empty');
  }
  return {
    platform: 'android',
    provider: 'fcm',
    token,
    appVersion: input.appVersion.trim(),
    deviceModel: input.deviceModel.trim(),
  };
}

export function androidApkArtifactName(version: string, abi = 'universal'): string {
  const cleanVersion = version.trim().replace(/^v/i, '');
  const cleanAbi = abi.trim() === '' ? 'universal' : abi.trim();
  return `Cairn-${cleanVersion}-android-${cleanAbi}.apk`;
}
