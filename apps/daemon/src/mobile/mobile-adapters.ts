import type { MobileBackendKind, MobileInputCommand, MobileStreamCodec } from '@cairn/shared';

const ANDROID_KEYEVENT_HOME = '3';
const ANDROID_KEYEVENT_BACK = '4';
const DEFAULT_ANDROID_WIDTH = 1080;
const DEFAULT_ANDROID_HEIGHT = 2400;

export interface MobileRawFrame {
  codec: MobileStreamCodec;
  width: number;
  height: number;
  keyframe: boolean;
  data: Uint8Array;
}

export interface MobileStreamHandle {
  stop(): Promise<void>;
}

export interface MobileInputResult {
  ok: true;
  screenshotBase64?: string;
}

export interface MobileDeviceAdapter {
  readonly backend: MobileBackendKind;
  openStream(
    deviceId: string,
    onFrame: (frame: MobileRawFrame) => void,
  ): Promise<MobileStreamHandle>;
  sendInput(deviceId: string, command: MobileInputCommand): Promise<MobileInputResult>;
}

function escapeAdbText(raw: string): string {
  return raw.replaceAll(' ', '%s');
}

function readOptionalBase64(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  if ('pngBase64' in value) {
    const raw = Reflect.get(value, 'pngBase64');
    if (typeof raw === 'string' && raw.length > 0) return raw;
  }
  return undefined;
}

export function createIphoneUseAdapter(deps: {
  callMcp: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  openH264Stream: (
    deviceId: string,
    onFrame: (frame: MobileRawFrame) => void,
  ) => Promise<MobileStreamHandle>;
}): MobileDeviceAdapter {
  return {
    backend: 'iphone-use-mcp',
    openStream: (deviceId, onFrame) => deps.openH264Stream(deviceId, onFrame),
    async sendInput(deviceId, command): Promise<MobileInputResult> {
      switch (command.kind) {
        case 'tap':
          await deps.callMcp('tap', { deviceId, x: command.x, y: command.y });
          return { ok: true };
        case 'swipe':
          await deps.callMcp('swipe', {
            deviceId,
            fromX: command.fromX,
            fromY: command.fromY,
            toX: command.toX,
            toY: command.toY,
            durationMs: command.durationMs,
          });
          return { ok: true };
        case 'text':
          await deps.callMcp('type_text', { deviceId, text: command.text });
          return { ok: true };
        case 'home':
          await deps.callMcp('home', { deviceId });
          return { ok: true };
        case 'back':
          await deps.callMcp('back', { deviceId });
          return { ok: true };
        case 'screenshot': {
          const result = await deps.callMcp('screenshot', { deviceId });
          const screenshotBase64 = readOptionalBase64(result);
          return screenshotBase64 ? { ok: true, screenshotBase64 } : { ok: true };
        }
      }
    },
  };
}

export function createScrcpyAdbAdapter(deps: {
  execAdb: (args: readonly string[]) => Promise<Uint8Array>;
  openScrcpyStream: (
    deviceId: string,
    onFrame: (frame: MobileRawFrame) => void,
  ) => Promise<MobileStreamHandle>;
  screenDimensions?: (deviceId: string) => { width: number; height: number };
}): MobileDeviceAdapter {
  const dimsOf = (deviceId: string) =>
    deps.screenDimensions?.(deviceId) ?? {
      width: DEFAULT_ANDROID_WIDTH,
      height: DEFAULT_ANDROID_HEIGHT,
    };

  return {
    backend: 'scrcpy-adb',
    openStream: (deviceId, onFrame) => deps.openScrcpyStream(deviceId, onFrame),
    async sendInput(deviceId, command): Promise<MobileInputResult> {
      const { width, height } = dimsOf(deviceId);
      const px = (ratio: number, size: number) => String(Math.round(ratio * size));
      switch (command.kind) {
        case 'tap':
          await deps.execAdb([
            '-s',
            deviceId,
            'shell',
            'input',
            'tap',
            px(command.x, width),
            px(command.y, height),
          ]);
          return { ok: true };
        case 'swipe':
          await deps.execAdb([
            '-s',
            deviceId,
            'shell',
            'input',
            'swipe',
            px(command.fromX, width),
            px(command.fromY, height),
            px(command.toX, width),
            px(command.toY, height),
            String(command.durationMs),
          ]);
          return { ok: true };
        case 'text':
          await deps.execAdb([
            '-s',
            deviceId,
            'shell',
            'input',
            'text',
            escapeAdbText(command.text),
          ]);
          return { ok: true };
        case 'home':
          await deps.execAdb(['-s', deviceId, 'shell', 'input', 'keyevent', ANDROID_KEYEVENT_HOME]);
          return { ok: true };
        case 'back':
          await deps.execAdb(['-s', deviceId, 'shell', 'input', 'keyevent', ANDROID_KEYEVENT_BACK]);
          return { ok: true };
        case 'screenshot': {
          const png = await deps.execAdb(['-s', deviceId, 'exec-out', 'screencap', '-p']);
          return { ok: true, screenshotBase64: Buffer.from(png).toString('base64') };
        }
      }
    },
  };
}

export function createMobileMcpSimctlAdapter(deps: {
  execSimctl: (args: readonly string[]) => Promise<Uint8Array>;
  callMobileMcp: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  openSnapshotStream: (
    deviceId: string,
    onFrame: (frame: MobileRawFrame) => void,
  ) => Promise<MobileStreamHandle>;
}): MobileDeviceAdapter {
  return {
    backend: 'mobile-mcp-simctl',
    openStream: (deviceId, onFrame) => deps.openSnapshotStream(deviceId, onFrame),
    async sendInput(deviceId, command): Promise<MobileInputResult> {
      switch (command.kind) {
        case 'tap':
          await deps.callMobileMcp('tap', { deviceId, x: command.x, y: command.y });
          return { ok: true };
        case 'swipe':
          await deps.callMobileMcp('swipe', {
            deviceId,
            fromX: command.fromX,
            fromY: command.fromY,
            toX: command.toX,
            toY: command.toY,
            durationMs: command.durationMs,
          });
          return { ok: true };
        case 'text':
          await deps.callMobileMcp('type_text', { deviceId, text: command.text });
          return { ok: true };
        case 'home':
          await deps.callMobileMcp('press_home', { deviceId });
          return { ok: true };
        case 'back':
          await deps.callMobileMcp('press_back', { deviceId });
          return { ok: true };
        case 'screenshot': {
          const png = await deps.execSimctl(['io', deviceId, 'screenshot', '-']);
          return { ok: true, screenshotBase64: Buffer.from(png).toString('base64') };
        }
      }
    },
  };
}
