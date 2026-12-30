import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import {
  type MobileBackendKind,
  type MobileHostCapabilities,
  type MobileHostOs,
  resolveMobileHostCapabilities,
} from '@cairn/shared';
import {
  createMobileMcpSimctlAdapter,
  createScrcpyAdbAdapter,
  type MobileDeviceAdapter,
  type MobileRawFrame,
  type MobileStreamHandle,
} from './mobile-adapters.js';

const execFileAsync = promisify(execFileCb);
const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_EXEC_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const DEFAULT_ANDROID_DIMS = { width: 1080, height: 2400 };
const DEFAULT_IOS_DIMS = { width: 1179, height: 2556 };

type BinaryExecutor = (binary: string, args: readonly string[]) => Promise<Uint8Array>;
type BinaryProber = (binary: string) => Promise<boolean>;

interface DefaultMobileAdaptersDeps {
  execBinary?: BinaryExecutor;
  callMobileMcp?: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  platform?: NodeJS.Platform;
  intervalMs?: number;
}

interface ProbeMobileCapabilitiesDeps {
  platform?: NodeJS.Platform;
  hasBinary?: BinaryProber;
}

function parsePngDimensions(png: Uint8Array): { width: number; height: number } | null {
  if (png.byteLength < 24) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (png[i] !== PNG_SIGNATURE[i]) return null;
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function parseAdbWmSize(output: string): { width: number; height: number } | null {
  const overrideMatch = /Override size:\s*(\d+)x(\d+)/i.exec(output);
  const match = overrideMatch ?? /Physical size:\s*(\d+)x(\d+)/i.exec(output);
  if (!match) return null;
  const width = Number.parseInt(match[1] ?? '', 10);
  const height = Number.parseInt(match[2] ?? '', 10);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

function toMobileHostOs(platform: NodeJS.Platform): MobileHostOs {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

async function defaultExecBinary(binary: string, args: readonly string[]): Promise<Uint8Array> {
  const { stdout } = await execFileAsync(binary, [...args], {
    encoding: 'buffer',
    timeout: DEFAULT_EXEC_TIMEOUT_MS,
    maxBuffer: DEFAULT_MAX_BUFFER,
  });
  return new Uint8Array(stdout.buffer, stdout.byteOffset, stdout.byteLength);
}

async function defaultHasBinary(binary: string, platform: NodeJS.Platform): Promise<boolean> {
  const locator = platform === 'win32' ? 'where' : 'which';
  try {
    await execFileAsync(locator, [binary], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}

function createPollingSnapshotStream(opts: {
  capturePng: () => Promise<Uint8Array>;
  onFrame: (frame: MobileRawFrame) => void;
  fallbackDimensions: { width: number; height: number };
  intervalMs?: number;
  onDimensions?: (dims: { width: number; height: number }) => void;
}): MobileStreamHandle {
  const intervalMs = opts.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNext = (delayMs = intervalMs) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delayMs);
    timer.unref?.();
  };

  const tick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const data = await opts.capturePng();
      if (stopped || data.byteLength === 0) return;
      const dims = parsePngDimensions(data) ?? opts.fallbackDimensions;
      opts.onDimensions?.(dims);
      opts.onFrame({
        codec: 'png',
        width: dims.width,
        height: dims.height,
        keyframe: true,
        data,
      });
    } catch {
    } finally {
      inFlight = false;
      scheduleNext();
    }
  };

  scheduleNext(0);

  return {
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

async function probeMobileHostCapabilities(
  deps?: ProbeMobileCapabilitiesDeps,
): Promise<MobileHostCapabilities> {
  const platform = deps?.platform ?? process.platform;
  const check = deps?.hasBinary ?? ((binary: string) => defaultHasBinary(binary, platform));
  const [hasAdb, hasScrcpy, hasXcrun, hasMobileMcp, hasIphoneUse] = await Promise.all([
    check('adb'),
    check('scrcpy'),
    platform === 'darwin' ? check('xcrun') : Promise.resolve(false),
    check('mobile-mcp'),
    platform === 'darwin' ? check('iphone-use') : Promise.resolve(false),
  ]);
  return resolveMobileHostCapabilities({
    hostOs: toMobileHostOs(platform),
    hasAdb,
    hasScrcpy,
    hasSimctl: hasXcrun,
    hasMobileMcp,
    hasIphoneUse,
  });
}

function createDefaultMobileAdapters(
  deps?: DefaultMobileAdaptersDeps,
): Partial<Record<MobileBackendKind, MobileDeviceAdapter>> {
  const execBinary = deps?.execBinary ?? defaultExecBinary;
  const platform = deps?.platform ?? process.platform;
  const intervalMs = deps?.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const androidDims = new Map<string, { width: number; height: number }>();

  const scrcpyAdapter = createScrcpyAdbAdapter({
    execAdb: (args) => execBinary('adb', args),
    screenDimensions: (deviceId) => androidDims.get(deviceId) ?? DEFAULT_ANDROID_DIMS,
    openScrcpyStream: async (deviceId, onFrame) => {
      try {
        const raw = await execBinary('adb', ['-s', deviceId, 'shell', 'wm', 'size']);
        const parsed = parseAdbWmSize(Buffer.from(raw).toString('utf8'));
        if (parsed) androidDims.set(deviceId, parsed);
      } catch {}
      return createPollingSnapshotStream({
        capturePng: () => execBinary('adb', ['-s', deviceId, 'exec-out', 'screencap', '-p']),
        onFrame,
        fallbackDimensions: androidDims.get(deviceId) ?? DEFAULT_ANDROID_DIMS,
        intervalMs,
        onDimensions: (dims) => {
          androidDims.set(deviceId, dims);
        },
      });
    },
  });

  const adapters: Partial<Record<MobileBackendKind, MobileDeviceAdapter>> = {
    'scrcpy-adb': scrcpyAdapter,
  };

  if (platform === 'darwin') {
    adapters['mobile-mcp-simctl'] = createMobileMcpSimctlAdapter({
      execSimctl: (args) => execBinary('xcrun', ['simctl', ...args]),
      callMobileMcp:
        deps?.callMobileMcp ??
        (async (tool) => {
          throw new Error(`mobile-mcp tool "${tool}" is not configured on this host`);
        }),
      openSnapshotStream: async (deviceId, onFrame) =>
        createPollingSnapshotStream({
          capturePng: () => execBinary('xcrun', ['simctl', 'io', deviceId, 'screenshot', '-']),
          onFrame,
          fallbackDimensions: DEFAULT_IOS_DIMS,
          intervalMs,
        }),
    });
  }

  return adapters;
}

export const mobileRuntime = { createDefaultMobileAdapters, probeMobileHostCapabilities };
