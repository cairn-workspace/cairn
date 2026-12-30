import { execFile } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { type ScreenStreamModeSelection, selectScreenStreamMode } from '@cairn/shared';
import type { ComputerScreenConnection } from '../browser/agent-browser-stream.js';
import { resolveWin32CuaDriverBinary } from './desktop-stream-types.js';
import { type FrameH264AccessUnitInput, frameH264AccessUnit } from './mac-screen-capture.js';

const execFileAsync = promisify(execFile);

export type WindowsInputAction =
  | { readonly type: 'move'; readonly x: number; readonly y: number }
  | {
      readonly type: 'click';
      readonly x: number;
      readonly y: number;
      readonly button?: 'left' | 'right' | 'middle';
    }
  | { readonly type: 'key'; readonly vk: number; readonly up?: boolean };

export interface WindowsCaptureCapabilities {
  readonly platform?: string;
  readonly dxgiAvailable: boolean;
  readonly wgcAvailable: boolean;
  readonly viewerSupportsWebCodecs: boolean;
  readonly cuaDriverAvailable?: boolean;
}

export interface WindowsCapturedFrame {
  readonly width: number;
  readonly height: number;
  readonly pngBytes: Uint8Array;
  readonly nonBlank: boolean;
}

export interface WindowsInputDispatchDeps {
  readonly cuaCallTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  readonly execPowerShell?: (script: string) => Promise<{ stdout: string; stderr: string }>;
}

export interface WindowsInputDispatchResult {
  readonly ok: boolean;
  readonly backend: 'cua-driver' | 'send-input';
}

export interface WindowsDesktopStreamOptions {
  readonly signal: AbortSignal;
  readonly captureSource?: () => Promise<FrameH264AccessUnitInput | null>;
  readonly frameIntervalMs?: number;
}

function fileExists(filePath: string): boolean {
  if (filePath === '') return false;
  try {
    accessSync(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveWindowsCuaDriverBinary(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly cairnHome?: string;
  readonly hasBinary?: (name: string) => boolean;
}): string | null {
  const env = options.env ?? process.env;
  const explicit = env.CUA_DRIVER_BINARY ?? env.CUA_DRIVER_PATH;
  if (explicit !== undefined && explicit !== '') {
    return fileExists(explicit) ? explicit : null;
  }
  const home = options.home ?? env.USERPROFILE ?? env.HOME;
  return resolveWin32CuaDriverBinary({
    env,
    home,
    cairnHome: options.cairnHome,
    hasBinary: options.hasBinary,
  });
}

export function negotiateWindowsScreenCapture(
  caps: WindowsCaptureCapabilities,
): ScreenStreamModeSelection {
  return selectScreenStreamMode({
    platform: caps.platform ?? process.platform,
    screencapturekitAvailable: false,
    screenRecordingGranted: true,
    viewerSupportsWebCodecs: caps.viewerSupportsWebCodecs,
    dxgiAvailable: caps.dxgiAvailable,
    wgcAvailable: caps.wgcAvailable,
    ...(caps.cuaDriverAvailable !== undefined
      ? { cuaDriverAvailable: caps.cuaDriverAvailable }
      : {}),
  });
}

export function frameWindowsH264AccessUnit(input: FrameH264AccessUnitInput): Uint8Array {
  return frameH264AccessUnit(input);
}

function escapePowerShellLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

export function buildWindowsCapturePowerShellScript(outputPath: string): string {
  const escaped = escapePowerShellLiteral(outputPath);
  return [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
    '$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)',
    '$gfx = [System.Drawing.Graphics]::FromImage($bmp)',
    '$gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)',
    `$bmp.Save('${escaped}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    '$sample = @()',
    'for ($sx = 0; $sx -lt 5; $sx++) {',
    '  $px = [int](($bounds.Width - 1) * $sx / 4)',
    '  $py = [int](($bounds.Height - 1) * $sx / 4)',
    '  $sample += $bmp.GetPixel($px, $py).ToArgb()',
    '}',
    '$nonBlank = ($sample | Where-Object { $_ -ne 0 -and $_ -ne -16777216 }).Count -gt 0',
    'Write-Output ("$($bounds.Width)x$($bounds.Height):$nonBlank")',
    '$gfx.Dispose()',
    '$bmp.Dispose()',
  ].join('\n');
}

export const WINDOWS_POWERSHELL_CAPTURE_TIMEOUT_MS = 45_000;

async function execWindowsPowerShell(
  script: string,
  timeoutMs = WINDOWS_POWERSHELL_CAPTURE_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
  );
  return { stdout: String(res.stdout), stderr: String(res.stderr) };
}

export async function captureWindowsDesktopFrame(
  options: {
    readonly execPowerShell?: (
      script: string,
      timeoutMs: number,
    ) => Promise<{ stdout: string; stderr: string }>;
    readonly timeoutMs?: number;
  } = {},
): Promise<WindowsCapturedFrame> {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-win-cap-'));
  const outputPath = join(dir, 'frame.png');
  const timeoutMs = options.timeoutMs ?? WINDOWS_POWERSHELL_CAPTURE_TIMEOUT_MS;
  try {
    const run = options.execPowerShell ?? execWindowsPowerShell;
    const { stdout } = await run(buildWindowsCapturePowerShellScript(outputPath), timeoutMs);
    const pngBytes = new Uint8Array(readFileSync(outputPath));
    if (
      pngBytes.byteLength < 24 ||
      pngBytes[0] !== 0x89 ||
      pngBytes[1] !== 0x50 ||
      pngBytes[2] !== 0x4e ||
      pngBytes[3] !== 0x47
    ) {
      throw new Error('Windows capture did not produce a valid PNG frame');
    }
    const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    const nonBlank = !stdout.trim().toLowerCase().endsWith(':false');
    return { width, height, pngBytes, nonBlank };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function createWindowsDesktopStream(
  options: WindowsDesktopStreamOptions,
): Promise<ComputerScreenConnection> {
  const stream = new PassThrough();
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const intervalMs = options.frameIntervalMs ?? 33;

  const stop = () => {
    if (closed) return;
    closed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    options.signal.removeEventListener('abort', stop);
    if (!stream.destroyed) {
      stream.end();
    }
  };

  if (options.signal.aborted) {
    stop();
    return { stream, close: stop };
  }
  options.signal.addEventListener('abort', stop, { once: true });

  if (options.captureSource !== undefined) {
    const captureSource = options.captureSource;
    const pump = async () => {
      if (closed) return;
      try {
        const frame = await captureSource();
        if (closed) return;
        if (frame !== null) {
          stream.write(Buffer.from(frameWindowsH264AccessUnit(frame)));
        }
      } catch (err) {
        if (!closed) {
          stream.destroy(err instanceof Error ? err : new Error(String(err)));
          stop();
        }
        return;
      }
      if (!closed) {
        timer = setTimeout(() => {
          void pump();
        }, intervalMs);
        timer.unref?.();
      }
    };
    void pump();
  } else if (process.platform === 'win32') {
    const captureFallback = async () => {
      if (closed) return;
      try {
        const captured = await captureWindowsDesktopFrame();
        if (!closed && captured.pngBytes.byteLength > 0) {
          stream.write(Buffer.from(captured.pngBytes));
        }
      } catch (err) {
        if (!closed) {
          stream.destroy(err instanceof Error ? err : new Error(String(err)));
          stop();
        }
        return;
      }
      if (!closed) {
        timer = setTimeout(() => {
          void captureFallback();
        }, intervalMs);
        timer.unref?.();
      }
    };
    void captureFallback();
  }

  return { stream, close: stop };
}
